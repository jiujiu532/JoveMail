package httpapi

import (
	"encoding/json"
	"math"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/models"
)

func TestDomainCatalogPaidReplayAfterPolicyChange(t *testing.T) {
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "policy@example.test", nil, models.UserRoleUser)
	domain := models.Domain{Domain: "supply.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite}
	for _, row := range []any{
		&domain,
		&models.SystemBillingSettings{ID: 1, DomainUnitCents: 25},
		&models.CreditLedger{UserID: user.ID, DeltaCents: 100, Reason: models.CreditReasonManualAdjust, RefID: "fixture"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	h, router := domainPurchaseTestHandler(t, db)
	seedDomainConsent(t, db, user.ID)
	key, plain, err := h.APIKeys.CreateFor(&user.ID, "domain", 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(key).Update("allow_mailbox_spend", true).Error; err != nil {
		t.Fatal(err)
	}
	headers := map[string]string{"X-API-Key": plain}
	body := map[string]any{"domain": domain.Domain, "count": 2, "ttl_hours": 8, "payment_mode": "balance", "expected_cents": 50}
	purchase := func(ref string, want int, message string) []domainPurchaseItemDTO {
		t.Helper()
		body["request_id"] = ref
		res := perform(router, http.MethodPost, "/api/domain-catalog/purchase", body, headers)
		var reply testEnvelope[domainPurchaseDTO]
		if err := json.Unmarshal(res.Body.Bytes(), &reply); err != nil || res.Code != want || message != "" && reply.Error != message {
			t.Fatalf("purchase %s = %d (%v), want %d %q, decode error %v", ref, res.Code, reply.Error, want, message, err)
		}
		return reply.Data.Items
	}
	original := purchase("paid", 201, "")
	if len(original) != 2 || original[0].ExpiresAt == nil || original[1].ExpiresAt == nil {
		t.Fatalf("missing receipt items or expiry: %+v", original)
	}
	for _, tc := range []struct {
		name, message string
		settings      map[string]any
	}{
		{"count", "count is outside the allowed range", map[string]any{"domain_buy_max": 1}},
		{"ttl", "ttl is outside the allowed range", map[string]any{"domain_buy_max": 20, "domain_ttl_max_hours": 6}},
		{"disabled", "domain plane is disabled", map[string]any{"domain_ttl_max_hours": 72, "domain_enabled": false}},
	} {
		if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = 1").Updates(tc.settings).Error; err != nil {
			t.Fatal(err)
		}
		if got := purchase("paid", 201, ""); !reflect.DeepEqual(got, original) {
			t.Fatalf("policy %s changed receipt: %+v", tc.name, got)
		}
		purchase("new-"+tc.name, 409, tc.message)
	}
	body["count"] = 1
	purchase("paid", 409, billing.ErrReplayConflict.Error())
	body["count"] = 2
	if err := db.Model(&models.PurchaseConsent{}).Where("user_id = ?", user.ID).Update("version", "old").Error; err != nil {
		t.Fatal(err)
	}
	purchase("paid", 428, "")
	if err := db.Model(&models.PurchaseConsent{}).Where("user_id = ?", user.ID).Update("version", domainTermsVersion).Error; err != nil {
		t.Fatal(err)
	}
	key.Scope = models.APIKeyScope{Operations: []string{"purchaseDomainCatalog"}, DomainIDs: []uint{domain.ID + 1}}
	if err := db.Model(key).Select("scope").Updates(key).Error; err != nil {
		t.Fatal(err)
	}
	purchase("paid", 404, "not_found")
	key.Scope.DomainIDs = []uint{domain.ID}
	if err := db.Model(key).Select("scope").Updates(key).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.Mailbox{}).Where("id = ?", original[0].ID).Update("expires_at", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	purchase("paid", 409, billing.ErrUnconfirmed.Error())
	if balance, err := billing.WalletBalance(db, user.ID); err != nil || balance.Cents != 50 {
		t.Fatalf("wallet after replay = %+v, error %v", balance, err)
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.DomainMailboxToday != 2 || user.MonthUsed != 4 || countFirstPartyMailboxes(t, db) != 2 {
		t.Fatalf("after replay: created %d, calls %d, error %v", user.DomainMailboxToday, user.MonthUsed, err)
	}
}

func TestFreeMailboxConfirmationAfterPriceChange(t *testing.T) {
	for _, path := range []string{"/api/generate-email", "/api/domain-catalog/purchase"} {
		t.Run(path, func(t *testing.T) {
			db, user, router, session := domainQuoteFixture(t)
			pool := quotePoolDomain("repriced.test", 0)
			if err := db.Create(&pool).Error; err != nil {
				t.Fatal(err)
			}
			// 页面确认免费，但成交时单价已变为 25 分，且套餐足以全额抵扣。
			zero := int64(0)
			input := domainPurchaseRequest{Count: 1, Domain: pool.Domain, Prefix: "same", TermsVersion: domainTermsVersion, ExpectedUnitCents: &zero}
			if res := perform(router, http.MethodPost, path, input, session); res.Code != 409 || !strings.Contains(res.Body.String(), billing.ErrPriceChanged.Error()) {
				t.Errorf("stale free confirmation = %d, want price conflict", res.Code)
			}
			remaining, _, err := billing.DomainAllowance(db, &user, time.Now())
			if err != nil || remaining != 1 || countFirstPartyMailboxes(t, db) != 0 {
				t.Fatalf("rejected confirmation changed allowance or inventory: remaining=%d err=%v", remaining, err)
			}
			if err := db.Model(&models.SystemBillingSettings{}).Where("id = 1").Update("domain_unit_cents", 0).Error; err != nil {
				t.Fatal(err)
			}
			if res := perform(router, http.MethodPost, path, input, session); res.Code != 201 {
				t.Fatalf("free creation = %d", res.Code)
			}
			if err := db.Model(&models.SystemBillingSettings{}).Where("id = 1").Update("domain_unit_cents", 25).Error; err != nil {
				t.Fatal(err)
			}
			if res := perform(router, http.MethodPost, "/api/generate-email", input, session); res.Code != 200 || decodeEnvelope(t, res.Body.Bytes())["reuse"] != true {
				t.Fatalf("existing mailbox reuse = %d", res.Code)
			}
		})
	}
}

func TestDomainCatalogRejectsUnsafeCountAndTTL(t *testing.T) {
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "bounds@example.test", nil, models.UserRoleUser)
	domain := models.Domain{Domain: "bounds.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	h, router := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, h, user)
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = 1").Update("domain_ttl_max_hours", math.MaxInt).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ count, ttl int }{{-1, 0}, {math.MaxInt, 0}, {1, -1}, {1, math.MaxInt}} {
		input := domainPurchaseRequest{TermsVersion: domainTermsVersion, RequestID: "bounds", Domain: domain.Domain, Count: tc.count, TTLHours: tc.ttl}
		got := perform(router, http.MethodPost, "/api/domain-catalog/purchase", input, headers)
		if got.Code != http.StatusConflict || countFirstPartyMailboxes(t, db) != 0 {
			t.Fatalf("count %d ttl %d = %d, want 409 and no delivery", tc.count, tc.ttl, got.Code)
		}
	}
}

func TestGenerateEmailRestrictedTTLRejectsCreationButReuses(t *testing.T) {
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "quick@example.test", nil, models.UserRoleUser)
	domain := models.Domain{Domain: "quick.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	h, router := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, h, user)
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = 1").Updates(map[string]any{"domain_ttl_min_hours": 1, "domain_ttl_max_hours": 6}).Error; err != nil {
		t.Fatal(err)
	}
	input := domainPurchaseRequest{Domain: domain.Domain, TermsVersion: domainTermsVersion, Prefix: "new", Count: 1, TTLHours: 3}
	const quickPath = "/api/generate-email"
	got := perform(router, http.MethodPost, quickPath, input, headers)
	if got.Code != 409 || countFirstPartyMailboxes(t, db) != 0 {
		t.Fatalf("quick creation with required expiry = %d, want 409 and no delivery", got.Code)
	}
	if !strings.Contains(got.Body.String(), "/api/domain-catalog/purchase") || !strings.Contains(got.Body.String(), "ttl_hours") {
		t.Fatalf("missing instructions for timed purchase: %s", got.Body.String())
	}
	res := perform(router, http.MethodPost, "/api/domain-catalog/purchase", input, headers)
	var receipt testEnvelope[domainPurchaseDTO]
	if res.Code != 201 || json.Unmarshal(res.Body.Bytes(), &receipt) != nil || len(receipt.Data.Items) != 1 || receipt.Data.Items[0].ExpiresAt == nil {
		t.Fatalf("timed purchase = %d: %s", res.Code, res.Body.String())
	}
	original := receipt.Data.Items[0]
	reuse := func() {
		t.Helper()
		res := perform(router, http.MethodPost, quickPath, generateEmailRequest{Domain: domain.Domain, Prefix: input.Prefix}, headers)
		if res.Code != 200 {
			t.Fatalf("reuse = %d: %s", res.Code, res.Body.String())
		}
		data := decodeEnvelope(t, res.Body.Bytes())
		if data["reuse"] != true || data["email"] != original.Email {
			t.Fatal("expected original mailbox")
		}
	}
	reuse()
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = 1").Updates(map[string]any{"domain_buy_min": 2, "domain_ttl_min_hours": 0}).Error; err != nil {
		t.Fatal(err)
	}
	other := generateEmailRequest{Domain: domain.Domain, Prefix: "other", TermsVersion: domainTermsVersion}
	if res := perform(router, http.MethodPost, quickPath, other, headers); res.Code != 409 || !strings.Contains(res.Body.String(), "count is outside") {
		t.Fatalf("quick creation below minimum = %d: %s", res.Code, res.Body.String())
	}
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = 1").Update("domain_enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	reuse()
	var box models.Mailbox
	if err := db.First(&box, original.ID).Error; err != nil || box.ExpiresAt == nil || !box.ExpiresAt.Equal(*original.ExpiresAt) {
		t.Fatalf("reuse changed expiry to %v, error %v", box.ExpiresAt, err)
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.DomainMailboxToday != 1 || countFirstPartyMailboxes(t, db) != 1 {
		t.Fatalf("daily creations after reuse = %d, error %v", user.DomainMailboxToday, err)
	}
}
