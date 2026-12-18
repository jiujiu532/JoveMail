package httpapi

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/spool"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

type previewMatch struct {
	SourceField string `json:"source_field"`
	Value       string `json:"value"`
}

type previewResponse struct {
	Matches []previewMatch `json:"matches"`
}

// 直接走 Gin 绑定和预览，在无存储的环境下也能核对保存时的参数与匹配结果。
func TestExtractorPreviewAndBindingWithoutStorage(t *testing.T) {
	h := &Handler{}
	router := gin.New()
	router.Use(func(c *gin.Context) { c.Set(userContext, &models.User{ID: 1}) })
	router.POST("/preview", h.previewExtractorRule)
	router.POST("/bind", func(c *gin.Context) {
		rule := models.ExtractorRule{Enabled: true}
		if bindExtractorRule(c, &rule) {
			webOK(c, extractorDTO(rule))
		}
	})
	for _, tc := range []struct {
		mode    string
		enabled bool
		want    []previewMatch
	}{
		{"first_match", true, []previewMatch{{"text", "Order A-17"}}},
		{"all_matches", true, []previewMatch{{"text", "Order A-17"}, {"text", "Order B-23"}, {"subject", "Order C-3"}}},
		{"capture_group", true, []previewMatch{{"text", "A-17"}, {"subject", "C-3"}}},
		{"capture_group", false, []previewMatch{}},
	} {
		rule := map[string]any{
			"name": "dispatch", "enabled": tc.enabled, "pattern": ` order ([a-z]-\d+) `, "flags": " i ",
			"result_mode": tc.mode, "capture_group_index": 1, "target_fields": []string{" text ", "subject"},
			"sender_contains": " SHOP ", "subject_contains": "order",
		}
		bound := perform(router, http.MethodPost, "/bind", rule, nil)
		stored := decodeShareEnvelope[extractorRuleDTO](t, bound.Body.Bytes()).Data
		if stored.Enabled != tc.enabled || stored.Flags != "i" || stored.SenderContains != "SHOP" ||
			stored.Pattern != `order ([a-z]-\d+)` || !slices.Equal(stored.TargetFields, []string{"text", "subject"}) {
			t.Fatalf("binding changed matching settings: %+v", stored)
		}
		rule["sample"] = map[string]string{"from": "shop@example.test", "subject": "Order C-3", "text": "Order A-17 and Order B-23"}
		res := perform(router, http.MethodPost, "/preview", rule, nil)
		got := decodeShareEnvelope[previewResponse](t, res.Body.Bytes()).Data.Matches
		if got == nil || !slices.Equal(got, tc.want) || res.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("mode=%q enabled=%t: got %+v, want %+v", tc.mode, tc.enabled, got, tc.want)
		}
	}
	for _, path := range []string{"/preview", "/bind"} {
		res := perform(router, http.MethodPost, path, map[string]any{
			"name": "invalid", "enabled": false, "pattern": `RED(?= )`, "sample": map[string]string{"text": "RED BLUE"},
		}, nil)
		if res.Code != http.StatusBadRequest || !strings.Contains(res.Body.String(), "extractor: invalid pattern") || strings.Contains(res.Body.String(), "RED") {
			t.Fatalf("%s invalid disabled draft returned %d or echoed the sample", path, res.Code)
		}
	}
}

func TestExtractorPreviewS2AndSaveValidation(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "preview@example.test")
	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	const path = "/api/extractor-rules/preview"
	if res := perform(router, http.MethodPost, path, nil, nil); res.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous preview status = %d", res.Code)
	}
	for _, pattern := range []string{`[A-Z]+`, `RED|BLUE`} {
		res := perform(router, http.MethodPost, path, map[string]any{"pattern": pattern, "sample": map[string]string{"text": "RED BLUE"}}, headers)
		if res.Code != http.StatusOK || strings.Contains(res.Body.String(), "BLUE") {
			t.Fatalf("preview status = %d, unexpected sample echo or match", res.Code)
		}
		if got := decodeShareEnvelope[previewResponse](t, res.Body.Bytes()).Data.Matches; !slices.Equal(got, []previewMatch{{"text", "RED"}}) {
			t.Fatalf("matches = %+v", got)
		}
	}
	if res := perform(router, http.MethodPost, path, map[string]any{"pattern": "RED"}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("missing sample status = %d", res.Code)
	}
	invalidRules := []map[string]any{
		{"pattern": `RED(?= )`}, {"pattern": strings.Repeat("x", 513)},
		{"pattern": "RED", "flags": "g"}, {"pattern": "RED", "result_mode": "bogus"},
		{"pattern": "RED", "target_fields": []string{"text,html"}},
		{"pattern": "RED", "result_mode": "capture_group", "capture_group_index": 1},
	}
	for _, invalid := range invalidRules {
		invalid["name"] = "colors"
		invalid["enabled"] = false
		invalid["sample"] = map[string]string{"text": "RED BLUE"}
		// 每组使用独立路由，避免把连续错误请求的限流响应当成校验失败。
		isolated := testRouter(t, db)
		p := perform(isolated, http.MethodPost, path, invalid, headers)
		s := perform(isolated, http.MethodPost, "/api/extractor-rules", invalid, headers)
		if p.Code != http.StatusBadRequest || s.Code != http.StatusBadRequest || strings.Contains(p.Body.String(), "RED") {
			t.Fatalf("invalid rule statuses preview=%d create=%d", p.Code, s.Code)
		}
	}
	var count int64
	if err := db.Model(&models.ExtractorRule{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("preview or failed create persisted rules: count=%d err=%v", count, err)
	}
}

func TestExtractorPatchKeepsOmittedFieldsAndHonorsDisabled(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "edit@example.test")
	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	const path = "/api/extractor-rules"
	res := perform(router, http.MethodPost, path, map[string]any{
		"name": "order", "enabled": false, "pattern": `order (\d+)`, "flags": "i", "label": "original",
		"result_mode": "capture_group", "capture_group_index": 1, "target_fields": []string{"text", "subject"},
		"sender_contains": "shop", "subject_contains": "dispatch", "sort_order": 42,
	}, headers)
	if res.Code != http.StatusCreated {
		t.Fatalf("create status = %d", res.Code)
	}
	rule := decodeShareEnvelope[extractorRuleDTO](t, res.Body.Bytes()).Data
	var stored models.ExtractorRule
	if err := db.First(&stored, rule.ID).Error; err != nil || stored.Enabled || rule.Enabled {
		t.Fatalf("disabled rule persisted as enabled: %v", err)
	}
	url := path + "/" + uintPath(rule.ID)
	patch := func(body map[string]any, status int) {
		t.Helper()
		res := perform(router, http.MethodPatch, url, body, headers)
		if res.Code != status {
			t.Fatalf("patch status = %d, want %d", res.Code, status)
		}
	}
	patch(map[string]any{"enabled": true}, http.StatusOK)
	patch(map[string]any{"name": "bad", "pattern": "RED(?= )"}, http.StatusBadRequest)
	patch(map[string]any{"pattern": "order"}, http.StatusBadRequest)
	patch(map[string]any{"name": " "}, http.StatusBadRequest)
	list := perform(router, http.MethodGet, path, nil, headers)
	got := decodeShareEnvelope[[]extractorRuleDTO](t, list.Body.Bytes()).Data
	if len(got) != 1 || !got[0].Enabled || got[0].Name != "order" || got[0].Flags != "i" || got[0].Label != "original" || got[0].CaptureGroupIndex != 1 || got[0].SenderContains != "shop" || got[0].SubjectContains != "dispatch" || got[0].SortOrder != 42 || !slices.Equal(got[0].TargetFields, []string{"text", "subject"}) {
		t.Fatalf("omitted fields changed: %+v", got)
	}
	patch(map[string]any{"label": "", "sender_contains": "", "subject_contains": "", "flags": "", "target_fields": []string{}}, http.StatusOK)
	if err := db.First(&stored, rule.ID).Error; err != nil || stored.Flags != "" || stored.TargetFieldsJSON != "" || stored.SubjectContains != "" || stored.SenderContains != "" || stored.Label != "" {
		t.Fatalf("could not clear optional fields: %v", err)
	}
}

func TestExtractorPreviewMatchesIngestedDetailsAndDisable(t *testing.T) {
	db := httpTestDB(t)
	if err := db.AutoMigrate(&models.InboundSpoolItem{}); err != nil {
		t.Fatal(err)
	}
	owner := createShareTestUser(t, db, "orders@example.test")
	domain := createShareTestDomain(t, db, "example.test", models.DomainModePrivate, &owner.ID)
	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	const path = "/api/extractor-rules"
	create := perform(router, http.MethodPost, path, map[string]any{"name": "draft", "pattern": `RED|BLUE`}, headers)
	id := decodeShareEnvelope[extractorRuleDTO](t, create.Body.Bytes()).Data.ID
	url := path + "/" + uintPath(id)
	store, err := mailstore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	processor := spool.Processor{DB: db, Store: store, Retention: time.Hour, MaxMessageBytes: 1 << 20}
	const body = "Order A-17 and Order B-23"
	receive := func() []models.ExtractionResult {
		t.Helper()
		messageID := uuid.NewString()
		key, err := store.StoreEML(messageID, []byte("From: shop@example.test\r\nTo: orders@example.test\r\nSubject: Dispatch\r\nContent-Type: text/plain\r\n\r\n"+body))
		if err != nil {
			t.Fatal(err)
		}
		item := models.InboundSpoolItem{MessageID: messageID, Recipient: owner.Email, OwnerID: &owner.ID, DomainID: &domain.ID, RawStorageKey: key, Status: models.SpoolStatusPending, MaxAttempts: 8}
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}
		if processed, err := processor.ProcessOne(t.Context()); err != nil || !processed {
			t.Fatalf("process = %v, %v", processed, err)
		}
		res := perform(router, http.MethodGet, "/api/messages/"+messageID+"/extractions", nil, headers)
		if res.Code != http.StatusOK || strings.Contains(res.Body.String(), "raw_storage_key") {
			t.Fatalf("details status = %d or unexpected internal data", res.Code)
		}
		return decodeShareEnvelope[[]models.ExtractionResult](t, res.Body.Bytes()).Data
	}
	for _, tc := range []struct {
		mode    string
		index   int
		enabled bool
		want    []string
	}{
		{"first_match", 0, true, []string{"Order A-17"}},
		{"capture_group", 1, true, []string{"A-17"}},
		{"all_matches", 0, true, []string{"Order A-17", "Order B-23"}},
		{"all_matches", 0, false, nil},
	} {
		rule := map[string]any{"name": "dispatch", "pattern": `order ([a-z]-\d+)`, "flags": "i", "target_fields": []string{"text"},
			"sender_contains": "SHOP", "subject_contains": "dispatch", "enabled": tc.enabled, "result_mode": tc.mode, "capture_group_index": tc.index}
		if res := perform(router, http.MethodPatch, url, rule, headers); res.Code != http.StatusOK {
			t.Fatalf("patch status = %d", res.Code)
		}
		rule["sample"] = map[string]string{"text": body, "subject": "Dispatch", "from": "shop@example.test"}
		res := perform(router, http.MethodPost, path+"/preview", rule, headers)
		matches := decodeShareEnvelope[previewResponse](t, res.Body.Bytes()).Data.Matches
		rows := receive()
		if res.Code != http.StatusOK || len(matches) != len(tc.want) || len(rows) != len(tc.want) {
			t.Fatalf("%s enabled=%v preview=%v persisted=%v", tc.mode, tc.enabled, matches, rows)
		}
		for i, value := range tc.want {
			if rows[i].RuleID != id || rows[i].RuleName != "dispatch" || rows[i].SourceField != "text" || rows[i].Value != value || matches[i] != (previewMatch{"text", value}) {
				t.Fatalf("%s preview=%+v stored=%+v", tc.mode, matches, rows)
			}
		}
	}
}
