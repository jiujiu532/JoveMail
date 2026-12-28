package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func TestAdminFeedbackListReplyClose(t *testing.T) {
	db := httpTestDB(t)
	migrateFeedbackDesk(t, db)
	admin := models.User{Email: "admin@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	owner := models.User{Email: "alice@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	other := models.User{Email: "bob@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)

	createdRec := httptest.NewRecorder()
	c := feedbackJSONContext(createdRec, http.MethodPost, "/api/feedback/tickets", map[string]any{
		"subject": "MX 未生效",
		"body":    "解析还没切过来",
	})
	c.Set(userContext, &owner)
	h.createFeedbackTicket(c)
	if createdRec.Code != http.StatusCreated {
		t.Fatalf("create = %d %s", createdRec.Code, createdRec.Body.String())
	}
	var createdEnv struct {
		Data struct {
			ID uint `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(createdRec.Body.Bytes(), &createdEnv); err != nil {
		t.Fatal(err)
	}
	ticketID := createdEnv.Data.ID

	forbidden := serveMatchedRoute(http.MethodGet, "/api/admin/feedback/tickets", &other, h.listAdminFeedbackTickets, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/feedback/tickets", nil))
	if forbidden.Code != http.StatusNotFound {
		t.Fatalf("non-admin list = %d, want 404", forbidden.Code)
	}

	listRec := serveMatchedRoute(http.MethodGet, "/api/admin/feedback/tickets", &admin, h.listAdminFeedbackTickets, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/feedback/tickets", nil))
	if listRec.Code != http.StatusOK {
		t.Fatalf("admin list = %d %s", listRec.Code, listRec.Body.String())
	}
	if !strings.Contains(listRec.Body.String(), "MX 未生效") || !strings.Contains(listRec.Body.String(), "alice@example.test") {
		t.Fatalf("admin list missing owner ticket: %s", listRec.Body.String())
	}

	waitingRec := serveMatchedRoute(http.MethodGet, "/api/admin/feedback/tickets", &admin, h.listAdminFeedbackTickets, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/feedback/tickets?waiting=admin", nil))
	if waitingRec.Code != http.StatusOK || !strings.Contains(waitingRec.Body.String(), "MX 未生效") {
		t.Fatalf("waiting=admin = %d %s", waitingRec.Code, waitingRec.Body.String())
	}

	searchRec := serveMatchedRoute(http.MethodGet, "/api/admin/feedback/tickets", &admin, h.listAdminFeedbackTickets, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/feedback/tickets?q=alice@example.test", nil))
	if searchRec.Code != http.StatusOK || !strings.Contains(searchRec.Body.String(), "MX 未生效") {
		t.Fatalf("search = %d %s", searchRec.Code, searchRec.Body.String())
	}

	detailRec := serveMatchedRoute(http.MethodGet, "/api/admin/feedback/tickets/:id", &admin, h.getAdminFeedbackTicket, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/feedback/tickets/"+itoa(ticketID), nil))
	if detailRec.Code != http.StatusOK {
		t.Fatalf("admin get = %d %s", detailRec.Code, detailRec.Body.String())
	}
	if !strings.Contains(detailRec.Body.String(), "alice@example.test") {
		t.Fatalf("admin detail missing user_email: %s", detailRec.Body.String())
	}

	emptyClose := serveMatchedRoute(http.MethodPost, "/api/admin/feedback/tickets/:id/close", &admin, h.closeAdminFeedbackTicket, httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/feedback/tickets/"+itoa(ticketID)+"/close", nil))
	if emptyClose.Code != http.StatusBadRequest {
		t.Fatalf("empty close = %d, want 400: %s", emptyClose.Code, emptyClose.Body.String())
	}
	if !strings.Contains(emptyClose.Body.String(), "reply before closing") {
		t.Fatalf("empty close body = %s", emptyClose.Body.String())
	}
	var stillOpen models.FeedbackTicket
	if err := db.First(&stillOpen, ticketID).Error; err != nil {
		t.Fatal(err)
	}
	if stillOpen.Status != models.FeedbackStatusOpen {
		t.Fatalf("empty close mutated status = %s", stillOpen.Status)
	}

	replyBody, _ := json.Marshal(map[string]any{"body": "请再等 DNS 缓存"})
	replyReq := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/feedback/tickets/"+itoa(ticketID)+"/replies", bytes.NewReader(replyBody))
	replyReq.Header.Set("Content-Type", "application/json")
	replyRec := serveMatchedRoute(http.MethodPost, "/api/admin/feedback/tickets/:id/replies", &admin, h.replyAdminFeedbackTicket, replyReq)
	if replyRec.Code != http.StatusCreated {
		t.Fatalf("admin reply = %d %s", replyRec.Code, replyRec.Body.String())
	}
	assertFeedbackNotificationType(t, db, models.NotificationTypeFeedbackReply)

	ownerGet := httptest.NewRecorder()
	c = feedbackIDContext(ownerGet, http.MethodGet, "/api/feedback/tickets/", ticketID, nil)
	c.Set(userContext, &owner)
	h.getFeedbackTicket(c)
	if ownerGet.Code != http.StatusOK {
		t.Fatalf("owner thread = %d %s", ownerGet.Code, ownerGet.Body.String())
	}
	if !strings.Contains(ownerGet.Body.String(), "请再等 DNS 缓存") {
		t.Fatalf("owner thread missing admin reply: %s", ownerGet.Body.String())
	}
	if strings.Contains(ownerGet.Body.String(), "bob@example.test") || strings.Contains(ownerGet.Body.String(), "admin@example.test") {
		t.Fatalf("owner thread leaked emails: %s", ownerGet.Body.String())
	}

	closeRec := serveMatchedRoute(http.MethodPost, "/api/admin/feedback/tickets/:id/close", &admin, h.closeAdminFeedbackTicket, httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/feedback/tickets/"+itoa(ticketID)+"/close", nil))
	if closeRec.Code != http.StatusOK {
		t.Fatalf("close = %d %s", closeRec.Code, closeRec.Body.String())
	}
	assertFeedbackNotificationType(t, db, models.NotificationTypeFeedbackClosed)

	again := serveMatchedRoute(http.MethodPost, "/api/admin/feedback/tickets/:id/close", &admin, h.closeAdminFeedbackTicket, httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/feedback/tickets/"+itoa(ticketID)+"/close", nil))
	if again.Code != http.StatusOK {
		t.Fatalf("close idempotent = %d %s", again.Code, again.Body.String())
	}

	closedBody, _ := json.Marshal(map[string]any{"body": "关单后再回"})
	closedReq := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/feedback/tickets/"+itoa(ticketID)+"/replies", bytes.NewReader(closedBody))
	closedReq.Header.Set("Content-Type", "application/json")
	closedReply := serveMatchedRoute(http.MethodPost, "/api/admin/feedback/tickets/:id/replies", &admin, h.replyAdminFeedbackTicket, closedReq)
	if closedReply.Code != http.StatusConflict {
		t.Fatalf("closed admin reply = %d, want 409", closedReply.Code)
	}

	userClose := serveMatchedRoute(http.MethodPost, "/api/admin/feedback/tickets/:id/close", &owner, h.closeAdminFeedbackTicket, httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/feedback/tickets/"+itoa(ticketID)+"/close", nil))
	if userClose.Code != http.StatusNotFound {
		t.Fatalf("user close = %d, want 404", userClose.Code)
	}

	assertNoAnnouncementNotification(t, db)
	assertUserListStillIsolated(t, h, other, "MX 未生效")
}

func migrateFeedbackDesk(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.AutoMigrate(&models.FeedbackTicket{}, &models.FeedbackMessage{}); err != nil {
		t.Fatal(err)
	}
}

func feedbackJSONContext(rec *httptest.ResponseRecorder, method, path string, body any) *gin.Context {
	c, _ := gin.CreateTestContext(rec)
	var payload *bytes.Reader
	if body != nil {
		data, _ := json.Marshal(body)
		payload = bytes.NewReader(data)
	} else {
		payload = bytes.NewReader(nil)
	}
	c.Request = httptest.NewRequestWithContext(context.Background(), method, path, payload)
	if body != nil {
		c.Request.Header.Set("Content-Type", "application/json")
	}
	return c
}

func feedbackIDContext(rec *httptest.ResponseRecorder, method, pathPrefix string, id uint, body any) *gin.Context {
	path := pathPrefix
	if !strings.Contains(pathPrefix, itoa(id)) {
		path = pathPrefix + itoa(id)
	}
	c := feedbackJSONContext(rec, method, path, body)
	c.Params = gin.Params{{Key: "id", Value: itoa(id)}}
	return c
}

func assertFeedbackNotificationType(t *testing.T, db *gorm.DB, ntype string) {
	t.Helper()
	var count int64
	if err := db.Model(&models.Notification{}).Where("type = ?", ntype).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count == 0 {
		t.Fatalf("missing notification type %s", ntype)
	}
}

func assertNoAnnouncementNotification(t *testing.T, db *gorm.DB) {
	t.Helper()
	var count int64
	if err := db.Model(&models.Notification{}).Where("type = ?", "ANNOUNCEMENT").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("unexpected ANNOUNCEMENT notifications: %d", count)
	}
}

func assertUserListStillIsolated(t *testing.T, h *Handler, user models.User, subject string) {
	t.Helper()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/feedback/tickets", nil)
	c.Set(userContext, &user)
	h.listFeedbackTickets(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("isolated list = %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), subject) {
		t.Fatalf("list leaked other ticket: %s", rec.Body.String())
	}
}
