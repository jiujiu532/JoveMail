package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// 用独立路由验证主会话待装配的入口，不依赖生产路由表的编辑时序。
func walletHTTP(t *testing.T, db *gorm.DB) (*Handler, http.Handler) {
	t.Helper()
	h, _ := domainPurchaseTestHandler(t, db)
	r := gin.New()
	r.Use(gin.RecoveryWithWriter(io.Discard), h.loadSession(), h.optionalAPIKey(), h.requireSameOriginSessionWrite())
	api := r.Group("/api")
	admin := api.Group("", h.requireAdminSessionMiddleware())
	h.registerWalletRoutes(api, admin)
	admin.PATCH("/admin/billing-rules", h.adminPatchBillingRules)
	admin.PATCH("/admin/payment-settings", h.adminPatchPaymentSettings)
	admin.GET("/admin/quota-settings", h.adminQuotaSettings)
	admin.PATCH("/admin/quota-settings", h.patchAdminQuotaSettings)
	api.POST("/billing/checkout", h.createBillingCheckout)
	api.GET("/billing/balance", h.getBillingBalance)
	api.POST("/billing/manual-claim", h.createManualClaim)
	api.GET("/api-keys", h.listAPIKeys)
	api.POST("/api-keys", h.createAPIKey)
	api.PATCH("/api-keys/:id", h.patchAPIKey)
	api.DELETE("/api-keys/:id", h.deleteAPIKey)
	api.POST("/domain-catalog/purchase", h.purchaseDomainCatalog)
	api.POST("/generate-email", h.generateEmail)
	api.GET("/mailboxes", h.listMailboxes)
	api.GET("/mailboxes/stats", h.mailboxStats)
	// 在已授权的列表入口模拟不同的服务端结果，不给测试路径开权限例外。
	api.GET("/emails", func(c *gin.Context) {
		status, _ := strconv.Atoi(c.Query("status"))
		if status == 0 {
			panic("test interruption")
		}
		if status >= 400 {
			fail(c, status, "simulated error")
			return
		}
		writeJSON(c, status, gin.H{"items": []string{}})
	})
	return h, r
}

func TestWalletHTTPAuthorizationAndResponseAccounting(t *testing.T) {
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "wallet-key@example.test", nil, models.UserRoleUser)
	quotaSeedPlan(t, db, "free", `{"api_call_daily":1,"api_call_monthly":3}`)
	if err := db.Create(&models.SystemBillingSettings{ID: 1, APIPackCents: 50, APIPackCalls: 2}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.CreditLedger{UserID: user.ID, DeltaCents: 120, Reason: models.CreditReasonManualAdjust, RefID: "fixture"}).Error; err != nil {
		t.Fatal(err)
	}
	h, r := walletHTTP(t, db)
	session := purchaseSessionHeaders(t, h, user)
	session["Sec-Fetch-Site"] = "same-origin"
	if got := perform(r, "POST", "/api/api-keys", map[string]any{"name": "forbidden", "auto_exchange": true}, session); got.Code != 400 {
		t.Fatalf("missing budget status=%d", got.Code)
	}
	got := perform(r, "POST", "/api/api-keys", map[string]any{"name": "limited", "allow_api_wallet": true, "auto_exchange": true, "exchange_daily_cents": 50, "exchange_monthly_cents": 100}, session)
	if got.Code != 201 {
		t.Fatalf("create status=%d", got.Code)
	}
	var result struct {
		Data struct {
			Key   models.APIKey `json:"api_key"`
			Plain string        `json:"plain_key"`
		} `json:"data"`
	}
	if err := json.Unmarshal(got.Body.Bytes(), &result); err != nil {
		t.Fatal("invalid create response")
	}
	k := result.Data.Key
	if !k.AllowAPIWallet || !k.AutoExchange || k.AllowMailboxSpend || k.ExchangeDailyCents != 50 {
		t.Fatal("wrong key billing permissions")
	}
	headers := map[string]string{"X-API-Key": result.Data.Plain}
	call := func(status int, want int) {
		t.Helper()
		got := perform(r, "GET", "/api/emails?status="+strconv.Itoa(status), nil, headers)
		if got.Code != want {
			t.Fatalf("call %d got %d want %d", status, got.Code, want)
		}
	}
	call(200, 200)
	for _, status := range []int{400, 403, 404, 409, 429, 500, 503} {
		call(status, status)
	}
	if b, err := billing.WalletBalance(db, user.ID); err != nil || b.Cents != 120 || b.Calls != 0 {
		t.Fatalf("rejected calls charged %+v err %v", b, err)
	}
	var pending int64
	if err := db.Model(&models.APICallHold{}).Count(&pending).Error; err != nil || pending != 0 {
		t.Fatalf("unreleased holds %d err %v", pending, err)
	}
	call(202, 202)
	if b, err := billing.WalletBalance(db, user.ID); err != nil || b.Cents != 70 || b.Calls != 1 {
		t.Fatalf("accepted call %+v err %v", b, err)
	}
	listed := perform(r, "GET", "/api/api-keys", nil, session)
	var keys struct {
		Data []models.APIKey `json:"data"`
	}
	if listed.Code != 200 || json.Unmarshal(listed.Body.Bytes(), &keys) != nil || len(keys.Data) != 1 {
		t.Fatalf("key list status=%d", listed.Code)
	}
	if key := keys.Data[0]; !key.ExchangeBudgetLow || key.ExchangeUsedTodayCents != 50 || key.ExchangeUsedMonthCents != 50 {
		t.Fatal("missing automatic exchange on key list")
	}
	path := "/api/api-keys/" + strconv.Itoa(int(k.ID))
	patch := perform(r, "PATCH", path, map[string]any{"allow_api_wallet": false}, session)
	if patch.Code != 200 {
		t.Fatalf("patch status=%d", patch.Code)
	}
	view := decodeEnvelope(t, patch.Body.Bytes())
	if view["exchange_budget_low"] != false || view["exchange_used_today_cents"] != float64(50) || view["exchange_used_month_cents"] != float64(50) {
		t.Fatal("disabling automatic exchange lost usage or kept the warning")
	}
	call(200, 429)
	if err := db.First(&k, k.ID).Error; err != nil || k.AutoExchange || k.AllowAPIWallet || k.TotalUsed != 2 {
		t.Fatalf("incorrect key state or counters err %v", err)
	}
	if got := perform(r, "DELETE", path, nil, session); got.Code != 200 {
		t.Fatalf("delete status=%d", got.Code)
	}
	if b, err := billing.WalletBalance(db, user.ID); err != nil || b.Cents != 70 || b.Calls != 1 {
		t.Fatalf("key deletion lost balance %+v err %v", b, err)
	}
}

func TestWalletHTTPPurchaseReplayAndMonthlyQuote(t *testing.T) {
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "wallet-domain@example.test", nil, models.UserRoleUser)
	plan := models.Plan{Code: "free", DomainFreeMonthly: 1, QuotaJSON: `{"domain_mailbox_daily":5,"mailboxes_total":5}`}
	domain := models.Domain{Domain: "checkout.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite}
	for _, row := range []any{&plan, &domain, &models.SystemBillingSettings{ID: 1, DomainUnitCents: 25}, &models.CreditLedger{UserID: user.ID, DeltaCents: 100, Reason: models.CreditReasonManualAdjust, RefID: "fixture"}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	h, r := walletHTTP(t, db)
	session := purchaseSessionHeaders(t, h, user)
	session["Sec-Fetch-Site"] = "same-origin"
	input := map[string]any{"count": 2, "domain": domain.Domain, "terms_version": domainTermsVersion, "payment_mode": "combined", "request_id": "purchase-23", "expected_cents": 25, "expected_covered": 1, "expected_unit_cents": 25}
	preview := perform(r, "POST", "/api/billing/domain-quote", input, session)
	if preview.Code != 200 {
		t.Fatalf("preview %d", preview.Code)
	}
	q := decodeEnvelope(t, preview.Body.Bytes())
	if q["amount_cents"] != float64(25) || q["covered"] != float64(1) || q["holding_remaining"] != float64(5) {
		t.Fatalf("quote %+v", q)
	}
	// 总价不变也要复核套餐抵扣与单价，失败后原请求号仍可正常使用。
	for field, value := range map[string]int{"expected_covered": 0, "expected_unit_cents": 50} {
		original := input[field]
		input[field] = value
		if got := perform(r, "POST", "/api/domain-catalog/purchase", input, session); got.Code != 409 || countFirstPartyMailboxes(t, db) != 0 {
			t.Fatalf("stale %s = %d", field, got.Code)
		}
		input[field] = original
	}
	seedDomainConsent(t, db, user.ID)
	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&user.ID, "domain", 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	headers := map[string]string{"X-API-Key": plain}
	if got := perform(r, "POST", "/api/domain-catalog/purchase", input, headers); got.Code != 403 {
		t.Fatalf("unauthorized spend %d", got.Code)
	}
	if err := db.Model(key).Update("allow_mailbox_spend", true).Error; err != nil {
		t.Fatal(err)
	}
	var receipt string
	for i := range 2 {
		got := perform(r, "POST", "/api/domain-catalog/purchase", input, headers)
		if got.Code != 201 {
			t.Fatalf("buy %d %s", got.Code, got.Body.String())
		}
		data := decodeEnvelope(t, got.Body.Bytes())
		rows, _ := json.Marshal(data["items"])
		if i == 1 && string(rows) != receipt {
			t.Fatal("replay returned a different receipt")
		}
		receipt = string(rows)
	}
	if n := countFirstPartyMailboxes(t, db); n != 2 {
		t.Fatalf("rows %d", n)
	}
	if b, err := billing.WalletBalance(db, user.ID); err != nil || b.Cents != 75 {
		t.Fatalf("balance %+v err %v", b, err)
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.DomainMailboxToday != 2 || user.MonthUsed != 2 || user.UsedToday != 2 {
		t.Fatalf("domain/day/month %d/%d/%d err %v", user.DomainMailboxToday, user.UsedToday, user.MonthUsed, err)
	}
	if got := perform(r, "POST", "/api/generate-email", map[string]any{"domain": domain.Domain, "terms_version": domainTermsVersion}, session); got.Code != 409 {
		t.Fatalf("quick path bypassed price %d", got.Code)
	}
	stats := perform(r, "GET", "/api/mailboxes/stats", nil, session)
	if stats.Code != 200 || decodeEnvelope(t, stats.Body.Bytes())["domain_mailbox_remaining"] != float64(3) {
		t.Fatalf("stats status %d", stats.Code)
	}
}

func TestCheckoutTopupReplayAfterRepricing(t *testing.T) {
	db := httpTestDB(t)
	user := billingSeedAccount(t, db, "topup@example.test", models.UserRoleUser)
	other := billingSeedAccount(t, db, "other@example.test", models.UserRoleUser)
	settings := models.SystemBillingSettings{ID: 1, TopupCents: 500}
	if err := db.Create(&settings).Error; err != nil {
		t.Fatal(err)
	}
	h, router := walletHTTP(t, db)
	checkout := func(owner models.User, ref string, cents int64, wantError error) map[string]any {
		t.Helper()
		headers := purchaseSessionHeaders(t, h, owner)
		headers["Sec-Fetch-Site"] = "same-origin"
		body := map[string]any{"kind": "topup", "provider": "manual", "request_id": ref, "expected_cents": cents}
		res := perform(router, http.MethodPost, "/api/billing/checkout", body, headers)
		if wantError != nil {
			var reply testEnvelope[any]
			if res.Code != http.StatusConflict || json.Unmarshal(res.Body.Bytes(), &reply) != nil || reply.Error != wantError.Error() {
				t.Fatalf("checkout %s/%d = %d %q, want conflict %v", ref, cents, res.Code, reply.Error, wantError)
			}
			return nil
		}
		if res.Code != http.StatusCreated {
			t.Fatalf("checkout %s/%d = %d", ref, cents, res.Code)
		}
		return decodeEnvelope(t, res.Body.Bytes())
	}
	original := checkout(user, "original", 500, nil)["order"].(map[string]any)
	if err := db.Model(&settings).Update("topup_cents", 600).Error; err != nil {
		t.Fatal(err)
	}
	checkout(user, "original", 600, billing.ErrReplayConflict)
	checkout(other, "original", 500, billing.ErrPriceChanged)
	checkout(user, "new", 500, billing.ErrPriceChanged)
	replay := checkout(user, "original", 500, nil)["order"].(map[string]any)
	if replay["order_no"] != original["order_no"] || replay["amount_cents"] != float64(500) || replay["status"] != models.OrderStatusPending || replay["expire_at"] != original["expire_at"] {
		t.Fatal("replay changed pending topup")
	}
	next := checkout(user, "new", 600, nil)["order"].(map[string]any)
	cancelled := checkout(user, "original", 500, nil)
	old := cancelled["order"].(map[string]any)
	if old["order_no"] != original["order_no"] || old["status"] != models.OrderStatusCancelled || cancelled["instructions"] != nil || cancelled["pay_url"] != nil {
		t.Fatal("cancelled topup became payable again")
	}
	var orders []models.Order
	if err := db.Order("id").Find(&orders).Error; err != nil || len(orders) != 2 || orders[1].OrderNo != next["order_no"] || orders[1].AmountCents != 600 || orders[1].Status != models.OrderStatusPending {
		t.Fatalf("unexpected replacement: orders=%d err=%v", len(orders), err)
	}
}

func TestWalletHTTPExchangeTopupRejectAndApprove(t *testing.T) {
	db := httpTestDB(t)
	root := billingSeedAccount(t, db, "wallet-root@example.test", models.UserRoleAdmin)
	user := billingSeedAccount(t, db, "wallet-user@example.test", models.UserRoleUser)
	if err := db.Create(&models.SystemBillingSettings{ID: 1, APIPackCents: 100, APIPackCalls: 25, TopupCents: 500}).Error; err != nil {
		t.Fatal(err)
	}
	h, r := walletHTTP(t, db)
	session := purchaseSessionHeaders(t, h, user)
	session["Sec-Fetch-Site"] = "same-origin"
	admin := purchaseSessionHeaders(t, h, root)
	admin["Sec-Fetch-Site"] = "same-origin"
	for i := range 2 {
		got := perform(r, "POST", "/api/billing/checkout", map[string]any{"kind": "topup", "expected_cents": 500, "provider": "manual"}, session)
		if got.Code != 201 {
			t.Fatalf("topup %d", got.Code)
		}
		var order models.Order
		if err := db.Where("user_id = ? AND status = ?", user.ID, "pending").First(&order).Error; err != nil {
			t.Fatal(err)
		}
		if got := perform(r, "POST", "/api/billing/manual-claim", map[string]any{"order_no": order.OrderNo, "note": "test"}, session); got.Code != 200 {
			t.Fatalf("claim %d", got.Code)
		}
		if i == 0 {
			path := "/api/admin/orders/" + strconv.Itoa(int(order.ID)) + "/manual-reject"
			if got := perform(r, "POST", path, map[string]any{"reason": "unconfirmed"}, session); got.Code != http.StatusNotFound {
				t.Fatalf("unauthorized review %d", got.Code)
			}
			if err := db.First(&order, order.ID).Error; err != nil || order.Status != models.OrderStatusManualReview {
				t.Fatalf("unauthorized review changed order: %v", err)
			}
			if got := perform(r, "POST", path, map[string]any{"reason": "unconfirmed"}, admin); got.Code != 200 {
				t.Fatalf("reject %d", got.Code)
			}
			if _, status, err := billing.ApproveManualOrder(db, order.ID, ""); err != nil || status != billing.FulfillSkipped {
				t.Fatalf("revived rejected order %v %v", status, err)
			}
		} else if _, status, err := billing.ApproveManualOrder(db, order.ID, ""); err != nil || status != billing.FulfillNew {
			t.Fatalf("approval %v %v", status, err)
		}
	}
	for range 2 {
		got := perform(r, "POST", "/api/billing/exchange", map[string]any{"request_id": "manual-2", "expected_calls": 25, "expected_cents": 100}, session)
		if got.Code != 200 {
			t.Fatalf("exchange %d", got.Code)
		}
	}
	got := perform(r, "GET", "/api/billing/balance", nil, session)
	if got.Code != 200 {
		t.Fatalf("balance %d", got.Code)
	}
	b := decodeEnvelope(t, got.Body.Bytes())
	if b["balance_cents"] != float64(400) || b["api_calls"] != float64(25) {
		t.Fatal("incorrect remaining wallet balance")
	}
}

func TestWalletMeterReleaseOnPanic(t *testing.T) {
	db := httpTestDB(t)
	u := quotaEnforcementUser(t, db, "meter-failure@example.test", nil, models.UserRoleUser)
	_, r := walletHTTP(t, db)
	expiry := time.Now().Add(time.Hour)
	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&u.ID, "panic", 1, 0, &expiry)
	if err != nil {
		t.Fatal(err)
	}
	got := perform(r, "GET", "/api/emails?status=0", nil, map[string]string{"X-API-Key": plain})
	if got.Code != 500 {
		t.Fatalf("status %d", got.Code)
	}
	var n int64
	if err := db.Model(&models.APICallHold{}).Count(&n).Error; err != nil || n != 0 {
		t.Fatalf("holds %d err %v", n, err)
	}
	if err := db.First(key, key.ID).Error; err != nil || key.TotalUsed != 0 {
		t.Fatalf("used %d err %v", key.TotalUsed, err)
	}
}

func TestWalletHTTPManualCompensationAndDelivery(t *testing.T) {
	db := httpTestDB(t)
	root := billingSeedAccount(t, db, "settlement-root@example.test", models.UserRoleAdmin)
	user := billingSeedAccount(t, db, "settlement-user@example.test", models.UserRoleUser)
	delegate := models.User{Email: "settlement-orders@example.test", Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminOrders}, Enabled: true, EmailVerified: true}
	if err := db.Create(&delegate).Error; err != nil {
		t.Fatal(err)
	}
	order := models.Order{UserID: user.ID, OrderNo: "paid-service", Kind: "plan", PlanID: 10, AmountCents: 500, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	h, r := walletHTTP(t, db)
	post := func(who models.User, url string, body map[string]any, status int) {
		t.Helper()
		session := purchaseSessionHeaders(t, h, who)
		session["Sec-Fetch-Site"] = "same-origin"
		if got := perform(r, "POST", url, body, session); got.Code != status {
			t.Fatalf("status %d want %d for %s", got.Code, status, url)
		}
	}
	check := func(cents int64) {
		t.Helper()
		if b, err := billing.WalletBalance(db, user.ID); err != nil || b.Cents != cents || b.Calls != 0 {
			t.Fatalf("balance %+v err %v want %d", b, err, cents)
		}
	}
	compensate := "/api/admin/orders/" + strconv.FormatUint(uint64(order.ID), 10) + "/compensate"
	body := map[string]any{"request_id": "complaint-1", "amount_cents": 500, "reason": "service interruption"}
	for _, actor := range []models.User{user, delegate} {
		post(actor, compensate, body, 404)
	}
	check(0)
	for range 2 {
		post(root, compensate, body, 200)
	}
	body["amount_cents"] = 1
	post(root, compensate, body, 409)
	body["request_id"] = "complaint-2"
	post(root, compensate, body, 400)
	check(500)
	var op models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		op, _, err = billing.PendingDelivery(tx, user.ID, "pending-1", 500, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	settle := "/api/admin/wallet-operations/" + strconv.FormatUint(uint64(op.ID), 10) + "/settle"
	body = map[string]any{"user_id": user.ID, "reason": "verified delivery"}
	post(root, settle, body, 409)
	body["due_cents"] = 501
	post(root, settle, body, 400)
	body["due_cents"] = 300
	for _, actor := range []models.User{user, delegate} {
		post(actor, settle, body, 404)
	}
	body["user_id"] = root.ID
	post(root, settle, body, 404)
	check(0)
	body["user_id"] = user.ID
	for range 2 {
		post(root, settle, body, 200)
	}
	body["due_cents"] = 0
	post(root, settle, body, 409)
	check(200)
	var refund models.CreditLedger
	if err := db.Where("operation_id = ? AND reason = ?", op.ID, "refund").First(&refund).Error; err != nil || refund.ActorID != root.ID || refund.Note != "verified delivery" || refund.DeltaCents != 200 {
		t.Fatalf("missing original operation, actor or amount: %v", err)
	}
}

func TestWalletHTTPPricingValidationAndCheckoutReplay(t *testing.T) {
	db := httpTestDB(t)
	root := billingSeedAccount(t, db, "price-admin@example.test", models.UserRoleAdmin)
	user := billingSeedAccount(t, db, "price-user@example.test", models.UserRoleUser)
	if err := db.Create(&models.SystemQuotaSettings{ID: 1, UserDailyPublicMailboxLimit: 2}).Error; err != nil {
		t.Fatal(err)
	}
	h, r := walletHTTP(t, db)
	rootSession := purchaseSessionHeaders(t, h, root)
	rootSession["Sec-Fetch-Site"] = "same-origin"
	session := purchaseSessionHeaders(t, h, user)
	session["Sec-Fetch-Site"] = "same-origin"
	const rules = "/api/admin/billing-rules"
	const payment = "/api/admin/payment-settings"
	const quotas = "/api/admin/quota-settings"
	const checkout = "/api/billing/checkout"
	if got := perform(r, "GET", quotas, nil, rootSession); got.Code != 200 || decodeEnvelope(t, got.Body.Bytes())["user_daily_public_mailbox_limit"] != float64(0) {
		t.Fatalf("retired cap status %d", got.Code)
	}
	if got := perform(r, "PATCH", quotas, map[string]any{"expected_version": 1, "user_daily_public_mailbox_limit": 9}, rootSession); got.Code != 400 {
		t.Fatalf("accepted retired cap: %d", got.Code)
	}
	if got := perform(r, "PATCH", quotas, map[string]any{"expected_version": 1, "user_daily_public_mailbox_limit": 0, "storage_warn_percent": 80}, rootSession); got.Code != 200 {
		t.Fatalf("compatible settings update: %d", got.Code)
	}
	var cap models.SystemQuotaSettings
	if err := db.First(&cap, 1).Error; err != nil || cap.UserDailyPublicMailboxLimit != 2 || cap.StorageWarnPercent != 80 {
		t.Fatalf("historical cap changed on unrelated update: %v", err)
	}
	if got := perform(r, "PATCH", rules, map[string]any{"expected_version": 1, "topup_cents": 500}, session); got.Code != 404 {
		t.Fatalf("billing rules by ordinary user: %d", got.Code)
	}
	for _, invalid := range []map[string]any{
		{"expected_version": 1, "api_pack_calls": 1},
		{"expected_version": 1, "api_pack_cents": 100},
		{"expected_version": 1, "domain_unit_cents": -1},
		{"expected_version": 1, "outlook_unit_cents": -1},
	} {
		if got := perform(r, "PATCH", rules, invalid, rootSession); got.Code != 400 {
			t.Fatalf("invalid billing rules: %d", got.Code)
		}
	}
	if got := perform(r, "PATCH", payment, map[string]any{"expected_version": 1, "epay_channel": "unknown"}, rootSession); got.Code != 400 {
		t.Fatalf("invalid payment channel: %d", got.Code)
	}
	if got := perform(r, "PATCH", rules, map[string]any{"expected_version": 1, "api_pack_calls": 20, "api_pack_cents": 100, "outlook_unit_cents": 2, "domain_unit_cents": 1, "topup_cents": 500}, rootSession); got.Code != 200 {
		t.Fatalf("price config: %d", got.Code)
	}
	body := map[string]any{"kind": "topup", "expected_cents": 500, "request_id": "payment-1", "provider": "manual"}
	var orderNo string
	for round := range 2 {
		got := perform(r, "POST", checkout, body, session)
		if got.Code != 201 {
			t.Fatalf("checkout %d", got.Code)
		}
		data := decodeEnvelope(t, got.Body.Bytes())
		order := data["order"].(map[string]any)
		if order["amount_cents"] != float64(500) || order["kind"] != "topup" || (round > 0 && order["order_no"] != orderNo) {
			t.Fatal("checkout replay changed original order")
		}
		orderNo = order["order_no"].(string)
	}
	body["request_id"] = "payment-2"
	if got := perform(r, "POST", checkout, body, session); got.Code != 201 {
		t.Fatalf("replacement: %d", got.Code)
	}
	body["request_id"] = "payment-1"
	got := perform(r, "POST", checkout, body, session)
	if got.Code != 201 {
		t.Fatalf("cancelled replay: %d", got.Code)
	}
	view := decodeEnvelope(t, got.Body.Bytes())
	if view["order"].(map[string]any)["status"] != models.OrderStatusCancelled || view["instructions"] != nil || view["pay_url"] != nil {
		t.Fatal("cancelled order offered payment again")
	}
}

func TestWalletHTTPAdminHasFloorButOnlyRootExempt(t *testing.T) {
	db := httpTestDB(t)
	root := billingSeedAccount(t, db, "root-floor@example.test", models.UserRoleAdmin)
	delegate := models.User{Role: models.UserRoleAdmin, Email: "delegate-floor@example.test", Enabled: true, EmailVerified: true, AdminPermissions: models.AdminPermissions{models.AdminOrders}}
	if err := db.Create(&delegate).Error; err != nil {
		t.Fatal(err)
	}
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_keys":1,"domains":1}`)
	quotaSeedPlan(t, db, models.PlanCodePlus, `{"api_keys":2,"domains":2}`)
	h, r := walletHTTP(t, db)
	for _, u := range []models.User{delegate, root} {
		session := purchaseSessionHeaders(t, h, u)
		session["Sec-Fetch-Site"] = "same-origin"
		for i := range 3 {
			got := perform(r, "POST", "/api/api-keys", map[string]any{"name": "test" + strconv.Itoa(i)}, session)
			if i == 2 && u.ID == delegate.ID {
				assertQuotaExhausted(t, got, "api_keys")
				continue
			}
			if got.Code != 201 {
				t.Fatalf("key %d user %d status %d", i, u.ID, got.Code)
			}
		}
		for i := range 2 {
			d := models.Domain{OwnerID: &u.ID, Mode: models.DomainModePrivate, Domain: "d" + strconv.Itoa(int(u.ID)) + "-" + strconv.Itoa(i) + ".test"}
			if err := db.Create(&d).Error; err != nil {
				t.Fatal(err)
			}
		}
		ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
		ctx.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/domains/request", nil)
		if allowed := h.domainQuotaAllowsNew(ctx, &u, "extra.test"); allowed != u.IsSiteRoot() {
			t.Fatalf("domain cap user %d allowed=%v", u.ID, allowed)
		}
		if (&requestActor{User: &u}).quotaExemptSession() != u.IsSiteRoot() || (&requestActor{User: &u, APIKey: &models.APIKey{OwnerID: &u.ID}}).quotaExemptSession() {
			t.Fatal("incorrect session quota exemption")
		}
	}
}
