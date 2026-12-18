package httpapi

import (
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"jovemail/internal/billing"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// 两个候选的抽签只读一个字节。其余随机数（如邮箱前缀）仍用原始来源。
type domainDraw struct {
	io.Reader
	index byte
}

func (d domainDraw) Read(p []byte) (int, error) {
	if len(p) == 1 {
		p[0] = d.index
		return 1, nil
	}
	return d.Reader.Read(p)
}

func domainRequestWithDraw[T any](t *testing.T, r http.Handler, session map[string]string, path string, input domainPurchaseRequest, index byte, want int) T {
	t.Helper()
	// 仅在串行测试的这一次请求内替换，确保报价与成交故意抽到相反位置。
	original := rand.Reader
	defer func() { rand.Reader = original }()
	rand.Reader = domainDraw{Reader: original, index: index}
	res := perform(r, http.MethodPost, path, input, session)
	var reply testEnvelope[T]
	if err := json.Unmarshal(res.Body.Bytes(), &reply); err != nil || res.Code != want {
		t.Fatalf("%s got %d (%v), want %d, decode error %v", path, res.Code, reply.Error, want, err)
	}
	return reply.Data
}

func domainQuoteFixture(t *testing.T) (*gorm.DB, models.User, http.Handler, map[string]string) {
	t.Helper()
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "quote@example.test", nil, models.UserRoleUser)
	for _, row := range []any{
		&models.SystemQuotaSettings{ID: 1, PublicDomainMailboxLimit: 2},
		&models.SystemBillingSettings{ID: 1, DomainUnitCents: 25},
		&models.CreditLedger{UserID: user.ID, DeltaCents: 100, Reason: models.CreditReasonManualAdjust, RefID: "fixture"},
		&models.Plan{Code: "free", DomainFreeMonthly: 1, QuotaJSON: `{}`},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	h, router := walletHTTP(t, db)
	session := purchaseSessionHeaders(t, h, user)
	session["Sec-Fetch-Site"] = "same-origin"
	return db, user, router, session
}

func quotePoolDomain(name string, used int64) models.Domain {
	return models.Domain{Domain: name, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn,
		PoolOrigin: models.PoolOriginSite, Active: true, MXVerified: true, WildcardEnabled: true, MailboxCreatedCount: used}
}

func TestDomainQuoteMixedWildcardMatchesConfirmation(t *testing.T) {
	for _, tc := range []struct {
		name, mode, ownMode string
		draw                byte
		amount, covered     int64
	}{
		{"balance", "balance", models.DomainModePrivate, 1, 25, 0},
		{"fully-covered", "combined", models.DomainModePrivate, 1, 0, 1},
		{"private", "combined", models.DomainModePrivate, 0, 0, 0},
		{"kept-private", "balance", models.DomainModePublic, 0, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, user, router, session := domainQuoteFixture(t)
			own := models.Domain{Domain: "mine.test", OwnerID: &user.ID, Mode: tc.ownMode, Active: true, WildcardEnabled: true, PoolMembership: models.PoolMembershipNone}
			pool := quotePoolDomain("site.test", 0)
			if err := db.Create(&[]models.Domain{own, pool}).Error; err != nil {
				t.Fatal(err)
			}
			input := domainPurchaseRequest{Count: 1, AddressType: "subdomain", Subdomain: "team", PaymentMode: tc.mode, TermsVersion: domainTermsVersion}
			q := domainRequestWithDraw[billing.DomainQuote](t, router, session, "/api/billing/domain-quote", input, tc.draw, 200)
			if q.Public != (tc.draw == 1) || q.AmountCents != tc.amount || q.Covered != tc.covered {
				t.Fatalf("unexpected quote %+v", q)
			}
			input.RequestID = "mixed"
			input.ExpectedCents, input.ExpectedCovered, input.ExpectedUnitCents = &q.AmountCents, &q.Covered, &q.UnitCents
			buy := func(index byte) domainPurchaseDTO {
				return domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, index, 201)
			}
			got := buy(1 - tc.draw)
			want := own.Domain
			if q.Public {
				want = pool.Domain
			}
			if len(got.Items) != 1 || !strings.HasSuffix(got.Items[0].Email, "@team."+want) {
				t.Fatalf("wrong delivery %+v, want parent %s", got, want)
			}
			if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = 1").Update("domain_enabled", false).Error; err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, buy(tc.draw)) || countFirstPartyMailboxes(t, db) != 1 {
				t.Fatal("replay after shutdown changed the receipt or delivered twice")
			}
			balance, err := billing.WalletBalance(db, user.ID)
			if err != nil || balance.Cents != 100-tc.amount {
				t.Fatalf("wallet %+v, err %v", balance, err)
			}
			var op models.WalletOperation
			if err := db.Where("user_id = ? AND ref = ?", user.ID, input.RequestID).First(&op).Error; err != nil || op.Covered != tc.covered {
				t.Fatalf("covered = %d, err %v", op.Covered, err)
			}
		})
	}
}

func TestDomainQuoteMixedWildcardRechecksSupplyAndPrice(t *testing.T) {
	db, user, router, session := domainQuoteFixture(t)
	pool := quotePoolDomain("site.test", 1)
	own := models.Domain{Domain: "mine.test", OwnerID: &user.ID, Mode: models.DomainModePrivate, Active: true, WildcardEnabled: true}
	for _, d := range []*models.Domain{&own, &pool} {
		if err := db.Create(d).Error; err != nil {
			t.Fatal(err)
		}
	}
	input := domainPurchaseRequest{Count: 1, Subdomain: "team", PaymentMode: "balance", TermsVersion: domainTermsVersion}
	q := domainRequestWithDraw[billing.DomainQuote](t, router, session, "/api/billing/domain-quote", input, 1, 200)
	input.RequestID, input.ExpectedCents = "check-again", &q.AmountCents
	if err := db.Model(&pool).Update("mailbox_created_count", 2).Error; err != nil {
		t.Fatal(err)
	}
	// 余额单仅回传实付也足以区分收费池。唯一足额候选是私有域时不得改交免费箱。
	domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, 0, 409)
	if err := db.Model(&pool).Update("mailbox_created_count", 1).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.SystemBillingSettings{}).Where("id = 1").Update("domain_unit_cents", 26).Error; err != nil {
		t.Fatal(err)
	}
	domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, 0, 409)
	if b, err := billing.WalletBalance(db, user.ID); err != nil || b.Cents != 100 || countFirstPartyMailboxes(t, db) != 0 {
		t.Fatalf("failed orders left a charge or delivery: %+v, err %v", b, err)
	}
	if err := db.Model(&models.SystemBillingSettings{}).Where("id = 1").Update("domain_unit_cents", q.UnitCents).Error; err != nil {
		t.Fatal(err)
	}
	domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, 0, 201)
}

func TestDomainQuoteWildcardPreservesUnconstrainedDraw(t *testing.T) {
	db, user, router, session := domainQuoteFixture(t)
	own := models.Domain{Domain: "mine.test", OwnerID: &user.ID, Mode: models.DomainModePrivate, Active: true, WildcardEnabled: true}
	if err := db.Create(&[]models.Domain{own, quotePoolDomain("site.test", 0)}).Error; err != nil {
		t.Fatal(err)
	}
	input := domainPurchaseRequest{Count: 1, AddressType: "wildcard", TermsVersion: domainTermsVersion}
	for _, zeroPrice := range []bool{false, true} {
		if zeroPrice {
			if err := db.Model(&models.SystemBillingSettings{}).Where("id = 1").Update("domain_unit_cents", 0).Error; err != nil {
				t.Fatal(err)
			}
			zero := int64(0)
			input.ExpectedCents, input.ExpectedCovered, input.ExpectedUnitCents = &zero, &zero, &zero
		}
		for index, parent := range []string{"mine.test", "site.test"} {
			got := domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, byte(index), 201)
			if len(got.Items) != 1 || !strings.HasSuffix(got.Items[0].Email, "."+parent) {
				t.Fatalf("zeroPrice=%t: got %+v, want %s", zeroPrice, got, parent)
			}
		}
	}
}

func TestDomainQuoteSkipsRegisteredSubdomain(t *testing.T) {
	db, _, router, session := domainQuoteFixture(t)
	// 即便独立登记的子域未启用，也不能从父域生成同址邮箱。
	rows := []models.Domain{quotePoolDomain("a.test", 0), quotePoolDomain("b.test", 0), {Domain: "team.a.test", Mode: models.DomainModePrivate}}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	input := domainPurchaseRequest{Count: 1, Subdomain: " Team ", PaymentMode: "balance", TermsVersion: domainTermsVersion}
	const quote, purchase = "/api/billing/domain-quote", "/api/domain-catalog/purchase"
	q := domainRequestWithDraw[billing.DomainQuote](t, router, session, quote, input, 1, 200)
	domainRequestWithDraw[billing.DomainQuote](t, router, session, quote, input, 0, 200)
	input.RequestID, input.ExpectedCents = "reserved-child", &q.AmountCents
	got := domainRequestWithDraw[domainPurchaseDTO](t, router, session, purchase, input, 0, 201)
	if len(got.Items) != 1 || !strings.HasSuffix(got.Items[0].Email, "@team.b.test") {
		t.Fatalf("unexpected delivery: %+v", got.Items)
	}
	quick := generateEmailRequest{Subdomain: input.Subdomain, TermsVersion: domainTermsVersion}
	if res := perform(router, http.MethodPost, "/api/generate-email", quick, session); res.Code != 201 || decodeEnvelope(t, res.Body.Bytes())["host"] != "team.b.test" {
		t.Fatalf("quick draw status = %d", res.Code)
	}
	input.Domain = "a.test"
	domainRequestWithDraw[billing.DomainQuote](t, router, session, quote, input, 0, 409)
	input.Domain = ""
	if err := db.Model(&models.SystemQuotaSettings{}).Where("id = 1").Update("public_domain_mailbox_limit", 3).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Domain{Domain: "team.b.test", Mode: models.DomainModePrivate}).Error; err != nil {
		t.Fatal(err)
	}
	domainRequestWithDraw[billing.DomainQuote](t, router, session, quote, input, 0, 409)
	if res := perform(router, http.MethodPost, "/api/generate-email", quick, session); res.Code != 409 {
		t.Errorf("no parent available for requested label: got %d, want 409", res.Code)
	}
	fresh := domainPurchaseRequest{Count: 1, Subdomain: "team", TermsVersion: domainTermsVersion}
	domainRequestWithDraw[domainPurchaseDTO](t, router, session, purchase, fresh, 0, 409)
	if replay := domainRequestWithDraw[domainPurchaseDTO](t, router, session, purchase, input, 0, 201); !reflect.DeepEqual(replay, got) {
		t.Fatal("a later registration changed the original receipt")
	}
}

func TestDomainQuoteRequiresWholeOrderOnOneParent(t *testing.T) {
	db, _, router, session := domainQuoteFixture(t)
	if err := db.Create(&[]models.Domain{quotePoolDomain("a.test", 1), quotePoolDomain("b.test", 1)}).Error; err != nil {
		t.Fatal(err)
	}
	for _, address := range []string{"root", "subdomain"} {
		for _, domain := range []string{"a.test", ""} {
			t.Run(address+"/"+domain, func(t *testing.T) {
				input := domainPurchaseRequest{Count: 2, Domain: domain, AddressType: address, PaymentMode: "balance"}
				domainRequestWithDraw[billing.DomainQuote](t, router, session, "/api/billing/domain-quote", input, 0, 409)
				input.Count = 1
				domainRequestWithDraw[billing.DomainQuote](t, router, session, "/api/billing/domain-quote", input, 0, 200)
			})
		}
	}
	if countFirstPartyMailboxes(t, db) != 0 {
		t.Fatal("quote created mailboxes")
	}
}

func TestDomainQuoteOnlySufficientParent(t *testing.T) {
	for _, address := range []string{"root", "subdomain"} {
		t.Run(address, func(t *testing.T) {
			db, user, router, session := domainQuoteFixture(t)
			if err := db.Create(&[]models.Domain{quotePoolDomain("a.test", 1), quotePoolDomain("b.test", 0)}).Error; err != nil {
				t.Fatal(err)
			}
			input := domainPurchaseRequest{Count: 2, AddressType: address, PaymentMode: "balance", TermsVersion: domainTermsVersion}
			q := domainRequestWithDraw[billing.DomainQuote](t, router, session, "/api/billing/domain-quote", input, 0, 200)
			input.RequestID, input.ExpectedCents = "last-two", &q.AmountCents
			got := domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, 0, 201)
			if len(got.Items) != 2 || q.AmountCents != 50 {
				t.Fatalf("got %d items for %d cents", len(got.Items), q.AmountCents)
			}
			for _, item := range got.Items {
				if !strings.HasSuffix(item.Email, "@b.test") && !strings.HasSuffix(item.Email, ".b.test") {
					t.Fatalf("insufficient parent selected: %s", item.Email)
				}
			}
			if balance, err := billing.WalletBalance(db, user.ID); err != nil || balance.Cents != 50 {
				t.Fatalf("wallet after purchase %+v, err %v", balance, err)
			}
		})
	}
}

func TestDomainQuoteOwnerCapacityExemptionAndRecheck(t *testing.T) {
	db, user, router, session := domainQuoteFixture(t)
	pool := quotePoolDomain("owned.test", 2)
	pool.OwnerID = &user.ID
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	input := domainPurchaseRequest{Domain: pool.Domain, Count: 2, PaymentMode: "balance", TermsVersion: domainTermsVersion}
	q := domainRequestWithDraw[billing.DomainQuote](t, router, session, "/api/billing/domain-quote", input, 0, 200)
	if !q.Public || q.AmountCents != 50 {
		t.Fatalf("ownership changed public price %+v", q)
	}
	input.RequestID, input.ExpectedCents = "owner", &q.AmountCents
	if err := db.Model(&pool).Update("owner_id", nil).Error; err != nil {
		t.Fatal(err)
	}
	domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, 0, 403)
	if balance, err := billing.WalletBalance(db, user.ID); err != nil || balance.Cents != 100 || countFirstPartyMailboxes(t, db) != 0 {
		t.Fatalf("capacity failure left a charge or delivery: %+v, err %v", balance, err)
	}
	if err := db.Model(&pool).Update("owner_id", user.ID).Error; err != nil {
		t.Fatal(err)
	}
	domainRequestWithDraw[domainPurchaseDTO](t, router, session, "/api/domain-catalog/purchase", input, 0, 201)
}
