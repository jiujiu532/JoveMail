package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/domain"
	"jovemail/internal/events"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/secret"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func seedShareAccessLogForTest(t *testing.T, db *gorm.DB, link models.ShareLink) {
	t.Helper()
	log := models.ShareLinkAccessLog{
		ShareLinkID:  link.ID,
		OwnerID:      link.OwnerID,
		ResourceType: link.ResourceType,
		MailboxID:    link.MailboxID,
		Success:      true,
		IP:           "127.0.0.1",
		UserAgent:    "test-agent",
		CreatedAt:    time.Now(),
	}
	if err := db.Create(&log).Error; err != nil {
		t.Fatal(err)
	}
}

func seedDirectShareLink(t *testing.T, db *gorm.DB, link models.ShareLink) models.ShareLink {
	t.Helper()
	if link.TokenHash == "" {
		link.TokenHash = "hashed-" + link.TokenPrefix
	}
	if err := db.Create(&link).Error; err != nil {
		t.Fatal(err)
	}
	return link
}

func TestListShareLinksCrossPageSearchFilterAndSummary(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "list-enhanced-owner@example.test")
	other := createShareTestUser(t, db, "list-enhanced-other@example.test")
	emptyUser := createShareTestUser(t, db, "list-enhanced-empty@example.test")

	ownerDomain := createShareTestDomain(t, db, "owner-enhanced.test", models.DomainModePrivate, &owner.ID)
	otherDomain := createShareTestDomain(t, db, "other-enhanced.test", models.DomainModePrivate, &other.ID)

	mb1 := models.Mailbox{
		ID:        731,
		OwnerID:   owner.ID,
		Email:     "alpha-box@owner-enhanced.test",
		LocalPart: "alpha-box",
		Host:      ownerDomain.Domain,
		DomainID:  ownerDomain.ID,
	}
	if err := db.Create(&mb1).Error; err != nil {
		t.Fatal(err)
	}
	mb2 := createShareTestMailbox(t, db, owner, ownerDomain, "beta_99%@owner-enhanced.test")
	mb3 := createShareTestMailbox(t, db, owner, ownerDomain, "gamma@owner-enhanced.test")
	otherMB := createShareTestMailbox(t, db, other, otherDomain, "alpha-box@other-enhanced.test")

	rc1 := models.RemoteConnection{
		ID:           842,
		OwnerID:      owner.ID,
		ProviderKind: "microsoft_graph",
		Address:      "outlook-vip@outlook.com",
		DisplayName:  "VIP Outlook",
		Status:       "active",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:secret-1",
	}
	rc2 := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "gmail_imap",
		Address:      "gmail-archive@gmail.com",
		DisplayName:  "Archive Gmail",
		Status:       "active",
		SecretKind:   "app_password",
		SecretCipher: "enc:secret-2",
	}
	otherRC := models.RemoteConnection{
		OwnerID:      other.ID,
		ProviderKind: "microsoft_graph",
		Address:      "outlook-vip@outlook.com",
		DisplayName:  "Other VIP",
		Status:       "active",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:secret-other",
	}
	for _, rc := range []*models.RemoteConnection{&rc1, &rc2, &otherRC} {
		if err := db.Create(rc).Error; err != nil {
			t.Fatal(err)
		}
	}

	now := time.Now()
	future := now.Add(2 * time.Hour)
	past := now.Add(-2 * time.Hour)
	revoked := now.Add(-1 * time.Hour)

	// 1) 生效中域名邮箱分享（永久，access_count=3，有 key）
	s1 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-tokalphaa",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &mb1.ID,
		AccessKeyHash: "key-hash-1",
		AccessCount:   3,
		CreatedAt:     now.Add(-5 * time.Minute),
	})
	// 2) 已过期域名邮箱分享（包含 LIKE 通配符邮箱名，access_count=5，有 key）
	s2 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-tokbetabb",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &mb2.ID,
		AccessKeyHash: "key-hash-2",
		ExpiresAt:     &past,
		AccessCount:   5,
		CreatedAt:     now.Add(-4 * time.Minute),
	})
	// 3) 已撤销域名邮箱分享（无 key，access_count=2）
	s3 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-tokgammac",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &mb3.ID,
		AccessKeyHash: "",
		RevokedAt:     &revoked,
		AccessCount:   2,
		CreatedAt:     now.Add(-3 * time.Minute),
	})
	// 4) 生效中外部邮箱分享（未来过期，access_count=7，有 key）
	s4 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:            owner.ID,
		TokenPrefix:        "share-jovemail-tokoutlkd",
		ResourceType:       models.ShareResourceTypeRemoteConnection,
		RemoteConnectionID: &rc1.ID,
		AccessKeyHash:      "key-hash-4",
		ExpiresAt:          &future,
		AccessCount:        7,
		CreatedAt:          now.Add(-2 * time.Minute),
	})
	// 5) 已撤销且已过期外部邮箱分享（access_count=1，有 key）
	s5 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:            owner.ID,
		TokenPrefix:        "share-jovemail-tokgmaile",
		ResourceType:       models.ShareResourceTypeRemoteConnection,
		RemoteConnectionID: &rc2.ID,
		AccessKeyHash:      "key-hash-5",
		ExpiresAt:          &past,
		RevokedAt:          &revoked,
		AccessCount:        1,
		CreatedAt:          now.Add(-1 * time.Minute),
	})
	// 6) 软删除记录（不得出现在列表或 summary 统计中）
	sDeleted := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-deleted01",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &mb1.ID,
		AccessKeyHash: "key-hash-del",
		AccessCount:   99,
	})
	if err := db.Delete(&sDeleted).Error; err != nil {
		t.Fatal(err)
	}
	// 7) 他人记录（不得出现在列表或 summary 统计中）
	seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       other.ID,
		TokenPrefix:   "share-jovemail-other0001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &otherMB.ID,
		AccessKeyHash: "key-hash-other-1",
		AccessCount:   50,
	})
	seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:            other.ID,
		TokenPrefix:        "share-jovemail-other0002",
		ResourceType:       models.ShareResourceTypeRemoteConnection,
		RemoteConnectionID: &otherRC.ID,
		AccessKeyHash:      "key-hash-other-2",
		AccessCount:        50,
	})

	wantSummary := shareLinkSummaryDTO{
		Total:         5,
		Active:        2,
		Inactive:      3,
		TotalAccesses: 18,
		KeySet:        4,
	}

	router := testRouter(t, db)
	ownerHeaders := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	emptyHeaders := cookieHeaders(loginShareTestUser(t, router, emptyUser.Email).Result().Cookies())
	// shareLinkGroup 限流桶 burst=5，高频子用例按需使用新 router 避免单测自身触发 429。
	doList := func(path string, headers map[string]string) *httptest.ResponseRecorder {
		return perform(testRouter(t, db), http.MethodGet, path, nil, headers)
	}

	assertSummary := func(t *testing.T, got shareLinkSummaryDTO, want shareLinkSummaryDTO) {
		t.Helper()
		if got != want {
			t.Fatalf("summary = %+v, want %+v", got, want)
		}
	}

	// 空用户 summary 应全为 0
	emptyRes := doList("/api/share-links", emptyHeaders)
	if emptyRes.Code != http.StatusOK {
		t.Fatalf("empty user list = %d: %s", emptyRes.Code, emptyRes.Body.String())
	}
	emptyPage := decodeShareEnvelope[shareLinkListResponse](t, emptyRes.Body.Bytes()).Data
	if emptyPage.Total != 0 || len(emptyPage.Items) != 0 {
		t.Fatalf("empty user expected 0 items, got %+v", emptyPage)
	}
	assertSummary(t, emptyPage.Summary, shareLinkSummaryDTO{})

	// 分页遍历全量数据（per_page=2），验证无重复行且每页 summary 一致
	seenIDs := map[uint]bool{}
	for page := 1; page <= 3; page++ {
		res := doList("/api/share-links?per_page=2&page="+strconv.Itoa(page), ownerHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("page %d = %d: %s", page, res.Code, res.Body.String())
		}
		data := decodeShareEnvelope[shareLinkListResponse](t, res.Body.Bytes()).Data
		if data.Total != 5 || data.TotalPages != 3 {
			t.Fatalf("page %d pagination mismatch: %+v", page, data)
		}
		assertSummary(t, data.Summary, wantSummary)
		for _, item := range data.Items {
			if seenIDs[item.ID] {
				t.Fatalf("duplicate share link id %d across pages", item.ID)
			}
			seenIDs[item.ID] = true
		}
	}
	if len(seenIDs) != 5 {
		t.Fatalf("expected 5 distinct share links across pages, got %d", len(seenIDs))
	}

	// 跨页关键词搜索：域名邮箱、外部邮箱、token_prefix、mailbox_id、remote_connection_id、LIKE 特殊字符
	searchCases := []struct {
		name    string
		query   string
		wantIDs []uint
	}{
		{
			name:    "mailbox email case-insensitive trimmed",
			query:   "q=" + url.QueryEscape("  ALPHA-BOX@owner-enhanced.test  ") + "&per_page=1",
			wantIDs: []uint{s1.ID},
		},
		{
			name:    "remote connection address",
			query:   "q=" + url.QueryEscape("OUTLOOK-VIP@outlook.com") + "&per_page=1",
			wantIDs: []uint{s4.ID},
		},
		{
			name:    "token prefix",
			query:   "q=" + url.QueryEscape("TOKGMAILE") + "&per_page=1",
			wantIDs: []uint{s5.ID},
		},
		{
			name:    "positive integer mailbox_id",
			query:   "q=" + url.QueryEscape(strconv.FormatUint(uint64(mb1.ID), 10)) + "&per_page=1",
			wantIDs: []uint{s1.ID},
		},
		{
			name:    "positive integer remote_connection_id",
			query:   "q=" + url.QueryEscape(strconv.FormatUint(uint64(rc1.ID), 10)) + "&per_page=1",
			wantIDs: []uint{s4.ID},
		},
		{
			name:    "like percent wildcard escaped",
			query:   "q=" + url.QueryEscape("%"),
			wantIDs: []uint{s2.ID},
		},
		{
			name:    "like underscore wildcard escaped",
			query:   "q=" + url.QueryEscape("_99%"),
			wantIDs: []uint{s2.ID},
		},
		{
			name:    "other user's email never matched",
			query:   "q=" + url.QueryEscape(otherMB.Email),
			wantIDs: nil,
		},
		{
			name:    "soft-deleted link never matched",
			query:   "q=" + url.QueryEscape("deleted01"),
			wantIDs: nil,
		},
		{
			name:    "zero does not match resource ids",
			query:   "q=0",
			wantIDs: nil,
		},
		{
			name:    "negative number safely treated as text",
			query:   "q=-999999",
			wantIDs: nil,
		},
	}

	for _, tc := range searchCases {
		t.Run(tc.name, func(t *testing.T) {
			res := doList("/api/share-links?"+tc.query, ownerHeaders)
			if res.Code != http.StatusOK {
				t.Fatalf("status = %d: %s", res.Code, res.Body.String())
			}
			data := decodeShareEnvelope[shareLinkListResponse](t, res.Body.Bytes()).Data
			assertSummary(t, data.Summary, wantSummary)
			if data.Total != int64(len(tc.wantIDs)) {
				t.Fatalf("total = %d, want %d (items=%+v)", data.Total, len(tc.wantIDs), data.Items)
			}
			if len(tc.wantIDs) == 1 && (len(data.Items) != 1 || data.Items[0].ID != tc.wantIDs[0]) {
				t.Fatalf("items = %+v, want id %d", data.Items, tc.wantIDs[0])
			}
		})
	}

	// resource_type 筛选
	for _, tc := range []struct {
		param     string
		wantTotal int64
	}{
		{"", 5},
		{"all", 5},
		{"mailbox", 3},
		{"remote_connection", 2},
	} {
		path := "/api/share-links"
		if tc.param != "" {
			path += "?resource_type=" + url.QueryEscape(tc.param)
		}
		res := doList(path, ownerHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("resource_type=%q status=%d: %s", tc.param, res.Code, res.Body.String())
		}
		data := decodeShareEnvelope[shareLinkListResponse](t, res.Body.Bytes()).Data
		if data.Total != tc.wantTotal {
			t.Fatalf("resource_type=%q total=%d, want %d", tc.param, data.Total, tc.wantTotal)
		}
		assertSummary(t, data.Summary, wantSummary)
		if tc.param == "mailbox" || tc.param == "remote_connection" {
			for _, item := range data.Items {
				if item.ResourceType != tc.param {
					t.Fatalf("unexpected resource_type %q in filtered list", item.ResourceType)
				}
			}
		}
	}

	// status 筛选
	for _, tc := range []struct {
		param     string
		wantTotal int64
		wantIDs   map[uint]bool
	}{
		{"all", 5, nil},
		{"active", 2, map[uint]bool{s1.ID: true, s4.ID: true}},
		{"inactive", 3, map[uint]bool{s2.ID: true, s3.ID: true, s5.ID: true}},
	} {
		res := doList("/api/share-links?status="+tc.param, ownerHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("status=%q code=%d: %s", tc.param, res.Code, res.Body.String())
		}
		data := decodeShareEnvelope[shareLinkListResponse](t, res.Body.Bytes()).Data
		if data.Total != tc.wantTotal {
			t.Fatalf("status=%q total=%d, want %d", tc.param, data.Total, tc.wantTotal)
		}
		assertSummary(t, data.Summary, wantSummary)
		if tc.wantIDs != nil {
			for _, item := range data.Items {
				if !tc.wantIDs[item.ID] {
					t.Fatalf("status=%q returned unexpected link id %d", tc.param, item.ID)
				}
			}
		}
	}

	// 组合筛选 + 分页，summary 仍反映全量
	comboRes := doList("/api/share-links?resource_type=mailbox&status=inactive&per_page=1&page=2", ownerHeaders)
	if comboRes.Code != http.StatusOK {
		t.Fatalf("combo filter status=%d: %s", comboRes.Code, comboRes.Body.String())
	}
	comboData := decodeShareEnvelope[shareLinkListResponse](t, comboRes.Body.Bytes()).Data
	if comboData.Total != 2 || comboData.TotalPages != 2 || comboData.Page != 2 || len(comboData.Items) != 1 || comboData.Items[0].ID != s2.ID {
		t.Fatalf("combo filter mismatch: %+v", comboData)
	}
	assertSummary(t, comboData.Summary, wantSummary)

	// 非法 resource_type 与 status 返回 400
	for _, tc := range []struct {
		query     string
		wantError string
	}{
		{"resource_type=message", "invalid resource_type"},
		{"resource_type=unknown", "invalid resource_type"},
		{"status=revoked", "invalid status"},
		{"status=expired", "invalid status"},
		{"status=invalid", "invalid status"},
	} {
		res := doList("/api/share-links?"+tc.query, ownerHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("%s status=%d, want 400: %s", tc.query, res.Code, res.Body.String())
		}
		var errEnv struct {
			Success bool   `json:"success"`
			Error   string `json:"error"`
		}
		if err := json.Unmarshal(res.Body.Bytes(), &errEnv); err != nil {
			t.Fatal(err)
		}
		if errEnv.Success || errEnv.Error != tc.wantError {
			t.Fatalf("%s error=%q, want %q", tc.query, errEnv.Error, tc.wantError)
		}
	}
}

func TestBulkDeleteShareLinksByIDs(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "bulk-del-owner@example.test")
	other := createShareTestUser(t, db, "bulk-del-other@example.test")

	ownerDomain := createShareTestDomain(t, db, "bulk-owner.test", models.DomainModePrivate, &owner.ID)
	otherDomain := createShareTestDomain(t, db, "bulk-other.test", models.DomainModePrivate, &other.ID)

	ownerMB := createShareTestMailbox(t, db, owner, ownerDomain, "box@bulk-owner.test")
	otherMB := createShareTestMailbox(t, db, other, otherDomain, "box@bulk-other.test")

	s1 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-bulk00001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k1",
	})
	s2 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-bulk00002",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k2",
	})
	s3 := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-bulk00003",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k3",
	})
	otherLink := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       other.ID,
		TokenPrefix:   "share-jovemail-bulkother",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &otherMB.ID,
		AccessKeyHash: "k-other",
	})
	for _, link := range []models.ShareLink{s1, s2, s3, otherLink} {
		seedShareAccessLogForTest(t, db, link)
	}

	router := testRouter(t, db)
	ownerHeaders := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	doBulkDelete := func(body any, headers map[string]string) *httptest.ResponseRecorder {
		return perform(testRouter(t, db), http.MethodPost, "/api/share-links/bulk-delete", body, headers)
	}

	// 仅 API Key 访问必须返回 401
	_, plainKey, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "bulk-share-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	apiKeyRes := doBulkDelete(map[string]any{
		"ids": []uint{s1.ID},
	}, map[string]string{"X-API-Key": plainKey})
	if apiKeyRes.Code != http.StatusUnauthorized {
		t.Fatalf("api-key bulk delete = %d, want 401: %s", apiKeyRes.Code, apiKeyRes.Body.String())
	}

	// 空 ids / 仅 0 返回 400 ids required
	for _, body := range []map[string]any{
		{},
		{"ids": []uint{}},
		{"ids": []uint{0, 0}},
	} {
		res := doBulkDelete(body, ownerHeaders)
		if res.Code != http.StatusBadRequest || !strings.Contains(res.Body.String(), "ids required") {
			t.Fatalf("body=%v expected 400 ids required, got %d: %s", body, res.Code, res.Body.String())
		}
	}

	// 去重后超过 100 条返回 400
	tooMany := make([]uint, 101)
	for i := range tooMany {
		tooMany[i] = uint(i + 1)
	}
	overLimitRes := doBulkDelete(map[string]any{
		"ids": tooMany,
	}, ownerHeaders)
	if overLimitRes.Code != http.StatusBadRequest || !strings.Contains(overLimitRes.Body.String(), "ids exceed max bulk size of 100") {
		t.Fatalf("over limit expected 400, got %d: %s", overLimitRes.Code, overLimitRes.Body.String())
	}

	// 仅传他人 ID 静默忽略并返回 deleted=0
	otherOnlyRes := doBulkDelete(map[string]any{
		"ids": []uint{otherLink.ID},
	}, ownerHeaders)
	if otherOnlyRes.Code != http.StatusOK {
		t.Fatalf("other-only bulk delete = %d: %s", otherOnlyRes.Code, otherOnlyRes.Body.String())
	}
	otherOnlyData := decodeShareEnvelope[bulkDeleteShareLinksResponse](t, otherOnlyRes.Body.Bytes()).Data
	if otherOnlyData.Deleted != 0 {
		t.Fatalf("other-only deleted = %d, want 0", otherOnlyData.Deleted)
	}

	// 传入含重复项（原始长度 120、去重后 3 个）及跨用户 ID，仅删本人拥有的 2 条并级联删日志
	mixedIDs := make([]uint, 0, 120)
	for i := 0; i < 40; i++ {
		mixedIDs = append(mixedIDs, s1.ID, s2.ID, otherLink.ID)
	}
	res := doBulkDelete(map[string]any{
		"ids": mixedIDs,
	}, ownerHeaders)
	if res.Code != http.StatusOK {
		t.Fatalf("bulk delete by ids = %d: %s", res.Code, res.Body.String())
	}
	delData := decodeShareEnvelope[bulkDeleteShareLinksResponse](t, res.Body.Bytes()).Data
	if delData.Deleted != 2 {
		t.Fatalf("deleted = %d, want 2", delData.Deleted)
	}

	// 验证 s1/s2 及其日志已删除，s3 与 otherLink 及其日志完好
	for _, removedID := range []uint{s1.ID, s2.ID} {
		var linkCount, logCount int64
		if err := db.Model(&models.ShareLink{}).Where("id = ?", removedID).Count(&linkCount).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&models.ShareLinkAccessLog{}).Where("share_link_id = ?", removedID).Count(&logCount).Error; err != nil {
			t.Fatal(err)
		}
		if linkCount != 0 || logCount != 0 {
			t.Fatalf("link %d not cleaned: linkCount=%d logCount=%d", removedID, linkCount, logCount)
		}
	}
	for _, keptID := range []uint{s3.ID, otherLink.ID} {
		var linkCount, logCount int64
		if err := db.Model(&models.ShareLink{}).Where("id = ?", keptID).Count(&linkCount).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&models.ShareLinkAccessLog{}).Where("share_link_id = ?", keptID).Count(&logCount).Error; err != nil {
			t.Fatal(err)
		}
		if linkCount != 1 || logCount != 1 {
			t.Fatalf("link %d should remain intact: linkCount=%d logCount=%d", keptID, linkCount, logCount)
		}
	}

	// 验证审计日志记录
	var auditLog models.AuditLog
	if err := db.First(&auditLog, "action = ?", "share_link.bulk_delete").Error; err != nil {
		t.Fatalf("missing bulk delete audit log: %v", err)
	}
	if auditLog.Actor != owner.Email || auditLog.Category != auditCategorySecurity || auditLog.Severity != auditSeverityWarning || auditLog.TargetType != "share_link" {
		t.Fatalf("unexpected bulk delete audit log: %+v", auditLog)
	}
	if !strings.Contains(auditLog.Metadata, "deleted=2") {
		t.Fatalf("audit metadata missing deleted count: %+v", auditLog)
	}
}

func TestBulkDeleteShareLinksInactiveOnly(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "bulk-inactive-owner@example.test")
	other := createShareTestUser(t, db, "bulk-inactive-other@example.test")

	ownerDomain := createShareTestDomain(t, db, "inactive-owner.test", models.DomainModePrivate, &owner.ID)
	otherDomain := createShareTestDomain(t, db, "inactive-other.test", models.DomainModePrivate, &other.ID)

	ownerMB := createShareTestMailbox(t, db, owner, ownerDomain, "box@inactive-owner.test")
	otherMB := createShareTestMailbox(t, db, other, otherDomain, "box@inactive-other.test")

	now := time.Now()
	future := now.Add(2 * time.Hour)
	past := now.Add(-1 * time.Hour)
	revoked := now.Add(-30 * time.Minute)

	activeNever := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-act000001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k1",
	})
	activeFuture := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-act000002",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k2",
		ExpiresAt:     &future,
	})
	expiredLink := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-exp000001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k3",
		ExpiresAt:     &past,
	})
	revokedLink := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-rev000001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k4",
		RevokedAt:     &revoked,
	})
	revokedAndExpired := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-both00001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "k5",
		ExpiresAt:     &past,
		RevokedAt:     &revoked,
	})
	otherExpired := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       other.ID,
		TokenPrefix:   "share-jovemail-oth000001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &otherMB.ID,
		AccessKeyHash: "k6",
		ExpiresAt:     &past,
	})

	for _, link := range []models.ShareLink{activeNever, activeFuture, expiredLink, revokedLink, revokedAndExpired, otherExpired} {
		seedShareAccessLogForTest(t, db, link)
	}

	router := testRouter(t, db)
	ownerHeaders := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())

	// 第一次清理：仅删当前用户的 3 条已失效链接及访问日志
	firstRes := perform(router, http.MethodPost, "/api/share-links/bulk-delete", map[string]any{
		"inactive_only": true,
	}, ownerHeaders)
	if firstRes.Code != http.StatusOK {
		t.Fatalf("inactive_only first call = %d: %s", firstRes.Code, firstRes.Body.String())
	}
	firstData := decodeShareEnvelope[bulkDeleteShareLinksResponse](t, firstRes.Body.Bytes()).Data
	if firstData.Deleted != 3 {
		t.Fatalf("inactive_only deleted = %d, want 3", firstData.Deleted)
	}

	for _, removedID := range []uint{expiredLink.ID, revokedLink.ID, revokedAndExpired.ID} {
		var linkCount, logCount int64
		if err := db.Model(&models.ShareLink{}).Where("id = ?", removedID).Count(&linkCount).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&models.ShareLinkAccessLog{}).Where("share_link_id = ?", removedID).Count(&logCount).Error; err != nil {
			t.Fatal(err)
		}
		if linkCount != 0 || logCount != 0 {
			t.Fatalf("inactive link %d not cleaned: linkCount=%d logCount=%d", removedID, linkCount, logCount)
		}
	}
	for _, keptID := range []uint{activeNever.ID, activeFuture.ID, otherExpired.ID} {
		var linkCount, logCount int64
		if err := db.Model(&models.ShareLink{}).Where("id = ?", keptID).Count(&linkCount).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&models.ShareLinkAccessLog{}).Where("share_link_id = ?", keptID).Count(&logCount).Error; err != nil {
			t.Fatal(err)
		}
		if linkCount != 1 || logCount != 1 {
			t.Fatalf("link %d must remain intact: linkCount=%d logCount=%d", keptID, linkCount, logCount)
		}
	}

	var auditLog models.AuditLog
	if err := db.First(&auditLog, "action = ?", "share_link.bulk_delete").Error; err != nil {
		t.Fatalf("missing inactive_only bulk delete audit log: %v", err)
	}
	if auditLog.Actor != owner.Email || !strings.Contains(auditLog.Metadata, "mode=inactive_only") || !strings.Contains(auditLog.Metadata, "deleted=3") {
		t.Fatalf("unexpected inactive_only audit log: %+v", auditLog)
	}

	// 第二次清理：已无失效链接，返回 200 {"deleted": 0} 且不误删生效链接
	secondRes := perform(router, http.MethodPost, "/api/share-links/bulk-delete", map[string]any{
		"inactive_only": true,
	}, ownerHeaders)
	if secondRes.Code != http.StatusOK {
		t.Fatalf("inactive_only second call = %d: %s", secondRes.Code, secondRes.Body.String())
	}
	secondData := decodeShareEnvelope[bulkDeleteShareLinksResponse](t, secondRes.Body.Bytes()).Data
	if secondData.Deleted != 0 {
		t.Fatalf("second inactive_only deleted = %d, want 0", secondData.Deleted)
	}
}

func assertShortShareAccessKey(t *testing.T, key string) {
	t.Helper()
	if len(key) != shareAccessKeyLength {
		t.Fatalf("access_key %q len = %d, want %d", key, len(key), shareAccessKeyLength)
	}
	for i := 0; i < len(key); i++ {
		if !strings.ContainsRune(shareAccessKeyAlphabet, rune(key[i])) {
			t.Fatalf("access_key %q contains disallowed char %q", key, key[i])
		}
	}
}

func newProdShareTestRouter(t *testing.T, db *gorm.DB, withCipher bool) http.Handler {
	t.Helper()
	cfg := config.Config{
		DevMode:               false,
		PublicBaseURL:         "https://share.example.test",
		ExpectedMX:            "mail.example.com",
		MailHostname:          "mail.example.com",
		InboxTokenSecret:      "test-secret",
		SessionSecret:         "test-session",
		APIKeyDefaultDailyCap: 200000,
		WebhooksEnabled:       true,
		FrontendDist:          t.TempDir(),
		DatabaseDriver:        "sqlite",
		DatabaseURL:           ":memory:",
	}
	if err := db.Model(&models.User{}).Where("email_verified = ?", false).Update("email_verified", true).Error; err != nil {
		t.Fatal(err)
	}
	handler := &Handler{
		Config:     cfg,
		DB:         db,
		Resolver:   domain.Resolver{DB: db},
		DNSChecker: domain.DNSChecker{DB: db, Config: cfg},
		APIKeys:    auth.APIKeyService{DB: db},
		Sessions:   auth.NewSessionService(cfg.SessionSecret, db),
		Hub:        events.NewHub(),
		Mailer:     noopMailer{},
	}
	if withCipher {
		ciph, err := secret.New("share-links-prod-aes-gcm-key-0123456789")
		if err != nil {
			t.Fatal(err)
		}
		handler.Secrets = ciph
	}
	handler.SetCalendar(localday.SystemLocal())
	return NewRouter(handler)
}

func TestShareAccessKeyShortFormatAndAlphabet(t *testing.T) {
	seen := make(map[string]struct{}, 100)
	for i := 0; i < 100; i++ {
		plain, hash, err := newShareAccessKey()
		if err != nil {
			t.Fatalf("newShareAccessKey iter %d failed: %v", i, err)
		}
		assertShortShareAccessKey(t, plain)
		for _, ambiguous := range []string{"0", "O", "1", "I"} {
			if strings.Contains(plain, ambiguous) {
				t.Fatalf("access key %q contains ambiguous char %q", plain, ambiguous)
			}
		}
		if hash == "" || hash == plain || !auth.VerifySecret(hash, plain) {
			t.Fatalf("access key hash verification failed for %q", plain)
		}
		seen[plain] = struct{}{}
	}
	if len(seen) < 95 {
		t.Fatalf("expected high entropy short keys, got %d unique out of 100", len(seen))
	}
}

func TestShareLinkAccessKeyModesNoteAndKeylessPublicRead(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "modes-owner@example.test")
	dom := createShareTestDomain(t, db, "modes.test", models.DomainModePrivate, &owner.ID)
	mb := createShareTestMailbox(t, db, owner, dom, "inbox@modes.test")
	msg := createShareTestMessage(t, db, "modes-msg-1", mb.Email, dom, false)

	conn := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "microsoft_graph",
		Address:      "remote-keyless@outlook.com",
		DisplayName:  "Keyless Outlook",
		Status:       "active",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:remote-secret",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := owner.ID
	remoteMsg := models.Message{
		ID:                 "modes-remote-msg-1",
		OwnerID:            &ownerID,
		RemoteConnectionID: &conn.ID,
		Recipient:          conn.Address,
		RecipientLocal:     "remote-keyless",
		RecipientDomain:    "outlook.com",
		RootDomain:         "outlook.com",
		FromAddress:        "sender@remote.test",
		Subject:            "Remote keyless subject",
		TextContent:        "Remote code 778899",
		ExpiresAt:          time.Now().Add(24 * time.Hour),
	}
	if err := db.Create(&remoteMsg).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	doReq := func(method, path string, body any, hdrs map[string]string) *httptest.ResponseRecorder {
		return perform(testRouter(t, db), method, path, body, hdrs)
	}

	// 1) auto 模式（及省略模式）：生成 8 位无歧义短码 + 备注裁剪
	note100 := strings.Repeat("备", 100)
	autoRes := doReq(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id": mb.ID,
		"note":       "  " + note100 + "  ",
	}, headers)
	if autoRes.Code != http.StatusCreated {
		t.Fatalf("auto create = %d: %s", autoRes.Code, autoRes.Body.String())
	}
	autoCreated := decodeShareEnvelope[shareLinkResponseDTO](t, autoRes.Body.Bytes()).Data
	assertShortShareAccessKey(t, autoCreated.AccessKey)
	if !autoCreated.KeySet || !autoCreated.CanCopy || autoCreated.Note != note100 || autoCreated.AccessURL == "" {
		t.Fatalf("unexpected auto share: %+v", autoCreated)
	}

	// 2) 非法模式、非法 custom 提取码、超长备注校验
	badCases := []struct {
		name      string
		body      map[string]any
		wantError string
	}{
		{
			name:      "invalid mode",
			body:      map[string]any{"mailbox_id": mb.ID, "access_key_mode": "pin"},
			wantError: "invalid access_key_mode",
		},
		{
			name:      "custom too short",
			body:      map[string]any{"mailbox_id": mb.ID, "access_key_mode": "custom", "access_key": "abc"},
			wantError: "access_key must be 4 to 32 non-whitespace characters",
		},
		{
			name:      "custom too long",
			body:      map[string]any{"mailbox_id": mb.ID, "access_key_mode": "custom", "access_key": strings.Repeat("a", 33)},
			wantError: "access_key must be 4 to 32 non-whitespace characters",
		},
		{
			name:      "custom contains space",
			body:      map[string]any{"mailbox_id": mb.ID, "access_key_mode": "custom", "access_key": "TEAM 2026"},
			wantError: "access_key must be 4 to 32 non-whitespace characters",
		},
		{
			name:      "custom contains control char",
			body:      map[string]any{"mailbox_id": mb.ID, "access_key_mode": "custom", "access_key": "TEAM\n2026"},
			wantError: "access_key must be 4 to 32 non-whitespace characters",
		},
		{
			name:      "note too long",
			body:      map[string]any{"mailbox_id": mb.ID, "note": strings.Repeat("备", 101)},
			wantError: "note must be at most 100 characters",
		},
	}
	for _, tc := range badCases {
		res := doReq(http.MethodPost, "/api/share-links", tc.body, headers)
		if res.Code != http.StatusBadRequest || !strings.Contains(res.Body.String(), tc.wantError) {
			t.Fatalf("%s: status=%d body=%s want=%q", tc.name, res.Code, res.Body.String(), tc.wantError)
		}
	}

	// 3) custom 模式（含首尾空格自动 trim 与非 ASCII 字符按 rune 计数）
	customRes := doReq(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id":      mb.ID,
		"access_key_mode": "custom",
		"access_key":      "  测试密钥99  ",
		"note":            "自定义提取码链接",
	}, headers)
	if customRes.Code != http.StatusCreated {
		t.Fatalf("custom create = %d: %s", customRes.Code, customRes.Body.String())
	}
	customCreated := decodeShareEnvelope[shareLinkResponseDTO](t, customRes.Body.Bytes()).Data
	if !customCreated.KeySet || customCreated.AccessKey != "测试密钥99" || utf8.RuneCountInString(customCreated.AccessKey) != 6 || customCreated.AccessURL == "" {
		t.Fatalf("unexpected custom share: %+v", customCreated)
	}
	wrongCustom := doReq(http.MethodGet, "/api/shared/"+customCreated.Token+"?key=wrong", nil, nil)
	if wrongCustom.Code != http.StatusUnauthorized {
		t.Fatalf("custom wrong key = %d", wrongCustom.Code)
	}
	okCustom := doReq(http.MethodGet, "/api/shared/"+customCreated.Token+"?key="+url.QueryEscape("测试密钥99"), nil, nil)
	if okCustom.Code != http.StatusOK {
		t.Fatalf("custom valid key = %d: %s", okCustom.Code, okCustom.Body.String())
	}

	// 4) 首方邮箱 none 免提取码模式
	mbNoneRes := doReq(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id":      mb.ID,
		"access_key_mode": "none",
		"note":            "首方免密",
	}, headers)
	if mbNoneRes.Code != http.StatusCreated {
		t.Fatalf("mailbox none create = %d: %s", mbNoneRes.Code, mbNoneRes.Body.String())
	}
	mbNone := decodeShareEnvelope[shareLinkResponseDTO](t, mbNoneRes.Body.Bytes()).Data
	if mbNone.KeySet || mbNone.AccessKey != "" || mbNone.AccessURL != "" || mbNone.ShareURL == "" || !mbNone.CanCopy {
		t.Fatalf("unexpected mailbox none share: %+v", mbNone)
	}
	// 无 key 直读元数据、邮件列表、单封详情
	mbMetaRes := doReq(http.MethodGet, "/api/shared/"+mbNone.Token, nil, nil)
	if mbMetaRes.Code != http.StatusOK {
		t.Fatalf("mailbox none metadata = %d: %s", mbMetaRes.Code, mbMetaRes.Body.String())
	}
	mbMeta := decodeShareEnvelope[publicSharedMailboxDTO](t, mbMetaRes.Body.Bytes()).Data
	if mbMeta.Mailbox.Email != mb.Email {
		t.Fatalf("mailbox none metadata mismatch: %+v", mbMeta)
	}
	mbListRes := doReq(http.MethodGet, "/api/shared/"+mbNone.Token+"/messages", nil, nil)
	if mbListRes.Code != http.StatusOK || !strings.Contains(mbListRes.Body.String(), msg.ID) {
		t.Fatalf("mailbox none messages = %d: %s", mbListRes.Code, mbListRes.Body.String())
	}
	mbDetailRes := doReq(http.MethodGet, "/api/shared/"+mbNone.Token+"/messages/"+msg.ID, nil, nil)
	if mbDetailRes.Code != http.StatusOK || !strings.Contains(mbDetailRes.Body.String(), "hello from shared mailbox") {
		t.Fatalf("mailbox none detail = %d: %s", mbDetailRes.Code, mbDetailRes.Body.String())
	}

	// rotate-token 对免提取码链接应保持免提取码（不意外加锁）
	rotNoneRes := doReq(http.MethodPost, "/api/share-links/"+uintPath(mbNone.ID)+"/rotate-token", nil, headers)
	if rotNoneRes.Code != http.StatusOK {
		t.Fatalf("rotate none token = %d: %s", rotNoneRes.Code, rotNoneRes.Body.String())
	}
	rotNone := decodeShareEnvelope[shareLinkResponseDTO](t, rotNoneRes.Body.Bytes()).Data
	if rotNone.KeySet || rotNone.AccessKey != "" || rotNone.AccessURL != "" || rotNone.Token == "" || rotNone.Token == mbNone.Token {
		t.Fatalf("rotate-token unexpectedly locked keyless link: %+v", rotNone)
	}
	if check := doReq(http.MethodGet, "/api/shared/"+rotNone.Token, nil, nil); check.Code != http.StatusOK {
		t.Fatalf("rotated keyless token should remain keyless, got %d: %s", check.Code, check.Body.String())
	}

	// rotate-token 对有提取码链接应同步生成 8 位短提取码；rotate-key 也应生成 8 位短码
	rotKeyedRes := doReq(http.MethodPost, "/api/share-links/"+uintPath(autoCreated.ID)+"/rotate-token", nil, headers)
	if rotKeyedRes.Code != http.StatusOK {
		t.Fatalf("rotate keyed token = %d: %s", rotKeyedRes.Code, rotKeyedRes.Body.String())
	}
	rotKeyed := decodeShareEnvelope[shareLinkResponseDTO](t, rotKeyedRes.Body.Bytes()).Data
	assertShortShareAccessKey(t, rotKeyed.AccessKey)
	if rotKeyed.AccessKey == autoCreated.AccessKey || rotKeyed.AccessURL == "" {
		t.Fatalf("rotate keyed token did not rotate short key: %+v", rotKeyed)
	}
	rotOnlyKeyRes := doReq(http.MethodPost, "/api/share-links/"+uintPath(autoCreated.ID)+"/rotate-key", nil, headers)
	if rotOnlyKeyRes.Code != http.StatusOK {
		t.Fatalf("rotate key = %d: %s", rotOnlyKeyRes.Code, rotOnlyKeyRes.Body.String())
	}
	rotOnlyKey := decodeShareEnvelope[shareLinkResponseDTO](t, rotOnlyKeyRes.Body.Bytes()).Data
	assertShortShareAccessKey(t, rotOnlyKey.AccessKey)
	if rotOnlyKey.AccessKey == rotKeyed.AccessKey {
		t.Fatalf("rotate-key returned duplicate key: %q", rotOnlyKey.AccessKey)
	}

	// 5) 远程外部邮箱 none 免提取码模式
	rcNoneRes := doReq(http.MethodPost, "/api/share-links", map[string]any{
		"resource_type":        models.ShareResourceTypeRemoteConnection,
		"remote_connection_id": conn.ID,
		"access_key_mode":      "none",
		"note":                 "外部免密",
	}, headers)
	if rcNoneRes.Code != http.StatusCreated {
		t.Fatalf("remote none create = %d: %s", rcNoneRes.Code, rcNoneRes.Body.String())
	}
	assertNoSecretLeak(t, rcNoneRes.Body.String())
	rcNone := decodeShareEnvelope[shareLinkResponseDTO](t, rcNoneRes.Body.Bytes()).Data
	if rcNone.KeySet || rcNone.AccessKey != "" || rcNone.AccessURL != "" || rcNone.ShareURL == "" || !rcNone.CanCopy {
		t.Fatalf("unexpected remote none share: %+v", rcNone)
	}
	rcMetaRes := doReq(http.MethodGet, "/api/shared/"+rcNone.Token, nil, nil)
	if rcMetaRes.Code != http.StatusOK || !strings.Contains(rcMetaRes.Body.String(), conn.Address) {
		t.Fatalf("remote none metadata = %d: %s", rcMetaRes.Code, rcMetaRes.Body.String())
	}
	assertNoSecretLeak(t, rcMetaRes.Body.String())
	rcMsgsRes := doReq(http.MethodGet, "/api/shared/"+rcNone.Token+"/messages", nil, nil)
	if rcMsgsRes.Code != http.StatusOK || !strings.Contains(rcMsgsRes.Body.String(), remoteMsg.ID) {
		t.Fatalf("remote none messages = %d: %s", rcMsgsRes.Code, rcMsgsRes.Body.String())
	}
	rcDetailRes := doReq(http.MethodGet, "/api/shared/"+rcNone.Token+"/messages/"+remoteMsg.ID, nil, nil)
	if rcDetailRes.Code != http.StatusOK || !strings.Contains(rcDetailRes.Body.String(), "778899") {
		t.Fatalf("remote none detail = %d: %s", rcDetailRes.Code, rcDetailRes.Body.String())
	}
	var rcStored models.ShareLink
	if err := db.First(&rcStored, rcNone.ID).Error; err != nil {
		t.Fatal(err)
	}
	if rcStored.AccessCount != 3 {
		t.Fatalf("remote none access_count = %d, want 3", rcStored.AccessCount)
	}
}

func TestShareLinkPatchNoteExpiresAndAccessKeyMode(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "patch-owner@example.test")
	var admin models.User
	if err := db.First(&admin, "role = ?", models.UserRoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	dom := createShareTestDomain(t, db, "patch-share.test", models.DomainModePrivate, &owner.ID)
	mb := createShareTestMailbox(t, db, owner, dom, "patch@patch-share.test")

	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	adminHeaders := cookieHeaders(loginShareTestUser(t, router, admin.Email).Result().Cookies())
	doReq := func(method, path string, body any, hdrs map[string]string) *httptest.ResponseRecorder {
		return perform(testRouter(t, db), method, path, body, hdrs)
	}

	createRes := doReq(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id": mb.ID,
		"note":       "初始备注_50%",
	}, headers)
	if createRes.Code != http.StatusCreated {
		t.Fatalf("create = %d: %s", createRes.Code, createRes.Body.String())
	}
	link := decodeShareEnvelope[shareLinkResponseDTO](t, createRes.Body.Bytes()).Data

	// 按备注跨页搜索（含大小写与 LIKE 通配符转义）以及管理员侧按备注搜索且保持脱敏
	searchRes := doReq(http.MethodGet, "/api/share-links?q="+url.QueryEscape("_50%")+"&per_page=1&page=1", nil, headers)
	if searchRes.Code != http.StatusOK {
		t.Fatalf("note search = %d: %s", searchRes.Code, searchRes.Body.String())
	}
	searchPage := decodeShareEnvelope[shareLinkListResponse](t, searchRes.Body.Bytes()).Data
	if searchPage.Total != 1 || len(searchPage.Items) != 1 || searchPage.Items[0].Note != "初始备注_50%" {
		t.Fatalf("note search mismatch: %+v", searchPage)
	}
	// 管理员治理视图遵守 Q7 隐私边界：不按备注明文搜索，但可按前缀/目标邮箱搜索并保持脱敏。
	adminNoteRes := doReq(http.MethodGet, "/api/admin/share-links?q="+url.QueryEscape("初始备注"), nil, adminHeaders)
	if adminNoteRes.Code != http.StatusOK {
		t.Fatalf("admin note search = %d: %s", adminNoteRes.Code, adminNoteRes.Body.String())
	}
	assertAdminShareLinkResponseRedacted(t, adminNoteRes.Body.Bytes())
	adminNotePage := decodeShareEnvelope[paginatedResponse[adminShareLinkResponseDTO]](t, adminNoteRes.Body.Bytes()).Data
	if adminNotePage.Total != 0 {
		t.Fatalf("admin search must not match note text: %+v", adminNotePage)
	}
	adminSearchRes := doReq(http.MethodGet, "/api/admin/share-links?q="+url.QueryEscape(link.TokenPrefix), nil, adminHeaders)
	if adminSearchRes.Code != http.StatusOK {
		t.Fatalf("admin prefix search = %d: %s", adminSearchRes.Code, adminSearchRes.Body.String())
	}
	assertAdminShareLinkResponseRedacted(t, adminSearchRes.Body.Bytes())
	adminPage := decodeShareEnvelope[paginatedResponse[adminShareLinkResponseDTO]](t, adminSearchRes.Body.Bytes()).Data
	if adminPage.Total != 1 || adminPage.Items[0].Note != "初始备注_50%" {
		t.Fatalf("admin prefix search mismatch: %+v", adminPage)
	}

	// 仅改备注与过期时间，不改动提取码也不回显明文 token/access_key/url
	future := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)
	patchMetaRes := doReq(http.MethodPatch, "/api/share-links/"+uintPath(link.ID), map[string]any{
		"note":       "  合作方A  ",
		"expires_at": future,
	}, headers)
	if patchMetaRes.Code != http.StatusOK {
		t.Fatalf("patch meta = %d: %s", patchMetaRes.Code, patchMetaRes.Body.String())
	}
	patchMeta := decodeShareEnvelope[shareLinkResponseDTO](t, patchMetaRes.Body.Bytes()).Data
	if patchMeta.Note != "合作方A" || patchMeta.ExpiresAt == nil || !patchMeta.KeySet || patchMeta.Token != "" || patchMeta.AccessKey != "" || patchMeta.ShareURL != "" || patchMeta.AccessURL != "" {
		t.Fatalf("patch meta unexpected response: %+v", patchMeta)
	}

	// 切换为 custom 提取码：返回新 access_key，不返回 token/share_url/access_url；旧码失效、新码生效、reveal 同步更新
	patchCustomRes := doReq(http.MethodPatch, "/api/share-links/"+uintPath(link.ID), map[string]any{
		"access_key_mode": "custom",
		"access_key":      "TEAM2026",
	}, headers)
	if patchCustomRes.Code != http.StatusOK {
		t.Fatalf("patch custom = %d: %s", patchCustomRes.Code, patchCustomRes.Body.String())
	}
	patchCustom := decodeShareEnvelope[shareLinkResponseDTO](t, patchCustomRes.Body.Bytes()).Data
	if !patchCustom.KeySet || patchCustom.AccessKey != "TEAM2026" || patchCustom.Token != "" || patchCustom.ShareURL != "" || patchCustom.AccessURL != "" {
		t.Fatalf("patch custom unexpected response: %+v", patchCustom)
	}
	if oldCheck := doReq(http.MethodGet, "/api/shared/"+link.Token+"?key="+url.QueryEscape(link.AccessKey), nil, nil); oldCheck.Code != http.StatusUnauthorized {
		t.Fatalf("old key should be rejected after patch, got %d", oldCheck.Code)
	}
	if newCheck := doReq(http.MethodGet, "/api/shared/"+link.Token+"?key=TEAM2026", nil, nil); newCheck.Code != http.StatusOK {
		t.Fatalf("new custom key should unlock, got %d: %s", newCheck.Code, newCheck.Body.String())
	}

	// 切换为 auto 提取码：生成新 8 位短码
	patchAutoRes := doReq(http.MethodPatch, "/api/share-links/"+uintPath(link.ID), map[string]any{
		"access_key_mode": "auto",
	}, headers)
	if patchAutoRes.Code != http.StatusOK {
		t.Fatalf("patch auto = %d: %s", patchAutoRes.Code, patchAutoRes.Body.String())
	}
	patchAuto := decodeShareEnvelope[shareLinkResponseDTO](t, patchAutoRes.Body.Bytes()).Data
	assertShortShareAccessKey(t, patchAuto.AccessKey)
	if !patchAuto.KeySet || patchAuto.Token != "" || patchAuto.ShareURL != "" {
		t.Fatalf("patch auto unexpected response: %+v", patchAuto)
	}

	// 切换为 none 免提取码 + 清空备注 + 清除过期时间（变永久）
	patchNoneRes := doReq(http.MethodPatch, "/api/share-links/"+uintPath(link.ID), map[string]any{
		"note":            "",
		"expires_at":      "",
		"access_key_mode": "none",
	}, headers)
	if patchNoneRes.Code != http.StatusOK {
		t.Fatalf("patch none = %d: %s", patchNoneRes.Code, patchNoneRes.Body.String())
	}
	patchNone := decodeShareEnvelope[shareLinkResponseDTO](t, patchNoneRes.Body.Bytes()).Data
	if patchNone.KeySet || patchNone.AccessKey != "" || patchNone.Note != "" || patchNone.ExpiresAt != nil || !patchNone.CanCopy {
		t.Fatalf("patch none unexpected response: %+v", patchNone)
	}
	if noneRead := doReq(http.MethodGet, "/api/shared/"+link.Token, nil, nil); noneRead.Code != http.StatusOK {
		t.Fatalf("patched none link should open without key, got %d: %s", noneRead.Code, noneRead.Body.String())
	}

	// reveal 验证切换 none 后仍可恢复且无 access_key / access_url
	revRes := doReq(http.MethodPost, "/api/share-links/reveal", map[string]any{"ids": []uint{link.ID}}, headers)
	if revRes.Code != http.StatusOK {
		t.Fatalf("reveal after patch none = %d: %s", revRes.Code, revRes.Body.String())
	}
	rev := decodeShareEnvelope[revealShareLinksResponse](t, revRes.Body.Bytes()).Data
	if len(rev.Items) != 1 || !rev.Items[0].Recoverable || rev.Items[0].KeySet || rev.Items[0].AccessKey != "" || rev.Items[0].AccessURL != "" || !strings.Contains(rev.Items[0].ShareURL, link.Token) {
		t.Fatalf("unexpected reveal after patch none: %+v", rev)
	}

	// PATCH 校验异常参数
	if badNote := doReq(http.MethodPatch, "/api/share-links/"+uintPath(link.ID), map[string]any{"note": strings.Repeat("x", 101)}, headers); badNote.Code != http.StatusBadRequest {
		t.Fatalf("patch overlong note = %d, want 400", badNote.Code)
	}
	if badMode := doReq(http.MethodPatch, "/api/share-links/"+uintPath(link.ID), map[string]any{"access_key_mode": "unknown"}, headers); badMode.Code != http.StatusBadRequest {
		t.Fatalf("patch invalid mode = %d, want 400", badMode.Code)
	}
	if badKey := doReq(http.MethodPatch, "/api/share-links/"+uintPath(link.ID), map[string]any{"access_key_mode": "custom", "access_key": "a b c"}, headers); badKey.Code != http.StatusBadRequest {
		t.Fatalf("patch invalid custom key = %d, want 400", badKey.Code)
	}
}

func TestBulkCreateShareLinksMailboxesRemoteQuotaAndIsolation(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, "share-bulk-plan", `{"share_links":10}`)
	owner := quotaEnforcementUser(t, db, "bulk-create-owner@example.test", &plan, models.UserRoleUser)
	other := quotaEnforcementUser(t, db, "bulk-create-other@example.test", &plan, models.UserRoleUser)

	ownerDom := createShareTestDomain(t, db, "bulk-create-owner.test", models.DomainModePrivate, &owner.ID)
	otherDom := createShareTestDomain(t, db, "bulk-create-other.test", models.DomainModePrivate, &other.ID)
	mb1 := createShareTestMailbox(t, db, owner, ownerDom, "m1@bulk-create-owner.test")
	mb2 := createShareTestMailbox(t, db, owner, ownerDom, "m2@bulk-create-owner.test")
	mb3 := createShareTestMailbox(t, db, owner, ownerDom, "m3@bulk-create-owner.test")
	otherMB := createShareTestMailbox(t, db, other, otherDom, "other@bulk-create-other.test")

	selfRC1 := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "microsoft_graph",
		Address:      "self1@outlook.com",
		Status:       "active",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:self1-secret",
	}
	selfRC2 := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "gmail_imap",
		Address:      "self2@gmail.com",
		Status:       "active",
		SecretKind:   "app_password",
		SecretCipher: "enc:self2-secret",
	}
	pool := models.RemotePool{
		Name:    "bulk-share-test-pool",
		Family:  "outlook",
		Enabled: true,
	}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	poolRC := models.RemoteConnection{
		OwnerID:          other.ID,
		ProviderKind:     "microsoft_graph",
		Address:          "pool-assigned@outlook.com",
		Status:           "active",
		SecretKind:       "oauth_refresh",
		SecretCipher:     "enc:pool-secret",
		AccessMode:       models.RemoteAccessModePool,
		PoolID:           &pool.ID,
		InventoryStatus:  models.RemotePoolInventoryAssigned,
		AccessGeneration: 1,
	}
	otherRC := models.RemoteConnection{
		OwnerID:      other.ID,
		ProviderKind: "gmail_imap",
		Address:      "other-self@gmail.com",
		Status:       "active",
		SecretKind:   "app_password",
		SecretCipher: "enc:other-secret",
	}
	for _, rc := range []*models.RemoteConnection{&selfRC1, &selfRC2, &poolRC, &otherRC} {
		if err := db.Create(rc).Error; err != nil {
			t.Fatal(err)
		}
	}
	poolExpires := time.Now().Add(24 * time.Hour)
	if err := db.Create(&models.RemotePoolAssignment{
		PoolID:             pool.ID,
		RemoteConnectionID: poolRC.ID,
		UserID:             owner.ID,
		Generation:         1,
		Status:             models.RemoteAssignmentStatusActive,
		AssignedAt:         time.Now().Add(-time.Minute),
		ExpiresAt:          &poolExpires,
	}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	doReq := func(method, path string, body any, hdrs map[string]string) *httptest.ResponseRecorder {
		return perform(testRouter(t, db), method, path, body, hdrs)
	}

	// 纯 API Key 被拒（401）
	_, plainKey, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "bulk-create-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res := doReq(http.MethodPost, "/api/share-links/bulk-create", map[string]any{
		"resource_type": "mailbox",
		"mailbox_ids":   []uint{mb1.ID},
	}, map[string]string{"X-API-Key": plainKey}); res.Code != http.StatusUnauthorized {
		t.Fatalf("api-key bulk create = %d, want 401", res.Code)
	}

	// 参数校验：空数组、超过 100、跨平面混传
	over100 := make([]uint, 101)
	for i := range over100 {
		over100[i] = uint(i + 1)
	}
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"empty mailbox_ids", map[string]any{"resource_type": "mailbox", "mailbox_ids": []uint{}}},
		{"over 100 mailbox_ids", map[string]any{"resource_type": "mailbox", "mailbox_ids": over100}},
		{"empty remote_connection_ids", map[string]any{"resource_type": "remote_connection", "remote_connection_ids": []uint{}}},
		{"over 100 remote_connection_ids", map[string]any{"resource_type": "remote_connection", "remote_connection_ids": over100}},
		{"mixed mailbox with remote ids", map[string]any{"resource_type": "mailbox", "mailbox_ids": []uint{mb1.ID}, "remote_connection_ids": []uint{selfRC1.ID}}},
		{"mixed remote with mailbox ids", map[string]any{"resource_type": "remote_connection", "mailbox_ids": []uint{mb1.ID}, "remote_connection_ids": []uint{selfRC1.ID}}},
		{"unsupported resource_type", map[string]any{"resource_type": "message", "mailbox_ids": []uint{mb1.ID}}},
	} {
		res := doReq(http.MethodPost, "/api/share-links/bulk-create", tc.body, headers)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("%s: status=%d want 400: %s", tc.name, res.Code, res.Body.String())
		}
	}

	// 1) 域名邮箱批量创建（auto 独立短码 + 去重 + 隔离他人邮箱）
	autoBulkRes := doReq(http.MethodPost, "/api/share-links/bulk-create", map[string]any{
		"resource_type":   "mailbox",
		"mailbox_ids":     []uint{mb1.ID, mb2.ID, mb1.ID, otherMB.ID, 999999},
		"access_key_mode": "auto",
		"note":            "域名批量auto",
	}, headers)
	if autoBulkRes.Code != http.StatusCreated {
		t.Fatalf("mailbox bulk auto = %d: %s", autoBulkRes.Code, autoBulkRes.Body.String())
	}
	autoBulk := decodeShareEnvelope[bulkCreateShareLinksResponse](t, autoBulkRes.Body.Bytes()).Data
	if autoBulk.CreatedCount != 2 || autoBulk.FailedCount != 2 || len(autoBulk.Items) != 2 || len(autoBulk.Failed) != 2 {
		t.Fatalf("unexpected mailbox bulk auto result: %+v", autoBulk)
	}
	assertShortShareAccessKey(t, autoBulk.Items[0].AccessKey)
	assertShortShareAccessKey(t, autoBulk.Items[1].AccessKey)
	if autoBulk.Items[0].AccessKey == autoBulk.Items[1].AccessKey {
		t.Fatalf("auto bulk create reused identical access key: %q", autoBulk.Items[0].AccessKey)
	}
	if autoBulk.Items[0].MailboxEmail != mb1.Email || autoBulk.Items[1].MailboxEmail != mb2.Email || autoBulk.Items[0].Note != "域名批量auto" || !autoBulk.Items[0].CanCopy {
		t.Fatalf("unexpected bulk items metadata: %+v", autoBulk.Items)
	}
	for _, f := range autoBulk.Failed {
		if f.Reason != "mailbox not found" {
			t.Fatalf("unexpected failed reason (must not leak other user): %+v", f)
		}
	}

	// 2) 域名邮箱批量创建（custom 共用提取码）
	customBulkRes := doReq(http.MethodPost, "/api/share-links/bulk-create", map[string]any{
		"resource_type":   "mailbox",
		"mailbox_ids":     []uint{mb1.ID, mb3.ID},
		"access_key_mode": "custom",
		"access_key":      "SHARED88",
		"note":            "域名批量custom",
	}, headers)
	if customBulkRes.Code != http.StatusCreated {
		t.Fatalf("mailbox bulk custom = %d: %s", customBulkRes.Code, customBulkRes.Body.String())
	}
	customBulk := decodeShareEnvelope[bulkCreateShareLinksResponse](t, customBulkRes.Body.Bytes()).Data
	if customBulk.CreatedCount != 2 || customBulk.Items[0].AccessKey != "SHARED88" || customBulk.Items[1].AccessKey != "SHARED88" {
		t.Fatalf("unexpected custom bulk result: %+v", customBulk)
	}
	for _, item := range customBulk.Items {
		if openRes := doReq(http.MethodGet, "/api/shared/"+item.Token+"?key=SHARED88", nil, nil); openRes.Code != http.StatusOK {
			t.Fatalf("bulk custom link %d failed to unlock: %d %s", item.ID, openRes.Code, openRes.Body.String())
		}
	}

	// 3) 远程连接批量创建（自绑成功、号池拒绝、他人隔离、免提取码）
	rcBulkRes := doReq(http.MethodPost, "/api/share-links/bulk-create", map[string]any{
		"resource_type":         "remote_connection",
		"remote_connection_ids": []uint{selfRC1.ID, poolRC.ID, otherRC.ID, selfRC2.ID},
		"access_key_mode":       "none",
		"note":                  "外部批量免密",
	}, headers)
	if rcBulkRes.Code != http.StatusCreated {
		t.Fatalf("remote bulk create = %d: %s", rcBulkRes.Code, rcBulkRes.Body.String())
	}
	assertNoSecretLeak(t, rcBulkRes.Body.String())
	rcBulk := decodeShareEnvelope[bulkCreateShareLinksResponse](t, rcBulkRes.Body.Bytes()).Data
	if rcBulk.CreatedCount != 2 || rcBulk.FailedCount != 2 {
		t.Fatalf("unexpected remote bulk counts: %+v", rcBulk)
	}
	if rcBulk.Items[0].KeySet || rcBulk.Items[0].AccessKey != "" || rcBulk.Items[0].RemoteConnection == nil || rcBulk.Items[0].RemoteConnection.Address != selfRC1.Address {
		t.Fatalf("unexpected remote bulk item[0]: %+v", rcBulk.Items[0])
	}
	failedByID := map[uint]string{}
	for _, f := range rcBulk.Failed {
		failedByID[f.ID] = f.Reason
	}
	if failedByID[poolRC.ID] != "pool connections cannot be shared" {
		t.Fatalf("pool connection failure reason = %q, want pool connections cannot be shared", failedByID[poolRC.ID])
	}
	if failedByID[otherRC.ID] != "remote connection not found" {
		t.Fatalf("other connection failure reason = %q, want remote connection not found", failedByID[otherRC.ID])
	}

	// 4) 全部无效目标返回 200 且不消耗配额
	allInvalidRes := doReq(http.MethodPost, "/api/share-links/bulk-create", map[string]any{
		"resource_type": "mailbox",
		"mailbox_ids":   []uint{otherMB.ID},
	}, headers)
	if allInvalidRes.Code != http.StatusOK {
		t.Fatalf("all invalid bulk create = %d, want 200: %s", allInvalidRes.Code, allInvalidRes.Body.String())
	}
	allInvalid := decodeShareEnvelope[bulkCreateShareLinksResponse](t, allInvalidRes.Body.Bytes()).Data
	if allInvalid.CreatedCount != 0 || allInvalid.FailedCount != 1 || allInvalid.Items == nil {
		t.Fatalf("unexpected all invalid result: %+v", allInvalid)
	}

	// 5) 配额不足整批拒绝 429 且不落半成品（当前已用 6，个人覆盖上限设为 7，尝试再建 2 条必须 429 且总行数保持 6）
	if err := db.Create(&models.UserQuotaOverride{
		UserID:    owner.ID,
		Dimension: string(quota.DimShareLinks),
		Limit:     7,
	}).Error; err != nil {
		t.Fatal(err)
	}
	var beforeCount int64
	db.Model(&models.ShareLink{}).Where("owner_id = ?", owner.ID).Count(&beforeCount)
	if beforeCount != 6 {
		t.Fatalf("beforeCount = %d, want 6", beforeCount)
	}
	quotaRes := doReq(http.MethodPost, "/api/share-links/bulk-create", map[string]any{
		"resource_type": "mailbox",
		"mailbox_ids":   []uint{mb1.ID, mb2.ID},
	}, headers)
	assertQuotaExhausted(t, quotaRes, "share_links")
	var afterCount int64
	db.Model(&models.ShareLink{}).Where("owner_id = ?", owner.ID).Count(&afterCount)
	if afterCount != beforeCount {
		t.Fatalf("quota-rejected bulk create leaked partial rows: before=%d after=%d", beforeCount, afterCount)
	}

	// 6) 校验审计日志无明文 token/key/url
	var auditLogs []models.AuditLog
	if err := db.Where("action = ?", "share_link.bulk_create").Find(&auditLogs).Error; err != nil {
		t.Fatal(err)
	}
	if len(auditLogs) != 3 {
		t.Fatalf("bulk_create audit log count = %d, want 3", len(auditLogs))
	}
	for _, l := range auditLogs {
		if l.TargetType != "share_link" || !strings.Contains(l.Metadata, "created_count=2") {
			t.Fatalf("unexpected bulk_create audit log: %+v", l)
		}
		for _, secretStr := range []string{autoBulk.Items[0].Token, autoBulk.Items[0].AccessKey, "SHARED88", "http://", "https://"} {
			if strings.Contains(l.Metadata, secretStr) {
				t.Fatalf("bulk_create audit log leaked %q: %+v", secretStr, l)
			}
		}
	}
}

func TestRevealShareLinksEncryptionFallbackIsolationAndZeroLeak(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "reveal-owner@example.test")
	other := createShareTestUser(t, db, "reveal-other@example.test")
	var admin models.User
	if err := db.First(&admin, "role = ?", models.UserRoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	ownerDom := createShareTestDomain(t, db, "reveal-owner.test", models.DomainModePrivate, &owner.ID)
	otherDom := createShareTestDomain(t, db, "reveal-other.test", models.DomainModePrivate, &other.ID)
	ownerMB := createShareTestMailbox(t, db, owner, ownerDom, "box@reveal-owner.test")
	otherMB := createShareTestMailbox(t, db, other, otherDom, "box@reveal-other.test")
	seedDomainConsent(t, db, owner.ID)

	rc := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "microsoft_graph",
		Address:      "reveal-rc@outlook.com",
		Status:       "active",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:rc-secret",
	}
	if err := db.Create(&rc).Error; err != nil {
		t.Fatal(err)
	}

	// 使用生产模式 + 真实 AES-GCM 密钥（DevMode=false）验证加密落库与解密取出
	prodRouter := newProdShareTestRouter(t, db, true)
	ownerHeaders := cookieHeaders(loginShareTestUser(t, prodRouter, owner.Email).Result().Cookies())
	otherHeaders := cookieHeaders(loginShareTestUser(t, prodRouter, other.Email).Result().Cookies())
	adminHeaders := cookieHeaders(loginShareTestUser(t, prodRouter, admin.Email).Result().Cookies())
	doProd := func(method, path string, body any, hdrs map[string]string) *httptest.ResponseRecorder {
		return perform(newProdShareTestRouter(t, db, true), method, path, body, hdrs)
	}

	// 创建 1) 有提取码首方分享；2) 免提取码远程分享；3) generate-email 附带分享；4) 历史无副本记录；5) 他人记录
	mbCreateRes := doProd(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id": ownerMB.ID,
		"note":       "AES加密副本",
	}, ownerHeaders)
	if mbCreateRes.Code != http.StatusCreated {
		t.Fatalf("prod create mailbox share = %d: %s", mbCreateRes.Code, mbCreateRes.Body.String())
	}
	mbShare := decodeShareEnvelope[shareLinkResponseDTO](t, mbCreateRes.Body.Bytes()).Data

	var storedMB models.ShareLink
	if err := db.First(&storedMB, mbShare.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(storedMB.TokenCipher, "v1:") || !strings.HasPrefix(storedMB.AccessKeyCipher, "v1:") {
		t.Fatalf("expected AES-GCM v1 ciphertext in DB, got token=%q key=%q", storedMB.TokenCipher, storedMB.AccessKeyCipher)
	}
	if strings.Contains(storedMB.TokenCipher, mbShare.Token) || strings.Contains(storedMB.AccessKeyCipher, mbShare.AccessKey) {
		t.Fatalf("ciphertext must not contain plaintext token/key")
	}

	rcCreateRes := doProd(http.MethodPost, "/api/share-links", map[string]any{
		"resource_type":        models.ShareResourceTypeRemoteConnection,
		"remote_connection_id": rc.ID,
		"access_key_mode":      "none",
		"note":                 "免密远程副本",
	}, ownerHeaders)
	if rcCreateRes.Code != http.StatusCreated {
		t.Fatalf("prod create remote share = %d: %s", rcCreateRes.Code, rcCreateRes.Body.String())
	}
	rcShare := decodeShareEnvelope[shareLinkResponseDTO](t, rcCreateRes.Body.Bytes()).Data

	genRes := doProd(http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "genbox",
		"domain":        ownerDom.Domain,
		"share":         true,
	}, ownerHeaders)
	if genRes.Code != http.StatusCreated {
		t.Fatalf("generate-email share = %d: %s", genRes.Code, genRes.Body.String())
	}
	genData := decodeShareEnvelope[generateEmailTestResponse](t, genRes.Body.Bytes()).Data
	assertShortShareAccessKey(t, genData.Share.Key)

	legacyLink := seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   "share-jovemail-legacy001",
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &ownerMB.ID,
		AccessKeyHash: "legacy-hash",
		Note:          "历史无副本",
	})
	otherShareRes := doProd(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id": otherMB.ID,
	}, otherHeaders)
	if otherShareRes.Code != http.StatusCreated {
		t.Fatalf("other create share = %d: %s", otherShareRes.Code, otherShareRes.Body.String())
	}
	otherShare := decodeShareEnvelope[shareLinkResponseDTO](t, otherShareRes.Body.Bytes()).Data

	// 验证 GET /api/share-links、GET /api/share-links/:id、GET /api/admin/share-links 零明文泄露 & can_copy 准确
	listRes := doProd(http.MethodGet, "/api/share-links?per_page=20", nil, ownerHeaders)
	if listRes.Code != http.StatusOK {
		t.Fatalf("list = %d: %s", listRes.Code, listRes.Body.String())
	}
	listBody := listRes.Body.String()
	for _, forbidden := range []string{mbShare.Token, mbShare.AccessKey, rcShare.Token, genData.Share.Token, genData.Share.Key, "token_cipher", "access_key_cipher", "v1:"} {
		if strings.Contains(listBody, forbidden) {
			t.Fatalf("GET /api/share-links leaked %q: %s", forbidden, listBody)
		}
	}
	listData := decodeShareEnvelope[shareLinkListResponse](t, listRes.Body.Bytes()).Data
	canCopyByID := map[uint]bool{}
	for _, item := range listData.Items {
		canCopyByID[item.ID] = item.CanCopy
	}
	if !canCopyByID[mbShare.ID] || !canCopyByID[rcShare.ID] || !canCopyByID[genData.Share.ID] || canCopyByID[legacyLink.ID] {
		t.Fatalf("unexpected can_copy flags: %+v", canCopyByID)
	}

	getRes := doProd(http.MethodGet, "/api/share-links/"+uintPath(mbShare.ID), nil, ownerHeaders)
	if getRes.Code != http.StatusOK {
		t.Fatalf("get = %d: %s", getRes.Code, getRes.Body.String())
	}
	for _, forbidden := range []string{mbShare.Token, mbShare.AccessKey, "share_url", "access_url", "token_cipher", "access_key_cipher"} {
		if strings.Contains(getRes.Body.String(), forbidden) {
			t.Fatalf("GET /api/share-links/:id leaked %q: %s", forbidden, getRes.Body.String())
		}
	}

	adminListRes := doProd(http.MethodGet, "/api/admin/share-links?per_page=20", nil, adminHeaders)
	if adminListRes.Code != http.StatusOK {
		t.Fatalf("admin list = %d: %s", adminListRes.Code, adminListRes.Body.String())
	}
	assertAdminShareLinkResponseRedacted(t, adminListRes.Body.Bytes())
	for _, forbidden := range []string{mbShare.Token, mbShare.AccessKey, "token_cipher", "access_key_cipher", "v1:"} {
		if strings.Contains(adminListRes.Body.String(), forbidden) {
			t.Fatalf("GET /api/admin/share-links leaked %q", forbidden)
		}
	}

	// API Key 访问 reveal 被拒：纯 API Key 返回 401；即使上下文中注入了 API Key 也返回 403 纵深防御
	apiKeyModel, plainAPIKey, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "reveal-api-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res := doProd(http.MethodPost, "/api/share-links/reveal", map[string]any{"ids": []uint{mbShare.ID}}, map[string]string{"X-API-Key": plainAPIKey}); res.Code != http.StatusUnauthorized {
		t.Fatalf("api-key-only reveal = %d, want 401", res.Code)
	}
	defenseRec := httptest.NewRecorder()
	defenseCtx, _ := gin.CreateTestContext(defenseRec)
	defenseCtx.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/share-links/reveal", strings.NewReader(`{"ids":[`+uintPath(mbShare.ID)+`]}`))
	defenseCtx.Request.Header.Set("Content-Type", "application/json")
	defenseCtx.Set(userContext, &owner)
	defenseCtx.Set(apiKeyContext, apiKeyModel)
	(&Handler{DB: db}).revealShareLinks(defenseCtx)
	if defenseRec.Code != http.StatusForbidden || !strings.Contains(defenseRec.Body.String(), "api key auth not allowed for this endpoint") {
		t.Fatalf("defense-in-depth apiKeyContext reveal = %d: %s", defenseRec.Code, defenseRec.Body.String())
	}

	// reveal 参数校验：空数组与超过 100
	if res := doProd(http.MethodPost, "/api/share-links/reveal", map[string]any{"ids": []uint{}}, ownerHeaders); res.Code != http.StatusBadRequest {
		t.Fatalf("empty ids reveal = %d, want 400", res.Code)
	}
	tooMany := make([]uint, 101)
	for i := range tooMany {
		tooMany[i] = uint(i + 1)
	}
	if res := doProd(http.MethodPost, "/api/share-links/reveal", map[string]any{"ids": tooMany}, ownerHeaders); res.Code != http.StatusBadRequest {
		t.Fatalf("over 100 ids reveal = %d, want 400", res.Code)
	}

	// 批量 reveal：保持顺序、解密可恢复项、历史无副本标 recoverable=false、他人链接静默排除
	revealRes := doProd(http.MethodPost, "/api/share-links/reveal", map[string]any{
		"ids": []uint{mbShare.ID, legacyLink.ID, rcShare.ID, genData.Share.ID, otherShare.ID, mbShare.ID},
	}, ownerHeaders)
	if revealRes.Code != http.StatusOK {
		t.Fatalf("reveal = %d: %s", revealRes.Code, revealRes.Body.String())
	}
	if gotCC := revealRes.Header().Get("Cache-Control"); gotCC != "no-store" {
		t.Fatalf("reveal Cache-Control = %q, want no-store", gotCC)
	}
	revealed := decodeShareEnvelope[revealShareLinksResponse](t, revealRes.Body.Bytes()).Data
	if revealed.UnrecoverableCount != 1 || len(revealed.Items) != 4 {
		t.Fatalf("unexpected reveal summary: %+v", revealed)
	}
	if revealed.Items[0].ID != mbShare.ID || !revealed.Items[0].Recoverable || revealed.Items[0].ShareURL != mbShare.ShareURL || revealed.Items[0].AccessKey != mbShare.AccessKey || revealed.Items[0].AccessURL != mbShare.AccessURL || revealed.Items[0].Note != "AES加密副本" {
		t.Fatalf("unexpected reveal item[0]: %+v", revealed.Items[0])
	}
	if revealed.Items[1].ID != legacyLink.ID || revealed.Items[1].Recoverable || revealed.Items[1].ShareURL != "" || revealed.Items[1].AccessKey != "" || revealed.Items[1].AccessURL != "" {
		t.Fatalf("unexpected legacy reveal item[1]: %+v", revealed.Items[1])
	}
	if revealed.Items[2].ID != rcShare.ID || !revealed.Items[2].Recoverable || revealed.Items[2].KeySet || revealed.Items[2].ShareURL != rcShare.ShareURL || revealed.Items[2].AccessKey != "" || revealed.Items[2].AccessURL != "" || revealed.Items[2].RemoteConnectionAddr != rc.Address {
		t.Fatalf("unexpected remote none reveal item[2]: %+v", revealed.Items[2])
	}
	if revealed.Items[3].ID != genData.Share.ID || !revealed.Items[3].Recoverable || revealed.Items[3].AccessKey != genData.Share.Key || revealed.Items[3].ShareURL != genData.Share.URL || revealed.Items[3].AccessURL != genData.Share.AccessURL {
		t.Fatalf("unexpected generate-email reveal item[3]: %+v", revealed.Items[3])
	}

	// 验证 reveal 审计日志不含明文且安全分级为 warning
	var revealAudit models.AuditLog
	if err := db.First(&revealAudit, "action = ?", "share_link.reveal").Error; err != nil {
		t.Fatalf("missing share_link.reveal audit log: %v", err)
	}
	if revealAudit.Category != auditCategorySecurity || revealAudit.Severity != auditSeverityWarning || revealAudit.TargetType != "share_link" {
		t.Fatalf("unexpected reveal audit profile: %+v", revealAudit)
	}
	if !strings.Contains(revealAudit.Metadata, "count=4") {
		t.Fatalf("unexpected reveal audit metadata: %+v", revealAudit)
	}
	for _, secretStr := range []string{mbShare.Token, mbShare.AccessKey, rcShare.Token, genData.Share.Token, "https://"} {
		if strings.Contains(revealAudit.Metadata, secretStr) {
			t.Fatalf("reveal audit log leaked %q: %+v", secretStr, revealAudit)
		}
	}

	// 生产无密钥安全降级：不阻断创建，can_copy=false，reveal 返回 recoverable=false
	noCipherCreate := perform(newProdShareTestRouter(t, db, false), http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id": ownerMB.ID,
	}, ownerHeaders)
	if noCipherCreate.Code != http.StatusCreated {
		t.Fatalf("no-cipher prod create = %d: %s", noCipherCreate.Code, noCipherCreate.Body.String())
	}
	noCipherShare := decodeShareEnvelope[shareLinkResponseDTO](t, noCipherCreate.Body.Bytes()).Data
	if noCipherShare.CanCopy {
		t.Fatalf("expected can_copy=false when secret encryption is unavailable")
	}
	noCipherReveal := perform(newProdShareTestRouter(t, db, false), http.MethodPost, "/api/share-links/reveal", map[string]any{
		"ids": []uint{noCipherShare.ID},
	}, ownerHeaders)
	if noCipherReveal.Code != http.StatusOK {
		t.Fatalf("no-cipher reveal = %d: %s", noCipherReveal.Code, noCipherReveal.Body.String())
	}
	noCipherRev := decodeShareEnvelope[revealShareLinksResponse](t, noCipherReveal.Body.Bytes()).Data
	if noCipherRev.UnrecoverableCount != 1 || len(noCipherRev.Items) != 1 || noCipherRev.Items[0].Recoverable {
		t.Fatalf("unexpected no-cipher reveal result: %+v", noCipherRev)
	}
}

func TestShareLinkCustomAccessKeyMaxBytes72(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "bytes72-owner@example.test")
	dom := createShareTestDomain(t, db, "bytes72.test", models.DomainModePrivate, &owner.ID)
	mb := createShareTestMailbox(t, db, owner, dom, "box@bytes72.test")

	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		return perform(testRouter(t, db), method, path, body, headers)
	}

	// 25 个中文字符 = 25 runes、75 bytes（超过 bcrypt 72 字节上限），三处入口均须返回 400 而非 500。
	tooLongBytesKey := strings.Repeat("密", 25)
	if utf8.RuneCountInString(tooLongBytesKey) != 25 || len(tooLongBytesKey) != 75 {
		t.Fatalf("fixture unexpected: runes=%d bytes=%d", utf8.RuneCountInString(tooLongBytesKey), len(tooLongBytesKey))
	}

	// 1) POST /api/share-links
	createRes := doReq(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id":      mb.ID,
		"access_key_mode": "custom",
		"access_key":      tooLongBytesKey,
	})
	if createRes.Code != http.StatusBadRequest || !strings.Contains(createRes.Body.String(), "access_key must be at most 72 bytes") {
		t.Fatalf("POST /api/share-links 75-byte key = %d: %s", createRes.Code, createRes.Body.String())
	}

	// 2) POST /api/share-links/bulk-create
	bulkRes := doReq(http.MethodPost, "/api/share-links/bulk-create", map[string]any{
		"resource_type":   "mailbox",
		"mailbox_ids":     []uint{mb.ID},
		"access_key_mode": "custom",
		"access_key":      tooLongBytesKey,
	})
	if bulkRes.Code != http.StatusBadRequest || !strings.Contains(bulkRes.Body.String(), "access_key must be at most 72 bytes") {
		t.Fatalf("POST /api/share-links/bulk-create 75-byte key = %d: %s", bulkRes.Code, bulkRes.Body.String())
	}

	// 3) 24 个中文字符 = 72 bytes 边界合法，应创建成功并可解锁，随后 PATCH 75 字节返回 400。
	exact72BytesKey := strings.Repeat("密", 24)
	if len(exact72BytesKey) != 72 {
		t.Fatalf("exact72BytesKey bytes = %d, want 72", len(exact72BytesKey))
	}
	okCreate := doReq(http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id":      mb.ID,
		"access_key_mode": "custom",
		"access_key":      exact72BytesKey,
	})
	if okCreate.Code != http.StatusCreated {
		t.Fatalf("POST /api/share-links 72-byte boundary = %d: %s", okCreate.Code, okCreate.Body.String())
	}
	createdLink := decodeShareEnvelope[shareLinkResponseDTO](t, okCreate.Body.Bytes()).Data

	unlock := perform(testRouter(t, db), http.MethodGet, "/api/shared/"+createdLink.Token+"?key="+url.QueryEscape(exact72BytesKey), nil, nil)
	if unlock.Code != http.StatusOK {
		t.Fatalf("72-byte custom key unlock = %d: %s", unlock.Code, unlock.Body.String())
	}

	patchRes := doReq(http.MethodPatch, "/api/share-links/"+uintPath(createdLink.ID), map[string]any{
		"access_key_mode": "custom",
		"access_key":      tooLongBytesKey,
	})
	if patchRes.Code != http.StatusBadRequest || !strings.Contains(patchRes.Body.String(), "access_key must be at most 72 bytes") {
		t.Fatalf("PATCH /api/share-links/:id 75-byte key = %d: %s", patchRes.Code, patchRes.Body.String())
	}
}

func TestShareLinkTokenSHA256AndLegacyBcryptCompatibility(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "tokhash-owner@example.test")
	dom := createShareTestDomain(t, db, "tokhash.test", models.DomainModePrivate, &owner.ID)
	mb := createShareTestMailbox(t, db, owner, dom, "box@tokhash.test")

	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())

	// 新创建的分享链接：高熵 token 存 sha256: 摘要，提取码仍存 bcrypt 哈希。
	createRes := perform(testRouter(t, db), http.MethodPost, "/api/share-links", map[string]any{
		"mailbox_id": mb.ID,
	}, headers)
	if createRes.Code != http.StatusCreated {
		t.Fatalf("create = %d: %s", createRes.Code, createRes.Body.String())
	}
	dto := decodeShareEnvelope[shareLinkResponseDTO](t, createRes.Body.Bytes()).Data

	var stored models.ShareLink
	if err := db.First(&stored, dto.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(stored.TokenHash, "sha256:") {
		t.Fatalf("new share token_hash = %q, want sha256: prefix", stored.TokenHash)
	}
	if !strings.HasPrefix(stored.AccessKeyHash, "$2a$") && !strings.HasPrefix(stored.AccessKeyHash, "$2b$") {
		t.Fatalf("new share access_key_hash = %q, want bcrypt hash", stored.AccessKeyHash)
	}
	if res := perform(testRouter(t, db), http.MethodGet, "/api/shared/"+dto.Token+"?key="+url.QueryEscape(dto.AccessKey), nil, nil); res.Code != http.StatusOK {
		t.Fatalf("sha256 share token open = %d: %s", res.Code, res.Body.String())
	}

	// 历史 bcrypt token_hash 链接依然兼容验证通过。
	legacyToken := "share-jovemail-legacy-bcrypt-token-1234567890"
	legacyTokenHash, err := auth.HashSecret(legacyToken)
	if err != nil {
		t.Fatal(err)
	}
	legacyKeyHash, err := auth.HashSecret("LEGACY88")
	if err != nil {
		t.Fatal(err)
	}
	seedDirectShareLink(t, db, models.ShareLink{
		OwnerID:       owner.ID,
		TokenPrefix:   shareTokenPrefix(legacyToken),
		TokenHash:     legacyTokenHash,
		ResourceType:  models.ShareResourceTypeMailbox,
		MailboxID:     &mb.ID,
		AccessKeyHash: legacyKeyHash,
	})
	if res := perform(testRouter(t, db), http.MethodGet, "/api/shared/"+legacyToken+"?key=LEGACY88", nil, nil); res.Code != http.StatusOK {
		t.Fatalf("legacy bcrypt share token open = %d: %s", res.Code, res.Body.String())
	}
	if res := perform(testRouter(t, db), http.MethodGet, "/api/shared/"+legacyToken+"-bad?key=LEGACY88", nil, nil); res.Code != http.StatusNotFound {
		t.Fatalf("tampered legacy token = %d, want 404", res.Code)
	}
}

func TestBulkCreateShareLinksConcurrentQuotaAndContextCancel(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, "share-conc-plan", `{"share_links":4}`)
	owner := quotaEnforcementUser(t, db, "conc-owner@example.test", &plan, models.UserRoleUser)
	dom := createShareTestDomain(t, db, "conc-share.test", models.DomainModePrivate, &owner.ID)
	mb1 := createShareTestMailbox(t, db, owner, dom, "c1@conc-share.test")
	mb2 := createShareTestMailbox(t, db, owner, dom, "c2@conc-share.test")
	mb3 := createShareTestMailbox(t, db, owner, dom, "c3@conc-share.test")

	router := testRouter(t, db)
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())

	// 1) 上下文已取消时立即中止，不得写入数据库。
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	cancelBody, _ := json.Marshal(map[string]any{
		"resource_type":   "mailbox",
		"mailbox_ids":     []uint{mb1.ID, mb2.ID, mb3.ID},
		"access_key_mode": "auto",
	})
	cancelReq := httptest.NewRequestWithContext(canceledCtx, http.MethodPost, "/api/share-links/bulk-create", bytes.NewReader(cancelBody))
	cancelReq.Header.Set("Content-Type", "application/json")
	cancelReq.Header.Set("Origin", "http://example.com")
	for k, v := range headers {
		cancelReq.Header.Set(k, v)
	}
	cancelRec := httptest.NewRecorder()
	testRouter(t, db).ServeHTTP(cancelRec, cancelReq)
	if cancelRec.Code == http.StatusCreated || cancelRec.Code == http.StatusOK {
		t.Fatalf("canceled bulk-create should abort, got %d: %s", cancelRec.Code, cancelRec.Body.String())
	}
	var afterCancelCount int64
	if err := db.Model(&models.ShareLink{}).Where("owner_id = ?", owner.ID).Count(&afterCancelCount).Error; err != nil {
		t.Fatal(err)
	}
	if afterCancelCount != 0 {
		t.Fatalf("canceled bulk-create wrote %d rows, want 0", afterCancelCount)
	}

	// 2) 并发配额上限测试：配额=4，4 个并发请求各建 3 条（auto 并发 bcrypt 拉开事务前竞态窗口），
	// 事务内行锁 + 配额复核必须保证恰好 1 个成功（201）、其余 3 个结构化 429，且总落库仅 3 条不超限。
	restoreCost := auth.SetHashCostForTesting(8)
	defer restoreCost()

	const callers = 4
	results := make([]*httptest.ResponseRecorder, callers)
	startCh := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r := testRouter(t, db)
			<-startCh
			results[idx] = perform(r, http.MethodPost, "/api/share-links/bulk-create", map[string]any{
				"resource_type":   "mailbox",
				"mailbox_ids":     []uint{mb1.ID, mb2.ID, mb3.ID},
				"access_key_mode": "auto",
				"note":            "并发批量",
			}, headers)
		}(i)
	}
	close(startCh)
	wg.Wait()

	createdCalls := 0
	quotaCalls := 0
	for i, rec := range results {
		switch rec.Code {
		case http.StatusCreated:
			createdCalls++
			data := decodeShareEnvelope[bulkCreateShareLinksResponse](t, rec.Body.Bytes()).Data
			if data.CreatedCount != 3 || len(data.Items) != 3 {
				t.Fatalf("caller %d created unexpected count: %+v", i, data)
			}
			for _, item := range data.Items {
				assertShortShareAccessKey(t, item.AccessKey)
			}
		case http.StatusTooManyRequests:
			quotaCalls++
			assertQuotaExhausted(t, rec, "share_links")
		default:
			t.Fatalf("caller %d unexpected status %d: %s", i, rec.Code, rec.Body.String())
		}
	}
	if createdCalls != 1 || quotaCalls != callers-1 {
		t.Fatalf("concurrent bulk-create outcomes: created=%d quota_rejected=%d, want 1 and %d", createdCalls, quotaCalls, callers-1)
	}

	var totalRows int64
	if err := db.Model(&models.ShareLink{}).Where("owner_id = ?", owner.ID).Count(&totalRows).Error; err != nil {
		t.Fatal(err)
	}
	if totalRows != 3 {
		t.Fatalf("total share_links persisted = %d, want 3 (must not exceed quota 4)", totalRows)
	}
}
