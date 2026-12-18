package httpapi

import (
	"encoding/json"
	"math"
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/remotepool"
)

func TestRemoteLeaseExpiryWirePrecision(t *testing.T) {
	// 模拟首次成交时的本地时区与 PostgreSQL 回读的微秒精度。
	expires := time.Date(2030, 2, 1, 8, 30, 0, 123456789, time.FixedZone("local", 8*3600))
	stored := expires.UTC().Truncate(time.Microsecond)
	h := &Handler{}
	row := models.RemoteConnection{AccessMode: models.RemoteAccessModePool}
	for _, value := range []*time.Time{&expires, &stored} {
		dto := h.toRemoteConnectionDTOWithLease(row, &models.RemotePoolAssignment{ExpiresAt: value})
		wire, err := json.Marshal(dto.ExpiresAt)
		if err != nil || string(wire) != `"2030-02-01T00:30:00.123456Z"` {
			t.Errorf("lease expiry = %s, err = %v", wire, err)
		}
	}
	if expires.Nanosecond() != 123456789 || h.toRemoteConnectionDTOWithLease(row, &models.RemotePoolAssignment{}).ExpiresAt != nil {
		t.Fatal("wire normalization must leave stored values and missing expiry unchanged")
	}
}

func TestPurchaseAdvancedCatalogReplayUsesOriginalLease(t *testing.T) {
	db := httpTestDB(t)
	admin := models.User{Email: "stock@example.test", Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "renter@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	for _, account := range []*models.User{&admin, &user} {
		if err := db.Create(account).Error; err != nil {
			t.Fatal(err)
		}
	}
	seedPurchaseOutlookInventory(t, db, admin.ID, user.ID)
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)
	setRentalPrice(t, db, 50)
	if err := db.Create(&models.CreditLedger{UserID: user.ID, Reason: models.CreditReasonCdkRedeem, RefID: "lease-credit", DeltaCents: 500}).Error; err != nil {
		t.Fatal(err)
	}
	h, engine := purchaseTestHandler(t, db)
	session := purchaseSessionHeaders(t, h, user)
	post := func(in advancedPurchaseRequest, headers map[string]string, want int, message string) advancedPurchaseItemDTO {
		t.Helper()
		res := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", in, headers)
		if res.Code != want || !strings.Contains(res.Body.String(), message) {
			t.Errorf("%s: want %d %q, got %d %s", in.RequestID, want, message, res.Code, res.Body.String())
		}
		if want != http.StatusOK || res.Code != http.StatusOK {
			if strings.Contains(res.Body.String(), `"address"`) {
				t.Error("rejected request returned inventory")
			}
			return advancedPurchaseItemDTO{}
		}
		var result testEnvelope[advancedPurchaseDTO]
		if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil || len(result.Data.Items) != 1 {
			t.Fatalf("invalid rental receipt: %v", err)
		}
		return result.Data.Items[0]
	}
	original := advancedPurchaseRequest{RequestID: "paid-rental", Family: models.RemoteFamilyOutlook, Count: 1, ExpectedCents: 50, ExpectedHours: 24, TermsVersion: inventoryTermsVersion}
	first := post(original, session, http.StatusOK, "")
	if first.ID == 0 || first.ExpiresAt == nil {
		t.Fatal("missing original assignment")
	}
	// 页面用连接 ID 和到期时间字符串选箱，首次成交、列表与重放必须逐字一致。
	expiry := first.ExpiresAt.UTC().Truncate(time.Microsecond).Format(time.RFC3339Nano)
	if got := first.ExpiresAt.Format(time.RFC3339Nano); got != expiry {
		t.Errorf("purchase expiry = %q, want %q", got, expiry)
	}
	ctx, recorder := remoteContext(http.MethodGet, "/api/remote-connections?family=outlook", nil, &user)
	h.listRemoteConnections(ctx)
	var list testEnvelope[[]struct {
		ID        uint   `json:"id"`
		ExpiresAt string `json:"expires_at"`
	}]
	if err := json.Unmarshal(recorder.Body.Bytes(), &list); err != nil || recorder.Code != http.StatusOK {
		t.Fatalf("list rented connections: status=%d err=%v", recorder.Code, err)
	}
	var listedExpiry string
	for _, row := range list.Data {
		if row.ID == first.ID {
			listedExpiry = row.ExpiresAt
		}
	}
	if listedExpiry != expiry {
		t.Errorf("list expiry = %q, want %q", listedExpiry, expiry)
	}
	checkReplay := func() {
		t.Helper()
		item := post(original, session, http.StatusOK, "")
		if item.ID != first.ID || item.Address != first.Address || item.ExpiresAt == nil || item.ExpiresAt.Format(time.RFC3339Nano) != expiry {
			t.Errorf("replay changed receipt: %+v, want %+v", item, first)
		}
	}
	update := func(field string, value any) {
		t.Helper()
		if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = ?", 1).Update(field, value).Error; err != nil {
			t.Fatal(err)
		}
	}
	fresh := original
	fresh.RequestID = "new-rental"
	enableFamilySale(t, db, original.Family, 48)
	checkReplay()
	post(fresh, session, http.StatusConflict, "")
	enableFamilySale(t, db, original.Family, 0)
	checkReplay()
	post(fresh, session, http.StatusConflict, "fixed lease duration")
	enableFamilySale(t, db, original.Family, 24)
	setRentalPrice(t, db, 75)
	checkReplay()
	post(fresh, session, http.StatusConflict, billing.ErrPriceChanged.Error())
	setRentalPrice(t, db, 50)
	update("advanced_buy_min", 2)
	checkReplay()
	post(fresh, session, http.StatusConflict, "count is outside")
	update("advanced_buy_min", 1)
	oversized := fresh
	oversized.Count = math.MaxInt
	post(oversized, session, http.StatusConflict, "count is outside")
	update("family_settings_json", `[]`)
	checkReplay()
	post(fresh, session, http.StatusConflict, "family is not on sale")
	enableFamilySale(t, db, original.Family, 24)
	update("advanced_enabled", false)
	checkReplay()
	post(fresh, session, http.StatusConflict, "advanced plane is disabled")
	post(original, nil, http.StatusUnauthorized, "")
	post(original, purchaseSessionHeaders(t, h, admin), http.StatusConflict, "advanced plane is disabled")
	changed := original
	changed.TermsVersion = "obsolete"
	post(changed, session, http.StatusPreconditionRequired, "")
	changed = original
	changed.ExpectedHours++
	post(changed, session, http.StatusConflict, billing.ErrReplayConflict.Error())
	changed = original
	changed.ExpectedCents++
	post(changed, session, http.StatusConflict, billing.ErrReplayConflict.Error())
	changed = original
	changed.Count++
	post(changed, session, http.StatusConflict, billing.ErrReplayConflict.Error())

	var lease models.RemotePoolAssignment
	if err := db.First(&lease, "remote_connection_id = ?", first.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&lease).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	post(original, session, http.StatusConflict, billing.ErrUnconfirmed.Error())
	service := remotepool.NewService(db)
	if err := service.Reclaim(lease.ID); err != nil {
		t.Fatal(err)
	}
	// 交接完成后同一用户再次获配同址，旧请求仍不能读到这份新租约。
	next, err := service.Assign(lease.PoolID, first.ID, user.ID, 48*time.Hour)
	if err != nil || next.ID == lease.ID || next.Generation == lease.Generation {
		t.Fatalf("reassign: %v", err)
	}
	post(original, session, http.StatusConflict, billing.ErrUnconfirmed.Error())
	var paid []models.CreditLedger
	if err := db.Where("reason = ?", "rental").Find(&paid).Error; err != nil || len(paid) != 1 || paid[0].DeltaCents != -50 {
		t.Fatalf("rental ledger entries=%d err=%v", len(paid), err)
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.AdvancedLeaseToday != 1 || countAssignments(t, db) != 2 {
		t.Fatalf("unexpected rental usage: daily=%d err=%v", user.AdvancedLeaseToday, err)
	}
}
