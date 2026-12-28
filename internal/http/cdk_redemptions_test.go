package httpapi

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

type cdkRedemptionListEnvelope struct {
	Success bool                      `json:"success"`
	Error   string                    `json:"error"`
	Data    cdkRedemptionListResponse `json:"data"`
}

func decodeCDKRedemptionList(t *testing.T, body []byte) cdkRedemptionListEnvelope {
	t.Helper()
	var env cdkRedemptionListEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("decode cdk redemptions response: %v: %s", err, string(body))
	}
	return env
}

func seedCDKRedemptionRow(t *testing.T, db *gorm.DB, userID, cdkID uint, prefix, codeType string, createdAt time.Time) models.CDKRedemption {
	t.Helper()
	row := models.CDKRedemption{
		CDKID:      cdkID,
		UserID:     userID,
		CodePrefix: prefix,
		CodeType:   codeType,
		CreatedAt:  createdAt,
	}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func TestCDKRedemptionsFilterSearchPaginationAndSummary(t *testing.T) {
	db := httpTestDB(t)
	migrateCDKHTTPTables(t, db)

	owner := createShareTestUser(t, db, "cdk-list-owner@example.test")
	other := createShareTestUser(t, db, "cdk-list-other@example.test")
	emptyUser := createShareTestUser(t, db, "cdk-list-empty@example.test")

	base := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)
	r1 := seedCDKRedemptionRow(t, db, owner.ID, 101, "cdk-jovemail-Alpha01", models.CDKTypeBalance, base.Add(1*time.Minute))
	r2 := seedCDKRedemptionRow(t, db, owner.ID, 102, "cdk-jovemail-PlanPro", models.CDKTypePlan, base.Add(2*time.Minute))
	r3 := seedCDKRedemptionRow(t, db, owner.ID, 103, "cdk-jovemail-Beta_50%", models.CDKTypeBalance, base.Add(3*time.Minute))
	r4 := seedCDKRedemptionRow(t, db, owner.ID, 104, "cdk-jovemail-PlanMax", models.CDKTypePlan, base.Add(4*time.Minute))
	r5 := seedCDKRedemptionRow(t, db, owner.ID, 105, "cdk-jovemail-Alpha99", models.CDKTypeBalance, base.Add(5*time.Minute))

	// 其他用户的兑换记录不得出现在列表或 summary 中。
	seedCDKRedemptionRow(t, db, other.ID, 201, "cdk-jovemail-AlphaOther", models.CDKTypeBalance, base.Add(6*time.Minute))
	seedCDKRedemptionRow(t, db, other.ID, 202, "cdk-jovemail-PlanOther", models.CDKTypePlan, base.Add(7*time.Minute))

	wantSummary := cdkRedemptionSummaryDTO{
		Total:        5,
		BalanceCount: 3,
		PlanCount:    2,
	}

	router := testRouter(t, db)
	ownerHeaders := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	emptyHeaders := cookieHeaders(loginShareTestUser(t, router, emptyUser.Email).Result().Cookies())
	doList := func(query string, headers map[string]string) (int, []byte) {
		path := "/api/cdk/redemptions"
		if query != "" {
			path += "?" + query
		}
		rec := perform(testRouter(t, db), http.MethodGet, path, nil, headers)
		return rec.Code, rec.Body.Bytes()
	}

	// 1) 空用户返回空数组与全 0 summary。
	emptyCode, emptyBody := doList("", emptyHeaders)
	if emptyCode != http.StatusOK {
		t.Fatalf("empty list = %d: %s", emptyCode, string(emptyBody))
	}
	emptyResp := decodeCDKRedemptionList(t, emptyBody)
	if !emptyResp.Success || emptyResp.Data.Total != 0 || emptyResp.Data.TotalPages != 1 || len(emptyResp.Data.Items) != 0 {
		t.Fatalf("unexpected empty payload: %+v", emptyResp.Data)
	}
	if emptyResp.Data.Summary != (cdkRedemptionSummaryDTO{}) {
		t.Fatalf("empty summary = %+v, want all zeros", emptyResp.Data.Summary)
	}

	// 2) 跨页分页（per_page=2），验证顺序倒序、无重复、且每页 summary 恒定为全量。
	var allCollected []uint
	seen := map[uint]bool{}
	for page := 1; page <= 3; page++ {
		code, body := doList("per_page=2&page="+strconv.Itoa(page), ownerHeaders)
		if code != http.StatusOK {
			t.Fatalf("page %d = %d: %s", page, code, string(body))
		}
		data := decodeCDKRedemptionList(t, body).Data
		if data.Total != 5 || data.TotalPages != 3 || data.Page != page {
			t.Fatalf("page %d meta mismatch: %+v", page, data)
		}
		if data.Summary != wantSummary {
			t.Fatalf("page %d summary = %+v, want %+v", page, data.Summary, wantSummary)
		}
		for _, item := range data.Items {
			if seen[item.ID] {
				t.Fatalf("duplicate redemption id %d across pages", item.ID)
			}
			seen[item.ID] = true
			allCollected = append(allCollected, item.ID)
		}
	}
	wantOrder := []uint{r5.ID, r4.ID, r3.ID, r2.ID, r1.ID}
	if len(allCollected) != len(wantOrder) {
		t.Fatalf("collected %v, want %v", allCollected, wantOrder)
	}
	for i := range wantOrder {
		if allCollected[i] != wantOrder[i] {
			t.Fatalf("order[%d] = %d, want %d (all=%v)", i, allCollected[i], wantOrder[i], allCollected)
		}
	}

	// 超出最大页码钳制到最后一页。
	clampCode, clampBody := doList("per_page=2&page=99", ownerHeaders)
	if clampCode != http.StatusOK {
		t.Fatalf("clamped page = %d: %s", clampCode, string(clampBody))
	}
	clampData := decodeCDKRedemptionList(t, clampBody).Data
	if clampData.Page != 3 || len(clampData.Items) != 1 || clampData.Items[0].ID != r1.ID || clampData.Summary != wantSummary {
		t.Fatalf("clamped page mismatch: %+v", clampData)
	}

	// 3) type 筛选："" / "all" / "balance" / "plan"（含大小写与空白容忍），summary 不随筛选漂移。
	for _, tc := range []struct {
		param     string
		wantTotal int64
		wantType  string
	}{
		{"", 5, ""},
		{"all", 5, ""},
		{"balance", 3, models.CDKTypeBalance},
		{"  PLAN  ", 2, models.CDKTypePlan},
	} {
		q := ""
		if tc.param != "" {
			q = "type=" + url.QueryEscape(tc.param)
		}
		code, body := doList(q, ownerHeaders)
		if code != http.StatusOK {
			t.Fatalf("type=%q status=%d: %s", tc.param, code, string(body))
		}
		data := decodeCDKRedemptionList(t, body).Data
		if data.Total != tc.wantTotal {
			t.Fatalf("type=%q total=%d, want %d", tc.param, data.Total, tc.wantTotal)
		}
		if data.Summary != wantSummary {
			t.Fatalf("type=%q summary drifted: got %+v, want %+v", tc.param, data.Summary, wantSummary)
		}
		if tc.wantType != "" {
			for _, item := range data.Items {
				if item.CodeType != tc.wantType {
					t.Fatalf("type=%q returned unexpected code_type %q", tc.param, item.CodeType)
				}
			}
		}
	}

	// 4) 非法 type 返回 400 "invalid type"。
	for _, badType := range []string{"unknown", "addon", "vip"} {
		code, body := doList("type="+url.QueryEscape(badType), ownerHeaders)
		if code != http.StatusBadRequest {
			t.Fatalf("type=%q status=%d, want 400: %s", badType, code, string(body))
		}
		env := decodeCDKRedemptionList(t, body)
		if env.Success || env.Error != "invalid type" {
			t.Fatalf("type=%q error=%q, want invalid type", badType, env.Error)
		}
	}

	// 5) q 关键词搜索：大小写不敏感、空白裁剪、LIKE 通配符转义、跨用户隔离、超长截断，且 summary 不漂移。
	for _, tc := range []struct {
		name    string
		query   string
		wantIDs []uint
	}{
		{
			name:    "case insensitive prefix",
			query:   "q=" + url.QueryEscape("  ALPHA  "),
			wantIDs: []uint{r5.ID, r1.ID},
		},
		{
			name:    "like percent wildcard escaped",
			query:   "q=" + url.QueryEscape("%"),
			wantIDs: []uint{r3.ID},
		},
		{
			name:    "like underscore wildcard escaped",
			query:   "q=" + url.QueryEscape("_50%"),
			wantIDs: []uint{r3.ID},
		},
		{
			name:    "other user prefix never matched",
			query:   "q=" + url.QueryEscape("AlphaOther"),
			wantIDs: nil,
		},
		{
			name:    "overlong query safely truncated",
			query:   "q=" + url.QueryEscape(strings.Repeat("测", 150)),
			wantIDs: nil,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, body := doList(tc.query, ownerHeaders)
			if code != http.StatusOK {
				t.Fatalf("status=%d: %s", code, string(body))
			}
			data := decodeCDKRedemptionList(t, body).Data
			if data.Summary != wantSummary {
				t.Fatalf("summary drifted: got %+v, want %+v", data.Summary, wantSummary)
			}
			if data.Total != int64(len(tc.wantIDs)) || len(data.Items) != len(tc.wantIDs) {
				t.Fatalf("total=%d items=%+v, want ids=%v", data.Total, data.Items, tc.wantIDs)
			}
			for i, id := range tc.wantIDs {
				if data.Items[i].ID != id {
					t.Fatalf("items[%d].ID = %d, want %d", i, data.Items[i].ID, id)
				}
			}
		})
	}

	// 6) 组合筛选 q + type + 分页，验证精准命中且 summary 始终为全量。
	comboCode, comboBody := doList("type=balance&q=alpha&per_page=1&page=2", ownerHeaders)
	if comboCode != http.StatusOK {
		t.Fatalf("combo filter = %d: %s", comboCode, string(comboBody))
	}
	comboData := decodeCDKRedemptionList(t, comboBody).Data
	if comboData.Total != 2 || comboData.TotalPages != 2 || comboData.Page != 2 ||
		len(comboData.Items) != 1 || comboData.Items[0].ID != r1.ID {
		t.Fatalf("combo filter mismatch: %+v", comboData)
	}
	if comboData.Summary != wantSummary {
		t.Fatalf("combo summary drifted: got %+v, want %+v", comboData.Summary, wantSummary)
	}
}
