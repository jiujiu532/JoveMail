package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

func TestAdminCDKCreateListVoid(t *testing.T) {
	db := httpTestDB(t)
	migrateCDKHTTPTables(t, db)
	restore := auth.SetHashCostForTesting(4)
	t.Cleanup(restore)

	admin := models.User{Email: "admin@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	user := models.User{Email: "user@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)

	createBody, _ := json.Marshal(map[string]any{
		"type":     "balance",
		"payload":  map[string]any{"cents": 250},
		"max_uses": 3,
		"count":    2,
		"batch":    "spring",
	})
	createdRec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(createdRec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/cdks", bytes.NewReader(createBody))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &admin)
	h.createAdminCDKs(c)
	if createdRec.Code != http.StatusCreated {
		t.Fatalf("create = %d %s", createdRec.Code, createdRec.Body.String())
	}
	var createdEnv struct {
		Data struct {
			Items []struct {
				ID     uint   `json:"id"`
				Prefix string `json:"prefix"`
				Code   string `json:"code"`
			} `json:"items"`
		} `json:"data"`
	}
	if err := json.Unmarshal(createdRec.Body.Bytes(), &createdEnv); err != nil {
		t.Fatal(err)
	}
	if len(createdEnv.Data.Items) != 2 {
		t.Fatalf("created items = %d, want 2", len(createdEnv.Data.Items))
	}
	plain := createdEnv.Data.Items[0].Code
	if !strings.HasPrefix(plain, "cdk-jovemail-") {
		t.Fatalf("created code missing prefix")
	}

	listRec := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(listRec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/cdks", nil)
	c.Set(userContext, &admin)
	h.listAdminCDKs(c)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list = %d %s", listRec.Code, listRec.Body.String())
	}
	if strings.Contains(listRec.Body.String(), plain) {
		t.Fatal("admin list leaked full code")
	}
	if strings.Contains(listRec.Body.String(), `"code"`) {
		t.Fatal("admin list included code field")
	}

	over := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(over)
	overBody, _ := json.Marshal(map[string]any{
		"type":     "balance",
		"payload":  map[string]any{"cents": 1},
		"max_uses": 1,
		"count":    51,
	})
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/cdks", bytes.NewReader(overBody))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &admin)
	h.createAdminCDKs(c)
	if over.Code != http.StatusBadRequest {
		t.Fatalf("over limit = %d %s", over.Code, over.Body.String())
	}

	forbidden := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(forbidden)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/cdks", bytes.NewReader(createBody))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &user)
	h.createAdminCDKs(c)
	if forbidden.Code != http.StatusNotFound {
		t.Fatalf("non-admin = %d, want 404", forbidden.Code)
	}

	id := createdEnv.Data.Items[0].ID
	idStr := strconv.FormatUint(uint64(id), 10)
	voidRec := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(voidRec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/cdks/"+idStr+"/void", nil)
	c.Params = gin.Params{{Key: "id", Value: idStr}}
	c.Set(userContext, &admin)
	h.voidAdminCDK(c)
	if voidRec.Code != http.StatusOK {
		t.Fatalf("void = %d %s", voidRec.Code, voidRec.Body.String())
	}
	again := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(again)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/cdks/"+idStr+"/void", nil)
	c.Params = gin.Params{{Key: "id", Value: idStr}}
	c.Set(userContext, &admin)
	h.voidAdminCDK(c)
	if again.Code != http.StatusOK {
		t.Fatalf("void idempotent = %d %s", again.Code, again.Body.String())
	}

	afterVoid := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(afterVoid)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/cdks", nil)
	c.Set(userContext, &admin)
	h.listAdminCDKs(c)
	if afterVoid.Code != http.StatusOK {
		t.Fatalf("list after void = %d %s", afterVoid.Code, afterVoid.Body.String())
	}
	if strings.Contains(afterVoid.Body.String(), plain) {
		t.Fatal("admin list after void leaked full code")
	}
	if !strings.Contains(afterVoid.Body.String(), createdEnv.Data.Items[0].Prefix) {
		t.Fatal("voided code disappeared from list")
	}
	if !strings.Contains(afterVoid.Body.String(), `"void"`) {
		t.Fatal("voided code missing void status in list")
	}

	missing := httptest.NewRecorder()
	c, _ = gin.CreateTestContext(missing)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/cdks/99999/void", nil)
	c.Params = gin.Params{{Key: "id", Value: "99999"}}
	c.Set(userContext, &admin)
	h.voidAdminCDK(c)
	if missing.Code != http.StatusNotFound {
		t.Fatalf("missing = %d, want 404", missing.Code)
	}
}

func TestAdminCDKRejectsAddonIssue(t *testing.T) {
	db := httpTestDB(t)
	migrateCDKHTTPTables(t, db)
	restore := auth.SetHashCostForTesting(4)
	t.Cleanup(restore)

	admin := models.User{Email: "admin-addon@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)

	body, _ := json.Marshal(map[string]any{
		"type": "addon",
		"payload": map[string]any{
			"dimension":      "mailboxes_total",
			"extra":          2,
			"deadline_hours": 24,
		},
		"max_uses": 1,
	})
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/cdks", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &admin)
	h.createAdminCDKs(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("addon create = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "type must be balance or plan") {
		t.Fatalf("addon create body = %s, want type error", rec.Body.String())
	}
	var count int64
	if err := db.Model(&models.CDK{}).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("cdk rows = %d, want 0", count)
	}
}
