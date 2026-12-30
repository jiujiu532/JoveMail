package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"
	"time"

	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

func TestDonateSuspendedDomainSupply(t *testing.T) {
	db := donateHTTPDB(t)
	owner := models.User{Email: "owner@example.test", Enabled: true, EmailVerified: true, Role: models.UserRoleUser, DailyLimit: 1000}
	other := models.User{Email: "other@example.test", Enabled: true, EmailVerified: true, Role: models.UserRoleUser, DailyLimit: 1000}
	for _, user := range []*models.User{&owner, &other} {
		if err := db.Create(user).Error; err != nil {
			t.Fatal(err)
		}
	}
	// 一侧失败、另一侧仍保留上次有效的 MX 状态，两个入口都应停止分配。
	root := models.Domain{Domain: "root.com", OwnerID: &owner.ID, Mode: models.DomainModePublic, Active: true, MXVerified: true, PoolOrigin: models.PoolOriginUser, PoolMembership: models.PoolMembershipSuspended}
	wild := models.Domain{Domain: "wild.com", OwnerID: &owner.ID, Mode: models.DomainModePublic, Active: true, WildcardEnabled: true, PoolOrigin: models.PoolOriginUser, PoolMembership: models.PoolMembershipSuspended}
	for _, d := range []*models.Domain{&root, &wild} {
		if err := db.Create(d).Error; err != nil {
			t.Fatal(err)
		}
	}
	h, engine := domainPurchaseTestHandler(t, db)
	engine.(*gin.Engine).GET("/api/domains/available", h.availableDomains)
	for _, user := range []models.User{other, owner} {
		headers := purchaseSessionHeaders(t, h, user)
		available := perform(engine, http.MethodGet, "/api/domains/available", nil, headers)
		if available.Code != http.StatusOK {
			t.Fatalf("available status=%d", available.Code)
		}
		public, private := decodeAvailableDomainNames(t, available.Body.Bytes())
		if public[root.Domain] || public[wild.Domain] || private[root.Domain] || private[wild.Domain] {
			t.Fatalf("suspended domain in catalog for user %d", user.ID)
		}
		for _, target := range []struct{ domain, subdomain string }{{root.Domain, ""}, {wild.Domain, "child"}} {
			resp := perform(engine, http.MethodPost, "/api/generate-email", map[string]any{
				"terms_version": domainTermsVersion, "prefix": "test", "domain": target.domain, "subdomain": target.subdomain,
			}, headers)
			if resp.Code < 400 || resp.Code >= 500 {
				t.Errorf("owner=%t domain=%s generate=%d", user.ID == owner.ID, target.domain, resp.Code)
			}
		}
	}
	if n := countFirstPartyMailboxes(t, db); n != 0 {
		t.Fatalf("created %d mailboxes while suspended", n)
	}
}

const donateSettingsPath = "/api/admin/donate-rewards/settings"
const donateMePath = "/api/donate-rewards/me"

func donationRequest(t *testing.T, h *Handler) func(*models.User, string, string, any, int) map[string]any {
	t.Helper()
	var user *models.User
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set(userContext, user); c.Next() })
	r.PUT(donateSettingsPath, h.putAdminDonateRewardSettings)
	r.GET(donateSettingsPath, h.getAdminDonateRewardSettings)
	r.GET(donateMePath, h.donateRewardsMe)
	r.POST("/api/domains/:id/donate", h.donateDomain)
	r.POST("/api/domains/:id/leave-pool", h.leavePoolDomain)
	r.POST("/api/donate-rewards/draws", h.donateRewardDraw)
	r.POST("/api/admin/donate-rewards/users/:id/unblock", h.unblockDonateUser)
	return func(as *models.User, method, path string, body any, want int) map[string]any {
		t.Helper()
		user = as
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequestWithContext(context.Background(), method, path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s status=%d body=%s", method, path, rec.Code, rec.Body.String())
		}
		if want != http.StatusOK {
			return nil
		}
		var reply struct {
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		return reply.Data
	}
}

func TestDonateStalePageCannotWithdrawNewLedger(t *testing.T) {
	db := donateHTTPDB(t)
	owner := models.User{Email: "owner@example.test", Enabled: true, Role: models.UserRoleUser}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{Domain: "example.com", OwnerID: &owner.ID, Mode: models.DomainModePrivate, Active: true, MXVerified: true, WildcardEnabled: true}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	settings, err := domainpool.LoadSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&settings).Update("machine_json", drawOnlySettings(t)).Error; err != nil {
		t.Fatal(err)
	}
	request := donationRequest(t, &Handler{DB: db})
	leave := fmt.Sprintf("/api/domains/%d/leave-pool", d.ID)
	donate := func() any {
		preview := request(&owner, "GET", fmt.Sprintf("%s?domain_id=%d", donateMePath, d.ID), nil, 200)
		return request(&owner, "POST", fmt.Sprintf("/api/domains/%d/donate", d.ID), preview, 200)["ledger"].(map[string]any)["id"]
	}
	// 两页均看到原单。乙页在冷静期内撤回并重捐，甲页稍后才提交旧确认。
	original := donate()
	page := func() any {
		return request(&owner, "GET", donateMePath, nil, 200)["ledgers"].([]any)[0].(map[string]any)["id"]
	}
	first, second := page(), page()
	if first != original || second != original {
		t.Fatal("pages disagree")
	}
	request(&owner, "POST", leave, gin.H{"ledger_id": second}, 200)
	next := donate()
	if next == first {
		t.Fatal("ledger id reused")
	}
	if err := db.Model(&models.DonateDomainLedger{}).Where("id = ?", next).Update("eligible_from", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	request(&owner, "POST", leave, gin.H{"ledger_id": first}, 409)
	for _, invalid := range []any{gin.H{}, gin.H{"ledger_id": 0}, gin.H{"ledger_id": "1"}, gin.H{"ledger_id": -1}} {
		request(&owner, "POST", leave, invalid, 400)
	}
	if err := db.First(&d, d.ID).Error; err != nil || !domainpool.IsDonation(d) {
		t.Fatal("supply lost", err)
	}
	if page() != next || request(&owner, "GET", donateMePath, nil, 200)["donate_exit_count"] != float64(0) {
		t.Fatal("stale page changed the new donation or credit")
	}
	request(&owner, "POST", leave, gin.H{"ledger_id": next}, 200)
	request(&owner, "POST", leave, gin.H{"ledger_id": next}, 409)
	me := request(&owner, "GET", donateMePath, nil, 200)
	if me["donate_exit_count"] != float64(1) || me["violations"].([]any)[0].(map[string]any)["ledger_id"] != next {
		t.Fatal("wrong violation", me)
	}
}

func drawOnlySettings(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("../domainpool/testdata/draws-only.json")
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestDonateDrawOnlySettingsRoundTrip(t *testing.T) {
	db := donateHTTPDB(t)
	manager := models.User{Email: "staff@example.test", Enabled: true, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDonations}}
	if err := db.Create(&manager).Error; err != nil {
		t.Fatal(err)
	}
	request := donationRequest(t, &Handler{DB: db})
	input := request(&manager, "GET", donateSettingsPath, nil, 200)
	input["expected_version"] = input["version"]
	input["machine_json"] = drawOnlySettings(t)
	saved := request(&manager, "PUT", donateSettingsPath, input, 200)
	var stored models.DonateRewardSettings
	if err := db.First(&stored, 1).Error; err != nil {
		t.Fatal(err)
	}
	var machine map[string]any
	if err := json.Unmarshal([]byte(stored.MachineJSON), &machine); err != nil {
		t.Fatal(err)
	}
	if machine["base_cents"] != float64(0) || machine["base_api_calls"] != float64(0) || machine["base_draws"] != float64(1) {
		t.Errorf("missing defaults: %v", machine)
	}
	var original map[string]any
	if err := json.Unmarshal([]byte(input["machine_json"].(string)), &original); err != nil || !reflect.DeepEqual(original["prizes"], machine["prizes"]) {
		t.Fatal("prizes changed during normalization", machine["prizes"], err)
	}
	if saved["machine_json"] != stored.MachineJSON || request(&manager, "GET", donateMePath, nil, 200)["machine_json"] != stored.MachineJSON {
		t.Fatal("published configuration differs from saved configuration")
	}
	for _, bad := range []any{nil, "0", false, 1.5, -1} {
		machine["base_cents"] = bad
		data, err := json.Marshal(machine)
		if err != nil {
			t.Fatal(err)
		}
		saved["expected_version"] = saved["version"]
		saved["machine_json"] = string(data)
		request(&manager, "PUT", donateSettingsPath, saved, 400)
	}
}

func TestDonateSettingsPreviewAndAccountDrawAfterWithdrawal(t *testing.T) {
	db := donateHTTPDB(t)
	h := &Handler{DB: db}
	h.Config.ExpectedMX = "mx.example.test"
	owner := models.User{Email: "owner@example.test", Enabled: true, Role: models.UserRoleUser}
	other := models.User{Email: "other@example.test", Enabled: true, Role: models.UserRoleUser}
	manager := models.User{Email: "staff@example.test", Enabled: true, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDonations}}
	for _, u := range []*models.User{&owner, &other, &manager} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}
	d := models.Domain{Domain: "example.com", OwnerID: &owner.ID, Mode: models.DomainModePrivate, Active: true, MXVerified: true, WildcardEnabled: true}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	request := donationRequest(t, h)
	input := request(&manager, "GET", donateSettingsPath, nil, 200)
	input["expected_version"] = input["version"]
	input["machine_json"] = `{"base_draws":1,"levels":[{"name":"basic","days":0,"factor_bps":10000}],"prizes":[{"id":"boost","kind":"growth_boost","days":5,"weight":1}]}`
	request(&owner, "PUT", donateSettingsPath, input, 404)
	saved := request(&manager, "PUT", donateSettingsPath, input, 200)
	request(&manager, "PUT", donateSettingsPath, input, 409)
	preview := fmt.Sprintf("%s?domain_id=%d", donateMePath, d.ID)
	donate := fmt.Sprintf("/api/domains/%d/donate", d.ID)
	request(&other, "GET", preview, nil, 404)
	first := request(&owner, "GET", preview, nil, 200)
	saved["expected_version"] = saved["version"]
	saved["commitment_days"] = 31
	request(&manager, "PUT", donateSettingsPath, saved, 200)
	request(&owner, "POST", donate, first, 409)
	current := request(&owner, "GET", preview, nil, 200)
	entry := request(&owner, "POST", donate, current, 200)
	request(&owner, "POST", donate, current, 409)
	if err := db.Model(&models.DonateDomainLedger{}).Where("domain_id = ?", d.ID).Update("eligible_from", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	request(&owner, "POST", fmt.Sprintf("/api/domains/%d/leave-pool", d.ID), gin.H{"ledger_id": entry["ledger"].(map[string]any)["id"]}, 200)
	if err := domainpool.ProcessDue(db, time.Now()); err != nil {
		t.Fatal(err)
	}
	me := request(&owner, "GET", donateMePath, nil, 200)
	if me["donate_exit_count"] != float64(1) || len(me["ledgers"].([]any)) != 0 || me["account"].(map[string]any)["draws_available"] != float64(1) {
		t.Fatalf("wrong account view %+v", me)
	}
	result := request(&owner, "POST", "/api/donate-rewards/draws", gin.H{"prize_id": "ignored"}, 200)
	if result["prize_id"] != "boost" || result["draws_available"] != float64(0) {
		t.Fatal(result)
	}
	request(&owner, "POST", "/api/donate-rewards/draws", gin.H{}, 409)
	release := fmt.Sprintf("/api/admin/donate-rewards/users/%d/unblock", owner.ID)
	request(&owner, "POST", release, gin.H{}, 404)
	// 默认 exit_limit=3 时仅 1 次违规未达封禁阈值，单人解封必须拒绝并返回 409 且保留有效违规。
	request(&manager, "POST", release, gin.H{}, 409)
	me = request(&owner, "GET", donateMePath, nil, 200)
	if me["donate_exit_count"] != float64(1) {
		t.Fatalf("unreached threshold must preserve active violation: %+v", me)
	}
	// 将生效阈值下调至 1 后，用户达到封禁阈值，单人解封生效并清除全部有效违规。
	latestSettings := request(&manager, "GET", donateSettingsPath, nil, 200)
	latestSettings["expected_version"] = latestSettings["version"]
	latestSettings["exit_limit"] = 1
	request(&manager, "PUT", donateSettingsPath, latestSettings, 200)
	request(&manager, "POST", release, gin.H{}, 200)
	var violation models.DonateViolation
	if err := db.First(&violation).Error; err != nil || violation.ReleasedBy == nil || *violation.ReleasedBy != manager.ID {
		t.Fatal(violation, err)
	}
	me = request(&owner, "GET", donateMePath, nil, 200)
	if me["donate_exit_count"] != float64(0) || me["last_draw"] == nil {
		t.Fatal(me)
	}
}
