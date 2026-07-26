package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

// 回归缺陷 #7：GET /api/admin/quota-alerts 分页越界时不得回绕到第 1 页数据，
// 否则响应 page 字段与实际返回的 items 不一致，靠空数组终止的客户端会无限循环。
func TestAdminQuotaAlertsOutOfRangePageReturnsEmptyItems(t *testing.T) {
	db := httpTestDB(t)
	admin := models.User{Email: "admin@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		user := models.User{
			Email:               fmt.Sprintf("over-quota-%d@example.test", i),
			PasswordHash:        "x",
			Role:                models.UserRoleUser,
			Enabled:             true,
			DailyLimit:          5,
			PublicMailboxToday:  5,
		}
		if err := db.Create(&user).Error; err != nil {
			t.Fatal(err)
		}
	}

	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/admin/quota-alerts?page=99&per_page=8", nil)
	c.Set(userContext, &admin)

	handler.adminQuotaAlerts(c)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Items      []adminQuotaAlert `json:"items"`
			Total      int64             `json:"total"`
			Page       int               `json:"page"`
			TotalPages int               `json:"total_pages"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if len(envelope.Data.Items) != 0 {
		t.Fatalf("items = %#v, want empty slice for out-of-range page", envelope.Data.Items)
	}
	if envelope.Data.Page != 99 {
		t.Fatalf("page = %d, want 99 (must echo requested page)", envelope.Data.Page)
	}
	if envelope.Data.Total != 2 {
		t.Fatalf("total = %d, want 2", envelope.Data.Total)
	}
}
