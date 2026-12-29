package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func billingHTTPTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := database.AutoMigrate(
		&models.User{}, &models.SessionToken{}, &models.LoginSettings{}, &models.AuditLog{},
		&models.Plan{}, &models.PlanBenefitVersion{}, &models.PlanConfigHistory{}, &models.Order{}, &models.CreditLedger{}, &models.SystemBillingSettings{},
		&models.UserPlanGrant{}, &models.WalletOperation{}, &models.WalletDeliverySettlement{}, &models.APICallHold{}, &models.UserQuotaOverride{},
		&models.RootAssignment{}, &models.MembershipGrant{}, &models.MembershipSchedule{}, &models.MembershipRevocation{},
	); err != nil {
		t.Fatal(err)
	}
	return database
}

func billingSeedAccount(t *testing.T, database *gorm.DB, email, role string) models.User {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:        email,
		PasswordHash: hash,
		Role:         role, IsRoot: role == models.UserRoleAdmin,
		Enabled:       true,
		EmailVerified: true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func billingLogin(t *testing.T, router http.Handler, email string) map[string]string {
	t.Helper()
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    email,
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login %s = %d: %s", email, login.Code, login.Body.String())
	}
	return sessionHeaders(login)
}

func billingSeedPlan(t *testing.T, database *gorm.DB, code string, monthly int64, active bool) models.Plan {
	t.Helper()
	plan := models.Plan{
		Code:              code,
		Name:              strings.ToUpper(code[:1]) + code[1:],
		SortOrder:         1,
		IsActive:          active,
		Listed:            true,
		PriceMonthlyCents: monthly,
		QuotaJSON:         `{"mailboxes_total":100}`,
	}
	if err := database.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	// IsActive 带 default:true 标签，GORM Create 会跳过显式 false，这里补一次更新。
	if !active {
		if err := database.Model(&plan).Update("is_active", false).Error; err != nil {
			t.Fatal(err)
		}
		plan.IsActive = false
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(database, &plan, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	return plan
}

func billingSeedEpaySettings(t *testing.T, database *gorm.DB) models.SystemBillingSettings {
	t.Helper()
	settings := models.SystemBillingSettings{
		ID:             1,
		EpayGatewayURL: "http://pay.example.com",
		EpayPID:        "1000",
		EpayKey:        "enc:test-epay-key",
		EpayChannel:    models.EpayChannelAlipay,
	}
	if err := database.Create(&settings).Error; err != nil {
		t.Fatal(err)
	}
	return settings
}

func decodeEnvelope(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("envelope is not json: %v: %s", err, body)
	}
	data, _ := payload["data"].(map[string]any)
	if data == nil {
		t.Fatalf("envelope missing data object: %s", body)
	}
	return data
}

func TestPublicPlansEndpoint(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedPlan(t, database, "free", 0, true)
	plus := billingSeedPlan(t, database, "plus", 990, true)
	billingSeedPlan(t, database, "legacy", 500, false)
	internal := billingSeedPlan(t, database, "qa", 100, true)
	if err := database.Model(&internal).Update("listed", false).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, database)

	response := perform(router, http.MethodGet, "/api/plans", nil, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("plans = %d: %s", response.Code, response.Body.String())
	}
	data := decodeEnvelope(t, response.Body.Bytes())
	plans, _ := data["plans"].([]any)
	if len(plans) != 2 {
		t.Fatalf("plans = %d, want 2 (inactive and unlisted hidden)", len(plans))
	}
	first, _ := plans[0].(map[string]any)
	if first["code"] != "free" {
		t.Fatalf("first plan code = %v, want free (sort order)", first["code"])
	}
	if first["price_monthly_cents"].(float64) != 0 || first["quota_json"] == "" {
		t.Fatalf("plan payload = %v", first)
	}
	if plus.ID == 0 {
		t.Fatal("seed plan should have id")
	}
	for _, item := range plans {
		row, _ := item.(map[string]any)
		if row["code"] == "qa" {
			t.Fatal("unlisted plan leaked into public catalog")
		}
	}
}

func TestEpayCheckoutCallbackFulfillmentFlow(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedAccount(t, database, "install-admin@example.com", models.UserRoleAdmin)
	billingSeedAccount(t, database, "buyer@example.com", models.UserRoleUser)
	plan := billingSeedPlan(t, database, "plus", 990, true)
	billingSeedEpaySettings(t, database)
	router := testRouter(t, database)
	userHeaders := billingLogin(t, router, "buyer@example.com")

	// checkout：金额只由服务端算，请求体传 amount 也不影响结果。
	checkout := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id":        plan.ID,
		"duration":       "monthly",
		"provider":       "epay",
		"amount_cents":   1,
		"expected_cents": 990,
	}, userHeaders)
	if checkout.Code != http.StatusCreated {
		t.Fatalf("checkout = %d: %s", checkout.Code, checkout.Body.String())
	}
	data := decodeEnvelope(t, checkout.Body.Bytes())
	payURL, _ := data["pay_url"].(string)
	if !strings.Contains(payURL, "pay.example.com/submit.php") || !strings.Contains(payURL, "money=9.90") {
		t.Fatalf("pay_url = %q", payURL)
	}
	orderData, _ := data["order"].(map[string]any)
	orderNo, _ := orderData["order_no"].(string)
	if !strings.HasPrefix(orderNo, "JM") {
		t.Fatalf("order_no = %q", orderNo)
	}
	var order models.Order
	if err := database.First(&order, "order_no = ?", orderNo).Error; err != nil {
		t.Fatal(err)
	}
	if order.AmountCents != 990 || order.Status != models.OrderStatusPending {
		t.Fatalf("order = %+v, want pending/990", order)
	}

	// 匿名回调：合法签名开通。
	buildCallback := func(orderNo, money string) *httptest.ResponseRecorder {
		params := map[string]string{
			"pid":          "1000",
			"type":         "alipay",
			"out_trade_no": orderNo,
			"trade_no":     "EXT-" + orderNo,
			"trade_status": "TRADE_SUCCESS",
			"money":        money,
		}
		params["sign"] = billing.SignParams(params, "test-epay-key")
		params["sign_type"] = "MD5"
		query := ""
		for key, value := range params {
			query += "&" + key + "=" + value
		}
		return perform(router, http.MethodGet, "/api/callbacks/payments/epay?"+strings.TrimPrefix(query, "&"), nil, nil)
	}

	callback := buildCallback(orderNo, "9.90")
	if callback.Code != http.StatusOK || strings.TrimSpace(callback.Body.String()) != "success" {
		t.Fatalf("callback = %d %q", callback.Code, callback.Body.String())
	}
	var buyer models.User
	if err := database.First(&buyer, "email = ?", "buyer@example.com").Error; err != nil {
		t.Fatal(err)
	}
	effectivePlan, effectiveExp, err := quota.MembershipAt(database, &buyer, time.Now())
	if err != nil || effectivePlan == nil || effectivePlan.ID != plan.ID {
		t.Fatalf("buyer effective plan = %+v, want %d (err=%v)", effectivePlan, plan.ID, err)
	}
	if effectiveExp == nil || time.Until(*effectiveExp) < 29*24*time.Hour {
		t.Fatalf("buyer effective expires = %v", effectiveExp)
	}
	if buyer.PlanID != nil || buyer.PlanExpiresAt != nil {
		t.Fatalf("legacy users.plan_id must remain nil, got %v / %v", buyer.PlanID, buyer.PlanExpiresAt)
	}
	var paid models.Order
	if err := database.First(&paid, "order_no = ?", orderNo).Error; err != nil {
		t.Fatal(err)
	}
	if paid.Status != models.OrderStatusPaid || paid.ProviderTradeNo != "EXT-"+orderNo {
		t.Fatalf("order after callback = %+v", paid)
	}

	// 回调重放：幂等，只入账一次。
	replay := buildCallback(orderNo, "9.90")
	if replay.Code != http.StatusOK || strings.TrimSpace(replay.Body.String()) != "success" {
		t.Fatalf("replay callback = %d %q", replay.Code, replay.Body.String())
	}

	// 第二笔订单：签名合法但金额与订单不符 → 拒绝。
	checkout2 := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id":        plan.ID,
		"duration":       "monthly",
		"provider":       "epay",
		"expected_cents": 990,
	}, userHeaders)
	if checkout2.Code != http.StatusCreated {
		t.Fatalf("second checkout = %d: %s", checkout2.Code, checkout2.Body.String())
	}
	orderNo2 := decodeEnvelope(t, checkout2.Body.Bytes())["order"].(map[string]any)["order_no"].(string)

	badAmount := buildCallback(orderNo2, "0.01")
	if badAmount.Code != http.StatusBadRequest {
		t.Fatalf("amount-mismatch callback = %d %q, want 400", badAmount.Code, badAmount.Body.String())
	}
	// 伪造签名 → 400。
	forgedParams := map[string]string{
		"pid": "1000", "type": "alipay", "out_trade_no": orderNo2,
		"trade_no": "FORGED", "trade_status": "TRADE_SUCCESS", "money": "9.90",
		"sign": strings.Repeat("f", 32), "sign_type": "MD5",
	}
	query := ""
	for key, value := range forgedParams {
		query += "&" + key + "=" + value
	}
	forged := perform(router, http.MethodGet, "/api/callbacks/payments/epay?"+strings.TrimPrefix(query, "&"), nil, nil)
	if forged.Code != http.StatusBadRequest {
		t.Fatalf("forged callback = %d, want 400", forged.Code)
	}
	var stillPending models.Order
	if err := database.First(&stillPending, "order_no = ?", orderNo2).Error; err != nil {
		t.Fatal(err)
	}
	if stillPending.Status != models.OrderStatusPending {
		t.Fatalf("order %s should stay pending after rejected callbacks, got %s", orderNo2, stillPending.Status)
	}

	var ledgerCount int64
	if err := database.Model(&models.CreditLedger{}).Where("user_id = ?", buyer.ID).Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 1 {
		t.Fatalf("ledger rows = %d, want 1 after replay + rejections", ledgerCount)
	}

	// 订单列表：本人可见。
	orders := perform(router, http.MethodGet, "/api/billing/orders", nil, userHeaders)
	if orders.Code != http.StatusOK {
		t.Fatalf("orders = %d: %s", orders.Code, orders.Body.String())
	}
	ordersData := decodeEnvelope(t, orders.Body.Bytes())
	if total, _ := ordersData["total"].(float64); total != 2 {
		t.Fatalf("orders total = %v, want 2", ordersData["total"])
	}
}

func TestCheckoutPlanRequestBindsPaymentChannel(t *testing.T) {
	for _, first := range []string{models.PaymentProviderManual, models.PaymentProviderWallet} {
		t.Run(first, func(t *testing.T) {
			database := billingHTTPTestDB(t)
			billingSeedAccount(t, database, "checkout-admin@example.test", models.UserRoleAdmin)
			user := billingSeedAccount(t, database, "checkout-user@example.test", models.UserRoleUser)
			plan := billingSeedPlan(t, database, "plus", 990, true)
			if err := database.Create(&models.CreditLedger{UserID: user.ID, Reason: models.CreditReasonManualAdjust, RefID: "initial", DeltaCents: 2000}).Error; err != nil {
				t.Fatal(err)
			}
			router := testRouter(t, database)
			headers := billingLogin(t, router, user.Email)
			checkout := func(provider string) *httptest.ResponseRecorder {
				return perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
					"request_id": "same-payment", "provider": provider, "plan_id": plan.ID, "duration": "monthly", "expected_cents": 990,
				}, headers)
			}
			paid := checkout(first)
			if paid.Code != http.StatusCreated {
				t.Fatalf("first checkout = %d: %s", paid.Code, paid.Body.String())
			}
			order := decodeEnvelope(t, paid.Body.Bytes())["order"].(map[string]any)
			other, wantBalance := models.PaymentProviderManual, int64(1010)
			if first == models.PaymentProviderManual {
				other, wantBalance = models.PaymentProviderWallet, 2000
				claim := perform(router, http.MethodPost, "/api/billing/manual-claim", map[string]any{"order_no": order["order_no"], "note": "paid"}, headers)
				if claim.Code != http.StatusOK {
					t.Fatalf("claim = %d", claim.Code)
				}
				if _, status, err := billing.ApproveManualOrder(database, uint(order["id"].(float64)), ""); err != nil || status != billing.FulfillNew {
					t.Fatalf("approval = %v, err %v", status, err)
				}
			}
			_, initialExp, err := quota.MembershipAt(database, &user, time.Now())
			if err != nil || initialExp == nil {
				t.Fatalf("initial plan not active: %v", err)
			}
			expires := *initialExp
			if got := checkout(other); got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), billing.ErrReplayConflict.Error()) {
				t.Errorf("changed channel = %d, want replay conflict", got.Code)
			}
			if err := database.Model(&plan).Update("price_monthly_cents", 1200).Error; err != nil {
				t.Fatal(err)
			}
			if got := checkout(first); got.Code != http.StatusCreated {
				t.Errorf("paid replay after repricing = %d", got.Code)
			} else {
				data := decodeEnvelope(t, got.Body.Bytes())
				replay := data["order"].(map[string]any)
				if replay["order_no"] != order["order_no"] || replay["status"] != models.OrderStatusPaid || replay["amount_cents"] != float64(990) || data["instructions"] != nil || data["pay_url"] != nil {
					t.Error("paid replay changed the receipt or requested another payment")
				}
			}
			var count int64
			if err := database.Model(&models.Order{}).Where("user_id = ?", user.ID).Count(&count).Error; err != nil || count != 1 {
				t.Errorf("orders = %d, want 1, err %v", count, err)
			}
			if _, afterExp, err := quota.MembershipAt(database, &user, time.Now()); err != nil || afterExp == nil || !afterExp.Equal(expires) {
				t.Errorf("membership changed on replay: %v (err=%v)", afterExp, err)
			}
			if b, err := billing.WalletBalance(database, user.ID); err != nil || b.Cents != wantBalance {
				t.Errorf("wallet = %d, want %d, err %v", b.Cents, wantBalance, err)
			}
		})
	}
}

func TestCheckoutPlanQuoteBeforeReplacement(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedAccount(t, database, "quote-admin@example.test", models.UserRoleAdmin)
	user := billingSeedAccount(t, database, "quote-user@example.test", models.UserRoleUser)
	plan := billingSeedPlan(t, database, "plus", 990, true)
	billingSeedEpaySettings(t, database)
	router := testRouter(t, database)
	headers := billingLogin(t, router, user.Email)
	const path = "/api/billing/checkout"
	body := map[string]any{"plan_id": plan.ID, "duration": "monthly", "request_id": "original", "expected_cents": 990}
	first := perform(router, http.MethodPost, path, body, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first checkout = %d", first.Code)
	}
	original := decodeEnvelope(t, first.Body.Bytes())["order"].(map[string]any)
	if err := database.Model(&plan).Update("price_monthly_cents", 1200).Error; err != nil {
		t.Fatal(err)
	}
	if got := perform(router, http.MethodPost, path, body, headers); got.Code != http.StatusCreated {
		t.Errorf("pending replay after repricing = %d", got.Code)
	} else {
		data := decodeEnvelope(t, got.Body.Bytes())
		if data["order"].(map[string]any)["order_no"] != original["order_no"] || !strings.Contains(data["pay_url"].(string), "money=9.90") {
			t.Error("replay must use original order number and payment amount")
		}
	}
	body["expected_cents"] = 1200
	if got := perform(router, http.MethodPost, path, body, headers); got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), billing.ErrReplayConflict.Error()) {
		t.Errorf("changed confirmation = %d, want replay conflict", got.Code)
	}
	body["request_id"], body["expected_cents"] = "replacement", 990
	if got := perform(router, http.MethodPost, path, body, headers); got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), billing.ErrPriceChanged.Error()) {
		t.Errorf("stale quote = %d, want price conflict", got.Code)
	}
	var orders []models.Order
	if err := database.Where("user_id = ?", user.ID).Find(&orders).Error; err != nil || len(orders) != 1 || orders[0].OrderNo != original["order_no"] || orders[0].Status != models.OrderStatusPending {
		t.Fatalf("invalid quote changed pending orders: count %d, err %v", len(orders), err)
	}
	body["expected_cents"] = 1200
	got := perform(router, http.MethodPost, path, body, headers)
	if got.Code != http.StatusCreated || decodeEnvelope(t, got.Body.Bytes())["order"].(map[string]any)["amount_cents"] != float64(1200) {
		t.Fatalf("reconfirmed price = %d, rejected quote must not consume request id", got.Code)
	}
}

func TestCheckoutPlanRequiresConfirmedAmount(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedAccount(t, database, "confirmation-admin@example.test", models.UserRoleAdmin)
	user := billingSeedAccount(t, database, "confirmation-user@example.test", models.UserRoleUser)
	plan := billingSeedPlan(t, database, "plus", 990, true)
	router := testRouter(t, database)
	headers := billingLogin(t, router, user.Email)
	for _, confirmation := range []map[string]any{{}, {"expected_cents": nil}, {"expected_cents": 0}, {"expected_cents": -1}, {"expected_cents": 991}} {
		confirmation["plan_id"], confirmation["duration"] = plan.ID, "monthly"
		got := perform(router, http.MethodPost, "/api/billing/checkout", confirmation, headers)
		if got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), billing.ErrPriceChanged.Error()) {
			t.Errorf("confirmation %v: status %d, want price conflict", confirmation, got.Code)
		}
	}
	var count int64
	if err := database.Model(&models.Order{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("orders = %d, want 0, err %v", count, err)
	}
}

func TestCheckoutRequiresLoginAndValidInput(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedAccount(t, database, "checkout-admin@example.com", models.UserRoleAdmin)
	plan := billingSeedPlan(t, database, "plus", 990, true)
	router := testRouter(t, database)

	anonymous := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plan.ID, "duration": "monthly",
	}, nil)
	if anonymous.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous checkout = %d, want 401", anonymous.Code)
	}

	userHeaders := billingLogin(t, router, billingSeedAccount(t, database, "u2@example.com", models.UserRoleUser).Email)
	free := billingSeedPlan(t, database, "free", 0, true)
	badDuration := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plan.ID, "duration": "weekly",
	}, userHeaders)
	if badDuration.Code != http.StatusBadRequest {
		t.Fatalf("bad duration = %d, want 400", badDuration.Code)
	}
	freePlan := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": free.ID, "duration": "monthly",
	}, userHeaders)
	if freePlan.Code != http.StatusBadRequest {
		t.Fatalf("free plan checkout = %d %s, want 400", freePlan.Code, freePlan.Body.String())
	}
	unconfigured := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plan.ID, "duration": "monthly", "provider": "epay",
	}, userHeaders)
	if unconfigured.Code != http.StatusBadRequest {
		t.Fatalf("unconfigured epay checkout = %d, want 400", unconfigured.Code)
	}
}

func TestManualClaimAndAdminApproveFlow(t *testing.T) {
	database := billingHTTPTestDB(t)
	user := billingSeedAccount(t, database, "manual-buyer@example.com", models.UserRoleUser)
	admin := billingSeedAccount(t, database, "billing-admin@example.com", models.UserRoleAdmin)
	plan := billingSeedPlan(t, database, "pro", 2990, true)
	router := testRouter(t, database)
	userHeaders := billingLogin(t, router, user.Email)
	adminHeaders := billingLogin(t, router, admin.Email)

	// 未配置 epay → 默认人工通道，返回指引。
	checkout := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plan.ID, "duration": "quarterly", "expected_cents": 8073,
	}, userHeaders)
	if checkout.Code != http.StatusCreated {
		t.Fatalf("manual checkout = %d: %s", checkout.Code, checkout.Body.String())
	}
	data := decodeEnvelope(t, checkout.Body.Bytes())
	if data["provider"] != models.PaymentProviderManual {
		t.Fatalf("provider = %v, want manual", data["provider"])
	}
	if instructions, _ := data["instructions"].(string); instructions == "" {
		t.Fatal("manual checkout should include claim instructions")
	}
	if _, hasPayURL := data["pay_url"]; hasPayURL {
		t.Fatal("manual checkout must not return pay_url")
	}
	orderNo := data["order"].(map[string]any)["order_no"].(string)
	var order models.Order
	if err := database.First(&order, "order_no = ?", orderNo).Error; err != nil {
		t.Fatal(err)
	}
	if order.AmountCents != 8073 { // 2990 ×0.9 = 2691/月 ×3 = 8073
		t.Fatalf("quarterly amount = %d, want 8073", order.AmountCents)
	}

	// 他人订单不可申请核销。
	other := billingSeedAccount(t, database, "intruder@example.com", models.UserRoleUser)
	otherHeaders := billingLogin(t, router, other.Email)
	hijack := perform(router, http.MethodPost, "/api/billing/manual-claim", map[string]any{
		"order_no": orderNo, "note": "试图核销他人订单",
	}, otherHeaders)
	if hijack.Code != http.StatusNotFound {
		t.Fatalf("foreign claim = %d, want 404", hijack.Code)
	}

	claim := perform(router, http.MethodPost, "/api/billing/manual-claim", map[string]any{
		"order_no": orderNo, "note": "已转账，凭证尾号 1234",
	}, userHeaders)
	if claim.Code != http.StatusOK {
		t.Fatalf("manual claim = %d: %s", claim.Code, claim.Body.String())
	}
	var claimed models.Order
	if err := database.First(&claimed, "order_no = ?", orderNo).Error; err != nil {
		t.Fatal(err)
	}
	if claimed.Status != models.OrderStatusManualReview || !strings.Contains(claimed.MetaJSON, "凭证尾号") {
		t.Fatalf("claimed order = %+v", claimed)
	}
	again := perform(router, http.MethodPost, "/api/billing/manual-claim", map[string]any{
		"order_no": orderNo, "note": "重复提交",
	}, userHeaders)
	if again.Code != http.StatusConflict {
		t.Fatalf("duplicate claim = %d, want 409", again.Code)
	}

	// 用户会话不能审批。
	forbidden := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/orders/%d/manual-approve", claimed.ID), nil, userHeaders)
	if forbidden.Code != http.StatusNotFound {
		t.Fatalf("non-admin approve = %d, want 404", forbidden.Code)
	}

	approve := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/orders/%d/manual-approve", claimed.ID), nil, adminHeaders)
	if approve.Code != http.StatusOK {
		t.Fatalf("approve = %d: %s", approve.Code, approve.Body.String())
	}
	var buyer models.User
	if err := database.First(&buyer, "email = ?", user.Email).Error; err != nil {
		t.Fatal(err)
	}
	effectivePlan, _, err := quota.MembershipAt(database, &buyer, time.Now())
	if err != nil || effectivePlan == nil || effectivePlan.ID != plan.ID {
		t.Fatalf("buyer effective plan = %+v, want %d (err=%v)", effectivePlan, plan.ID, err)
	}
	var ledgerCount int64
	if err := database.Model(&models.CreditLedger{}).Where("user_id = ?", buyer.ID).Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 1 {
		t.Fatalf("ledger rows = %d, want 1", ledgerCount)
	}

	// 重复审批幂等。
	approveAgain := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/orders/%d/manual-approve", claimed.ID), nil, adminHeaders)
	if approveAgain.Code != http.StatusOK {
		t.Fatalf("re-approve = %d: %s", approveAgain.Code, approveAgain.Body.String())
	}
	if err := database.Model(&models.CreditLedger{}).Where("user_id = ?", buyer.ID).Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 1 {
		t.Fatalf("ledger rows after re-approve = %d, want 1", ledgerCount)
	}
}

func TestAdminPlansAndBillingSettingsEndpoints(t *testing.T) {
	database := billingHTTPTestDB(t)
	admin := billingSeedAccount(t, database, "plans-admin@example.com", models.UserRoleAdmin)
	user := billingSeedAccount(t, database, "plans-user@example.com", models.UserRoleUser)
	router := testRouter(t, database)
	adminHeaders := billingLogin(t, router, admin.Email)
	userHeaders := billingLogin(t, router, user.Email)

	denied := perform(router, http.MethodGet, "/api/admin/plans", nil, userHeaders)
	if denied.Code != http.StatusNotFound {
		t.Fatalf("user admin plans = %d, want 404", denied.Code)
	}

	created := perform(router, http.MethodPost, "/api/admin/plans", map[string]any{
		"code": "max", "name": "Max", "tagline": "高并发", "featured": true,
		"price_monthly_cents": 9990,
		"quota_json":          `{"mailboxes_total":10000}`, "duration_days": 30,
	}, adminHeaders)
	if created.Code != http.StatusOK {
		t.Fatalf("create plan = %d: %s", created.Code, created.Body.String())
	}
	createdData := decodeEnvelope(t, created.Body.Bytes())
	if createdData["tagline"] != "高并发" {
		t.Fatalf("created tagline = %v", createdData["tagline"])
	}
	if featured, _ := createdData["featured"].(bool); !featured {
		t.Fatalf("created featured = %v, want true", createdData["featured"])
	}
	unlistedCreate := perform(router, http.MethodPost, "/api/admin/plans", map[string]any{
		"code": "qa", "name": "QA", "listed": false, "is_active": true,
		"price_monthly_cents": 100,
		"quota_json":          `{"mailboxes_total":1}`,
	}, adminHeaders)
	if unlistedCreate.Code != http.StatusOK {
		t.Fatalf("create unlisted plan = %d: %s", unlistedCreate.Code, unlistedCreate.Body.String())
	}
	var qa models.Plan
	if err := database.First(&qa, "code = ?", "qa").Error; err != nil {
		t.Fatal(err)
	}
	if qa.Listed {
		t.Fatal("created listed=false should persist (GORM default:true 不得吞掉显式 false)")
	}
	publicAfterCreate := perform(router, http.MethodGet, "/api/plans", nil, nil)
	if publicAfterCreate.Code != http.StatusOK {
		t.Fatalf("public plans after unlisted create = %d: %s", publicAfterCreate.Code, publicAfterCreate.Body.String())
	}
	publicData := decodeEnvelope(t, publicAfterCreate.Body.Bytes())
	for _, item := range publicData["plans"].([]any) {
		row, _ := item.(map[string]any)
		if row["code"] == "qa" {
			t.Fatal("unlisted create leaked into public catalog")
		}
	}
	duplicate := perform(router, http.MethodPost, "/api/admin/plans", map[string]any{
		"code": "max", "name": "Copy",
	}, adminHeaders)
	if duplicate.Code != http.StatusBadRequest {
		t.Fatalf("duplicate code = %d, want 400", duplicate.Code)
	}
	badQuota := perform(router, http.MethodPost, "/api/admin/plans", map[string]any{
		"code": "broken", "quota_json": `{"mailboxes_total":"many"}`,
	}, adminHeaders)
	if badQuota.Code != http.StatusBadRequest {
		t.Fatalf("bad quota_json = %d, want 400", badQuota.Code)
	}
	var plan models.Plan
	if err := database.First(&plan, "code = ?", "max").Error; err != nil {
		t.Fatal(err)
	}
	patched := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plan.ID), map[string]any{
		"expected_version": 1,
		"is_active":        false,
		"listed":           false,
		"tagline":          "内部测试",
		"featured":         false,
	}, adminHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch plan = %d: %s", patched.Code, patched.Body.String())
	}
	var reloaded models.Plan
	if err := database.First(&reloaded, plan.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.IsActive {
		t.Fatal("plan should be deactivated")
	}
	if reloaded.Listed {
		t.Fatal("plan should be unlisted")
	}
	if reloaded.Tagline != "内部测试" {
		t.Fatalf("tagline = %q, want 内部测试", reloaded.Tagline)
	}
	if reloaded.Featured {
		t.Fatal("featured should be cleared")
	}

	// payment-settings：密钥只回 set 布尔，响应不含明文。
	patchSettings := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version":  1,
		"epay_gateway_url":  "http://gateway.example.com",
		"epay_pid":          "88",
		"epay_key":          "super-secret-epay-key",
		"manual_claim_note": "转账后提交凭证",
	}, adminHeaders)
	if patchSettings.Code != http.StatusOK {
		t.Fatalf("patch payment settings = %d: %s", patchSettings.Code, patchSettings.Body.String())
	}
	if strings.Contains(patchSettings.Body.String(), "super-secret-epay-key") {
		t.Fatal("payment settings response leaked epay key")
	}

	// 部分字段 PATCH：未携带的价格/配额字段必须保持原值，不得清零。
	priceOnly := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plan.ID), map[string]any{
		"expected_version":    2,
		"price_monthly_cents": 12345,
	}, adminHeaders)
	if priceOnly.Code != http.StatusOK {
		t.Fatalf("price-only patch = %d: %s", priceOnly.Code, priceOnly.Body.String())
	}
	var afterPrice models.Plan
	if err := database.First(&afterPrice, plan.ID).Error; err != nil {
		t.Fatal(err)
	}
	if afterPrice.PriceMonthlyCents != 12345 {
		t.Fatalf("monthly price = %d, want 12345", afterPrice.PriceMonthlyCents)
	}
	if afterPrice.QuotaJSON != `{"mailboxes_total":10000}` {
		t.Fatalf("quota_json mutated by price-only patch: %s", afterPrice.QuotaJSON)
	}
	if afterPrice.IsActive {
		t.Fatal("is_active mutated by price-only patch, want previous value false")
	}
	negativePrice := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plan.ID), map[string]any{
		"expected_version":   3,
		"price_yearly_cents": -1,
	}, adminHeaders)
	if negativePrice.Code != http.StatusBadRequest {
		t.Fatalf("negative price patch = %d, want 400", negativePrice.Code)
	}
	settingsPayload := decodeEnvelope(t, patchSettings.Body.Bytes())
	if set, _ := settingsPayload["epay_key_set"].(bool); !set {
		t.Fatalf("epay_key_set = %v, want true", settingsPayload["epay_key_set"])
	}
	getSettings := perform(router, http.MethodGet, "/api/admin/payment-settings", nil, adminHeaders)
	if strings.Contains(getSettings.Body.String(), "super-secret-epay-key") {
		t.Fatal("payment settings GET leaked epay key")
	}
	var stored models.SystemBillingSettings
	if err := database.First(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if stored.EpayKey == "" || stored.EpayKey == "super-secret-epay-key" {
		t.Fatalf("epay key must be sealed at rest, got %q", stored.EpayKey)
	}
	badURL := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 2,
		"epay_gateway_url": "ftp://not-http",
	}, adminHeaders)
	if badURL.Code != http.StatusBadRequest {
		t.Fatalf("bad gateway url = %d, want 400", badURL.Code)
	}
}

func TestManualClaimNoteVisibleToAdmin(t *testing.T) {
	database := billingHTTPTestDB(t)
	user := billingSeedAccount(t, database, "claim-user@example.com", models.UserRoleUser)
	admin := billingSeedAccount(t, database, "claim-admin@example.com", models.UserRoleAdmin)
	plan := billingSeedPlan(t, database, "plus", 990, true)
	router := testRouter(t, database)
	userHeaders := billingLogin(t, router, user.Email)
	adminHeaders := billingLogin(t, router, admin.Email)

	checkout := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plan.ID, "duration": "monthly", "expected_cents": 990,
	}, userHeaders)
	if checkout.Code != http.StatusCreated {
		t.Fatalf("checkout = %d: %s", checkout.Code, checkout.Body.String())
	}
	orderNo := decodeEnvelope(t, checkout.Body.Bytes())["order"].(map[string]any)["order_no"].(string)

	claim := perform(router, http.MethodPost, "/api/billing/manual-claim", map[string]any{
		"order_no": orderNo, "note": "已转账，凭证尾号 8899",
	}, userHeaders)
	if claim.Code != http.StatusOK {
		t.Fatalf("claim = %d: %s", claim.Code, claim.Body.String())
	}

	// admin 订单列表必须透出 claim_note，人工核销才能核对凭证。
	orders := perform(router, http.MethodGet, "/api/admin/orders?status=manual_review", nil, adminHeaders)
	if orders.Code != http.StatusOK {
		t.Fatalf("admin orders = %d: %s", orders.Code, orders.Body.String())
	}
	body := orders.Body.String()
	if !strings.Contains(body, "claim_note") || !strings.Contains(body, "凭证尾号 8899") {
		t.Fatalf("admin orders missing claim_note: %s", body)
	}

	// 无 meta 的订单 claim_note 为空串而非缺键即可（omitempty 语义由 JSON 层处理）。
	checkout2 := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plan.ID, "duration": "monthly", "expected_cents": 990,
	}, userHeaders)
	if checkout2.Code != http.StatusCreated {
		t.Fatalf("second checkout = %d: %s", checkout2.Code, checkout2.Body.String())
	}
	allOrders := perform(router, http.MethodGet, "/api/admin/orders", nil, adminHeaders)
	if allOrders.Code != http.StatusOK {
		t.Fatalf("all orders = %d: %s", allOrders.Code, allOrders.Body.String())
	}
	if !strings.Contains(allOrders.Body.String(), `"claim_note":""`) {
		t.Fatalf("orders without claim should expose empty claim_note: %s", allOrders.Body.String())
	}
}

func TestCheckoutCancelsUserSupersededPendingOrders(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedAccount(t, database, "supersede-admin@example.com", models.UserRoleAdmin)
	user := billingSeedAccount(t, database, "supersede-user@example.com", models.UserRoleUser)
	plus := billingSeedPlan(t, database, "plus", 990, true)
	pro := billingSeedPlan(t, database, "pro", 2990, true)
	router := testRouter(t, database)
	userHeaders := billingLogin(t, router, user.Email)

	// 第一笔 pending 单。
	first := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plus.ID, "duration": "monthly", "provider": "manual", "expected_cents": 990,
	}, userHeaders)
	if first.Code != http.StatusCreated {
		t.Fatalf("first checkout = %d: %s", first.Code, first.Body.String())
	}
	firstNo := decodeEnvelope(t, first.Body.Bytes())["order"].(map[string]any)["order_no"].(string)

	// 第二笔不同档位：建单时同通道旧 pending 单应被批量置 cancelled。
	second := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": pro.ID, "duration": "monthly", "provider": "manual", "expected_cents": 2990,
	}, userHeaders)
	if second.Code != http.StatusCreated {
		t.Fatalf("second checkout = %d: %s", second.Code, second.Body.String())
	}
	secondNo := decodeEnvelope(t, second.Body.Bytes())["order"].(map[string]any)["order_no"].(string)

	var superseded models.Order
	if err := database.First(&superseded, "order_no = ?", firstNo).Error; err != nil {
		t.Fatal(err)
	}
	if superseded.Status != models.OrderStatusCancelled {
		t.Fatalf("first order = %s, want cancelled", superseded.Status)
	}
	var fresh models.Order
	if err := database.First(&fresh, "order_no = ?", secondNo).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.Status != models.OrderStatusPending {
		t.Fatalf("new order = %s, want pending", fresh.Status)
	}

	// 已支付/已过期单不受影响：再下一单只撤 pending。
	paid := seedBillingOrder(t, database, user.ID, pro.ID, models.OrderStatusPaid)
	third := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": pro.ID, "duration": "yearly", "provider": "manual", "expected_cents": 25116,
	}, userHeaders)
	if third.Code != http.StatusCreated {
		t.Fatalf("third checkout = %d: %s", third.Code, third.Body.String())
	}
	var keptPaid models.Order
	if err := database.First(&keptPaid, "id = ?", paid.ID).Error; err != nil {
		t.Fatal(err)
	}
	if keptPaid.Status != models.OrderStatusPaid {
		t.Fatalf("paid order = %s, want untouched", keptPaid.Status)
	}
}

func seedBillingOrder(t *testing.T, database *gorm.DB, userID, planID uint, status string) models.Order {
	t.Helper()
	var benefitID *uint
	if planID > 0 {
		var p models.Plan
		if err := database.First(&p, planID).Error; err == nil {
			benefitID = p.CurrentBenefitID
		}
	}
	order := models.Order{
		OrderNo:               fmt.Sprintf("JMSEED%d%d", planID, time.Now().UnixNano()),
		Kind:                  "plan",
		UserID:                userID,
		PlanID:                planID,
		BenefitID:             benefitID,
		ConfirmedDurationDays: 30,
		DurationPolicy:        models.DurationPolicyCalendarDays,
		Duration:              models.OrderDurationMonthly,
		AmountCents:           990,
		Status:                status,
		Provider:              models.PaymentProviderManual,
		ExpireAt:              time.Now().Add(30 * time.Minute),
	}
	if err := database.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	return order
}

// TestAdminPlanQuotaJSONValidation 断言 F10：quota_json 键名必须落在 quota
// 白名单、值必须非负；非法键与负值一律 400。走 normalizePlanQuotaJSON 单测
// 避免 admin 路由 per-API 限流 burst 干扰批量用例。
func TestAdminPlanQuotaJSONValidation(t *testing.T) {
	cases := []struct {
		name      string
		quotaJSON string
		wantErr   bool
	}{
		{name: "typo dimension", quotaJSON: `{"mailbox_total":100}`, wantErr: true},
		{name: "legacy total dimension", quotaJSON: `{"api_call_total":100}`, wantErr: true},
		{name: "negative value", quotaJSON: `{"webhooks":-1}`, wantErr: true},
		{name: "negative api_call_daily", quotaJSON: `{"api_call_daily":-5}`, wantErr: true},
		{name: "valid dimensions", quotaJSON: `{"webhooks":0,"api_call_daily":5000}`, wantErr: false},
		{name: "empty object", quotaJSON: `{}`, wantErr: false},
		{name: "blank falls back to empty", quotaJSON: "  ", wantErr: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := tc.quotaJSON
			got, err := normalizePlanQuotaJSON(&raw)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("quota_json %s accepted as %s, want error", tc.quotaJSON, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("quota_json %s rejected: %v", tc.quotaJSON, err)
			}
		})
	}
}

// TestAdminPlanQuotaJSONRejectedViaAPI 走 HTTP 层验证 400 与拒绝后原值保持。
func TestAdminPlanQuotaJSONRejectedViaAPI(t *testing.T) {
	database := billingHTTPTestDB(t)
	admin := billingSeedAccount(t, database, "quota-validate-admin@example.com", models.UserRoleAdmin)
	plan := billingSeedPlan(t, database, "qpatch", 1000, true)
	router := testRouter(t, database)
	adminHeaders := billingLogin(t, router, admin.Email)

	badKey := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plan.ID), map[string]any{
		"expected_version": 1,
		"quota_json":       `{"mailboxes":10}`,
	}, adminHeaders)
	if badKey.Code != http.StatusBadRequest {
		t.Fatalf("patch with unknown key = %d, want 400", badKey.Code)
	}
	negative := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plan.ID), map[string]any{
		"expected_version": 1,
		"quota_json":       `{"domains":-2}`,
	}, adminHeaders)
	if negative.Code != http.StatusBadRequest {
		t.Fatalf("patch with negative value = %d, want 400", negative.Code)
	}
	var reloaded models.Plan
	if err := database.First(&reloaded, plan.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.QuotaJSON != `{"mailboxes_total":100}` {
		t.Fatalf("quota_json mutated by rejected patch: %s", reloaded.QuotaJSON)
	}
}

func TestBillingBalanceEndpoint(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedAccount(t, database, "balance-admin@example.com", models.UserRoleAdmin)
	user := billingSeedAccount(t, database, "balance@example.com", models.UserRoleUser)
	entries := []models.CreditLedger{
		{UserID: user.ID, DeltaCents: 990, Reason: models.CreditReasonOrderPaid, RefID: "JM-A"},
		{UserID: user.ID, DeltaCents: 500, Reason: models.CreditReasonManualAdjust, RefID: "ADJ-1"},
	}
	for i := range entries {
		if err := database.Create(&entries[i]).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := testRouter(t, database)
	headers := billingLogin(t, router, user.Email)

	balance := perform(router, http.MethodGet, "/api/billing/balance", nil, headers)
	if balance.Code != http.StatusOK {
		t.Fatalf("balance = %d: %s", balance.Code, balance.Body.String())
	}
	data := decodeEnvelope(t, balance.Body.Bytes())
	if got, _ := data["balance_cents"].(float64); got != 500 {
		t.Fatalf("balance_cents = %v, want 500", data["balance_cents"])
	}
	page, _ := data["entries"].(map[string]any)
	if total, _ := page["total"].(float64); total != 1 {
		t.Fatalf("entries total = %v, want 1", page["total"])
	}
}

func TestUserBillingOrdersIncludePlanNameAfterUnlist(t *testing.T) {
	database := billingHTTPTestDB(t)
	billingSeedAccount(t, database, "orders-admin@example.com", models.UserRoleAdmin)
	user := billingSeedAccount(t, database, "orders-user@example.com", models.UserRoleUser)
	plan := billingSeedPlan(t, database, "plus", 990, true)
	plan.Name = "Plus 自定义名"
	if err := database.Save(&plan).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, database)
	userHeaders := billingLogin(t, router, user.Email)

	checkout := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"plan_id": plan.ID, "duration": "monthly", "expected_cents": 990,
	}, userHeaders)
	if checkout.Code != http.StatusCreated {
		t.Fatalf("checkout = %d: %s", checkout.Code, checkout.Body.String())
	}

	if err := database.Model(&plan).Updates(map[string]any{"listed": false, "is_active": false}).Error; err != nil {
		t.Fatal(err)
	}

	listed := perform(router, http.MethodGet, "/api/billing/orders", nil, userHeaders)
	if listed.Code != http.StatusOK {
		t.Fatalf("orders = %d: %s", listed.Code, listed.Body.String())
	}
	data := decodeEnvelope(t, listed.Body.Bytes())
	items, _ := data["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("orders items = %d, want 1", len(items))
	}
	row, _ := items[0].(map[string]any)
	if row["plan_name"] != "Plus 自定义名" {
		t.Fatalf("plan_name = %v, want Plus 自定义名 after unlist", row["plan_name"])
	}
}
