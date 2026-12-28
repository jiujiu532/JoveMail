package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

func TestFeedbackCreateListGetIsolation(t *testing.T) {
	db := httpTestDB(t)
	migrateFeedbackDesk(t, db)
	owner := models.User{Email: "owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	other := models.User{Email: "other@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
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
		"subject": "登录失败",
		"body":    "控制台刷新后会话丢失",
	})
	c.Set(userContext, &owner)
	h.createFeedbackTicket(c)
	if createdRec.Code != http.StatusCreated {
		t.Fatalf("create = %d %s", createdRec.Code, createdRec.Body.String())
	}
	var createdEnv struct {
		Data struct {
			ID       uint   `json:"id"`
			Subject  string `json:"subject"`
			Status   string `json:"status"`
			Messages []struct {
				Body       string `json:"body"`
				AuthorRole string `json:"author_role"`
			} `json:"messages"`
		} `json:"data"`
	}
	if err := json.Unmarshal(createdRec.Body.Bytes(), &createdEnv); err != nil {
		t.Fatal(err)
	}
	if createdEnv.Data.ID == 0 || createdEnv.Data.Status != models.FeedbackStatusOpen {
		t.Fatalf("created ticket = %+v", createdEnv.Data)
	}
	if len(createdEnv.Data.Messages) != 1 || createdEnv.Data.Messages[0].AuthorRole != models.FeedbackAuthorUser {
		t.Fatalf("created messages = %+v", createdEnv.Data.Messages)
	}
	if strings.Contains(createdRec.Body.String(), "other@example.test") {
		t.Fatal("create leaked another user email")
	}
	assertFeedbackNotificationType(t, db, models.NotificationTypeFeedbackNew)
	assertNoAnnouncementNotification(t, db)

	listRec := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(listRec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/feedback/tickets", nil)
	c.Set(userContext, &owner)
	h.listFeedbackTickets(c)
	if listRec.Code != http.StatusOK {
		t.Fatalf("owner list = %d %s", listRec.Code, listRec.Body.String())
	}
	if !strings.Contains(listRec.Body.String(), "登录失败") {
		t.Fatalf("owner list missing ticket: %s", listRec.Body.String())
	}

	getRec := httptest.NewRecorder()
	c = feedbackIDContext(getRec, http.MethodGet, "/api/feedback/tickets/", createdEnv.Data.ID, nil)
	c.Set(userContext, &owner)
	h.getFeedbackTicket(c)
	if getRec.Code != http.StatusOK {
		t.Fatalf("owner get = %d %s", getRec.Code, getRec.Body.String())
	}

	otherList := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(otherList)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/feedback/tickets", nil)
	c.Set(userContext, &other)
	h.listFeedbackTickets(c)
	if otherList.Code != http.StatusOK {
		t.Fatalf("other list = %d %s", otherList.Code, otherList.Body.String())
	}
	if strings.Contains(otherList.Body.String(), "登录失败") {
		t.Fatalf("other list leaked owner ticket: %s", otherList.Body.String())
	}
	var otherEnv struct {
		Data struct {
			Items []struct {
				ID uint `json:"id"`
			} `json:"items"`
			Total int64 `json:"total"`
		} `json:"data"`
	}
	if err := json.Unmarshal(otherList.Body.Bytes(), &otherEnv); err != nil {
		t.Fatal(err)
	}
	if otherEnv.Data.Total != 0 || len(otherEnv.Data.Items) != 0 {
		t.Fatalf("other list leaked items: %s", otherList.Body.String())
	}

	otherGet := httptest.NewRecorder()
	c = feedbackIDContext(otherGet, http.MethodGet, "/api/feedback/tickets/", createdEnv.Data.ID, nil)
	c.Set(userContext, &other)
	h.getFeedbackTicket(c)
	if otherGet.Code != http.StatusNotFound {
		t.Fatalf("other get = %d, want 404", otherGet.Code)
	}
	if !strings.Contains(otherGet.Body.String(), "ticket not found") {
		t.Fatalf("other get error = %s", otherGet.Body.String())
	}

	otherReply := httptest.NewRecorder()
	c = feedbackIDContext(otherReply, http.MethodPost, "/api/feedback/tickets/"+itoa(createdEnv.Data.ID)+"/replies", createdEnv.Data.ID, map[string]any{
		"body": "不该看见",
	})
	c.Set(userContext, &other)
	h.replyFeedbackTicket(c)
	if otherReply.Code != http.StatusNotFound {
		t.Fatalf("other reply = %d, want 404", otherReply.Code)
	}
}

func TestFeedbackUnauthorizedAndOpenCap(t *testing.T) {
	db := httpTestDB(t)
	migrateFeedbackDesk(t, db)
	user := models.User{Email: "cap@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)

	unauth := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(unauth)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/feedback/tickets", nil)
	h.listFeedbackTickets(c)
	if unauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauth list = %d, want 401", unauth.Code)
	}
	if !strings.Contains(unauth.Body.String(), "login required") {
		t.Fatalf("unauth list error = %s", unauth.Body.String())
	}

	unauthCreate := httptest.NewRecorder()
	c = feedbackJSONContext(unauthCreate, http.MethodPost, "/api/feedback/tickets", map[string]any{
		"subject": "未登录",
		"body":    "不该写入",
	})
	h.createFeedbackTicket(c)
	if unauthCreate.Code != http.StatusUnauthorized {
		t.Fatalf("unauth create = %d, want 401", unauthCreate.Code)
	}

	for i := 0; i < feedbackMaxOpenTickets; i++ {
		rec := httptest.NewRecorder()
		c = feedbackJSONContext(rec, http.MethodPost, "/api/feedback/tickets", map[string]any{
			"subject": "open " + itoa(uint(i+1)),
			"body":    "details for open ticket",
		})
		c.Set(userContext, &user)
		h.createFeedbackTicket(c)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %d = %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	sixth := httptest.NewRecorder()
	c = feedbackJSONContext(sixth, http.MethodPost, "/api/feedback/tickets", map[string]any{
		"subject": "sixth",
		"body":    "should fail",
	})
	c.Set(userContext, &user)
	h.createFeedbackTicket(c)
	if sixth.Code != http.StatusBadRequest {
		t.Fatalf("sixth create = %d, want 400", sixth.Code)
	}
	if !strings.Contains(sixth.Body.String(), "too many open tickets") {
		t.Fatalf("sixth error = %s", sixth.Body.String())
	}
	var count int64
	if err := db.Model(&models.FeedbackTicket{}).Where("user_id = ?", user.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != feedbackMaxOpenTickets {
		t.Fatalf("open tickets = %d, want %d", count, feedbackMaxOpenTickets)
	}
}

func TestFeedbackReplyClosedConflict(t *testing.T) {
	db := httpTestDB(t)
	migrateFeedbackDesk(t, db)
	user := models.User{Email: "closed@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)

	createdRec := httptest.NewRecorder()
	c := feedbackJSONContext(createdRec, http.MethodPost, "/api/feedback/tickets", map[string]any{
		"subject": "需要关闭",
		"body":    "先开一张",
	})
	c.Set(userContext, &user)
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
	if err := db.Model(&models.FeedbackTicket{}).Where("id = ?", createdEnv.Data.ID).Update("status", models.FeedbackStatusClosed).Error; err != nil {
		t.Fatal(err)
	}

	reply := httptest.NewRecorder()
	c = feedbackIDContext(reply, http.MethodPost, "/api/feedback/tickets/"+itoa(createdEnv.Data.ID)+"/replies", createdEnv.Data.ID, map[string]any{
		"body": "关单后再评",
	})
	c.Set(userContext, &user)
	h.replyFeedbackTicket(c)
	if reply.Code != http.StatusConflict {
		t.Fatalf("closed reply = %d, want 409", reply.Code)
	}
	if !strings.Contains(reply.Body.String(), "ticket closed") {
		t.Fatalf("closed reply error = %s", reply.Body.String())
	}
}

func TestFeedbackAPIKeyRejectedAndDoesNotConsumeQuota(t *testing.T) {
	db := httpTestDB(t)
	migrateFeedbackDesk(t, db)
	owner := createShareTestUser(t, db, "feedback-key-owner@example.test")
	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "feedback-session-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)

	for _, request := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/feedback/tickets", nil},
		{http.MethodPost, "/api/feedback/tickets", map[string]any{"subject": "API Key", "body": "should not create"}},
		{http.MethodGet, "/api/feedback/tickets/1", nil},
		{http.MethodPost, "/api/feedback/tickets/1/replies", map[string]any{"body": "should not reply"}},
	} {
		response := perform(router, request.method, request.path, request.body, map[string]string{"X-API-Key": plain})
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s with API key only = %d, want 401: %s", request.method, request.path, response.Code, response.Body.String())
		}
		if !strings.Contains(response.Body.String(), "login required") {
			t.Fatalf("%s %s response did not require login: %s", request.method, request.path, response.Body.String())
		}
	}

	var tickets int64
	if err := db.Model(&models.FeedbackTicket{}).Count(&tickets).Error; err != nil {
		t.Fatal(err)
	}
	if tickets != 0 {
		t.Fatalf("API key created %d feedback tickets", tickets)
	}
	var refreshed models.APIKey
	if err := db.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 0 || refreshed.TotalUsed != 0 || refreshed.LastUsedAt != nil {
		t.Fatalf("feedback API key requests consumed quota: used_today=%d total_used=%d last_used_at=%v", refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}
	var usageLogs int64
	if err := db.Model(&models.APIUsageLog{}).Where("api_key_id = ?", key.ID).Count(&usageLogs).Error; err != nil {
		t.Fatal(err)
	}
	if usageLogs != 0 {
		t.Fatalf("feedback API key requests wrote %d APIUsageLog rows", usageLogs)
	}
}
