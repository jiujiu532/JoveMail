package pgtest

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	appdb "jovemail/internal/db"
	"jovemail/internal/domainpool"
	httpapi "jovemail/internal/http"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func catalogUser(t *testing.T, db *gorm.DB, email string) models.User {
	t.Helper()
	u := models.User{Email: email, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	requirePG(t, db.Create(&u).Error)
	return u
}

// PG06 只有地址冲突允许换前缀，其他唯一约束失败必须撤销整单。
func TestPostgresDomainCatalogBatch(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		status               int
		boxes, cents, orders int64
		rows                 []int64
	}{
		{"prefix_collision", http.StatusCreated, 2, 75, 1, []int64{0, 1, 1}},
		{"second_insert_rollback", http.StatusInternalServerError, 0, 100, 0, []int64{1, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := openPostgres(t)
			buyer := catalogUser(t, db, "buyer@example.test")
			d := models.Domain{Domain: "pool.test", Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn,
				PoolOrigin: models.PoolOriginSite, Active: true, MXVerified: true}
			requirePG(t, db.Create(&d).Error)
			requirePG(t, db.Create(&models.SystemBillingSettings{ID: 1, DomainUnitCents: 25}).Error)
			var freePlan models.Plan
			requirePG(t, db.First(&freePlan, "code = ?", models.PlanCodeFree).Error)
			requirePG(t, db.Model(&freePlan).Update("domain_free_monthly", 1).Error)
			freePlan.DomainFreeMonthly = 1
			_, _, benefitErr := quota.PublishPlanBenefitVersionIfChanged(db, &freePlan, 0, time.Now().UTC())
			requirePG(t, benefitErr)
			requirePG(t, db.Create(&models.CreditLedger{UserID: buyer.ID, DeltaCents: 100, Reason: models.CreditReasonManualAdjust, RefID: "fixture"}).Error)
			const chosen = "chosen@pool.test"
			if tc.status == http.StatusCreated {
				holder := catalogUser(t, db, "holder@example.test")
				box := models.Mailbox{OwnerID: holder.ID, DomainID: d.ID, Email: chosen, LocalPart: "chosen", Host: d.Domain}
				requirePG(t, db.Create(&box).Error)
			} else {
				requirePG(t, db.Exec("CREATE UNIQUE INDEX pg06_one_box ON mailboxes(domain_id)").Error)
			}

			// 记录实际插入结果，避免未尝试指定前缀或提前返回 500 也能通过。
			var attempts []string
			var inserted []int64
			requirePG(t, db.Callback().Create().After("gorm:create").Register("pg06:observe", func(tx *gorm.DB) {
				if box, ok := tx.Statement.Dest.(*models.Mailbox); ok {
					attempts = append(attempts, box.Email)
					inserted = append(inserted, tx.RowsAffected)
				}
			}))
			cal, calRow, calErr := appdb.ConfirmSiteCalendar(db, "UTC", nil, models.SiteCalendarSourceInstall, time.Now().UTC())
			requirePG(t, calErr)
			h := &httpapi.Handler{DB: db, Sessions: auth.NewSessionService("", db), APIKeys: auth.APIKeyService{DB: db, Calendar: cal}, Clock: localday.RealClock{}}
			h.SetCalendarWithRecord(cal, calRow)
			token, err := h.Sessions.Create(buyer.ID, buyer.Role, time.Hour)
			requirePG(t, err)
			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/domain-catalog/purchase", strings.NewReader(`{
				"domain":"pool.test","count":2,"prefix":"chosen","request_id":"batch","terms_version":"domain-v1",
				"payment_mode":"combined","expected_covered":1,"expected_unit_cents":25,"expected_cents":25}`))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Sec-Fetch-Site", "same-origin")
			req.Header.Set(httpapi.ConsoleContractHeader, httpapi.ConsoleContractVersion)
			req.AddCookie(&http.Cookie{Name: "jovemail_session", Value: token})
			res := httptest.NewRecorder()
			httpapi.NewRouter(h).ServeHTTP(res, req)
			if res.Code != tc.status || !slices.Equal(inserted, tc.rows) || attempts[0] != chosen {
				t.Fatalf("status=%d attempts=%v inserted=%v", res.Code, attempts, inserted)
			}
			var boxes []models.Mailbox
			requirePG(t, db.Where("owner_id = ?", buyer.ID).Order("id").Find(&boxes).Error)
			var orders int64
			requirePG(t, db.Model(&models.WalletOperation{}).Where("user_id = ?", buyer.ID).Count(&orders).Error)
			requirePG(t, db.First(&d, d.ID).Error)
			requirePG(t, db.First(&buyer, buyer.ID).Error)
			balance, err := billing.WalletBalance(db, buyer.ID)
			requirePG(t, err)
			if int64(len(boxes)) != tc.boxes || d.MailboxCreatedCount != tc.boxes || buyer.DomainMailboxToday != tc.boxes || buyer.PublicMailboxToday != tc.boxes || orders != tc.orders || balance.Cents != tc.cents {
				t.Fatalf("boxes=%d domain=%d daily=%d public=%d orders=%d cents=%d", len(boxes), d.MailboxCreatedCount, buyer.DomainMailboxToday, buyer.PublicMailboxToday, orders, balance.Cents)
			}
			if tc.status == http.StatusCreated {
				var reply struct {
					Data struct {
						Items []struct {
							ID    uint
							Email string
						}
					}
				}
				requirePG(t, json.Unmarshal(res.Body.Bytes(), &reply))
				for i, box := range boxes {
					if len(reply.Data.Items) != 2 || reply.Data.Items[i].ID != box.ID || reply.Data.Items[i].Email != box.Email || box.Email == chosen || attempts[i+1] != box.Email {
						t.Fatalf("unexpected receipt: %+v", reply.Data.Items)
					}
				}
			}
		})
	}
}

// PG10 两域同时满期，各发一笔奖励，重叠供给只累计一份成长。
func TestPostgresDonationGrowthRewardsAndDraw(t *testing.T) {
	db := openPostgres(t)
	u := catalogUser(t, db, "donor@example.test")
	machine := domainpool.MachineConfig{
		BaseCents: 103, BaseAPICalls: 101, BaseDraws: 1,
		Levels: []domainpool.Level{{Name: "first", FactorBPS: 15000}},
		Prizes: []domainpool.PrizeSpec{{ID: "calls", Kind: models.DonatePrizeAPICalls, APICalls: 20, Weight: 1}},
	}
	settings, err := domainpool.LoadSettings(db)
	requirePG(t, err)
	requirePG(t, db.Model(&settings).Update("machine_json", machine.JSON()).Error)
	const day = 24 * time.Hour
	start := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	for _, name := range []string{"example.com", "example.cn"} {
		d := models.Domain{OwnerID: &u.ID, Domain: name, Mode: models.DomainModePrivate, Active: true, MXVerified: true, WildcardEnabled: true}
		requirePG(t, db.Create(&d).Error)
		requirePG(t, db.Transaction(func(tx *gorm.DB) error {
			_, err := domainpool.DonateAt(tx, u.ID, d.ID, nil, start)
			return err
		}))
	}
	check := func(at time.Time, days, draws, cents, calls int64) {
		t.Helper()
		s, err := domainpool.ReadSummary(db, u.ID, machine, at)
		requirePG(t, err)
		b, err := billing.WalletBalance(db, u.ID)
		requirePG(t, err)
		if s.GrowthDays != days || s.DrawsAvailable != draws || b.Cents != cents || b.Calls != calls {
			t.Fatalf("at %v summary=%+v balance=%+v", at, s, b)
		}
	}
	before := start.Add(7*day - time.Microsecond)
	requirePG(t, domainpool.ProcessDue(db, before))
	check(before, 0, 0, 0, 0)
	now := start.Add(10 * day)
	for range 2 {
		requirePG(t, domainpool.ProcessDue(db, now))
		check(now, 3, 2, 310, 302)
	}
	draw := func(conn *gorm.DB) error {
		return conn.Transaction(func(tx *gorm.DB) error {
			_, err := domainpool.DrawOnce(tx, u.ID, now)
			return err
		})
	}
	requirePG(t, draw(db))
	check(now, 3, 1, 310, 322)
	// 两个独立事务争最后一次，等待两者结束后再核对持久结果。
	results := raceOnRow(t, db, &models.DonateAccount{UserID: u.ID}, func(conn *gorm.DB, _ int) error { return draw(conn) })
	a, b := results[0], results[1]
	if a != nil {
		a, b = b, a
	}
	if a != nil || !errors.Is(b, domainpool.ErrDrawUnavailable) {
		t.Fatalf("last draw errors: %v, %v", a, b)
	}
	requirePG(t, domainpool.ProcessDue(db, now.Add(day)))
	check(now.Add(day), 4, 0, 310, 342)
	var draws int64
	requirePG(t, db.Model(&models.DonateDomainDraw{}).Where("user_id = ? AND granted = ?", u.ID, true).Count(&draws).Error)
	if draws != 2 {
		t.Fatalf("granted draws=%d, want 2", draws)
	}
}
