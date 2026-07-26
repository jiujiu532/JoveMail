package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

// 回归缺陷 #6：GET /api/stats 的 messages/mailboxes 计数不得把远程（Gmail/Outlook）
// 导入邮件计入首方统计口径，违反 CLAUDE.md「两个邮件平面永不混用」的铁律。
func TestStatsExcludesRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	connectionID := uint(7)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "local@example.test"}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, Recipient: "remote@gmail.com", RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/stats", nil)
	c.Set(userContext, &user)

	handler.stats(c)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Messages  int64 `json:"messages"`
			Mailboxes int64 `json:"mailboxes"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Data.Messages != 1 {
		t.Fatalf("messages = %d, want 1 (remote-imported message must be excluded)", envelope.Data.Messages)
	}
	if envelope.Data.Mailboxes != 1 {
		t.Fatalf("mailboxes = %d, want 1 (remote recipient must be excluded)", envelope.Data.Mailboxes)
	}
}
