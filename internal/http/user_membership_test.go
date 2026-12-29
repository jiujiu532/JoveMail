package httpapi

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func TestEffectiveMembershipViews(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	free := seedPlanForUsers(t, db, "free", "{}")
	plus := seedPlanForUsers(t, db, "plus", "{}")
	pro := seedPlanForUsers(t, db, "pro", "{}")
	maxPlan := seedPlanForUsers(t, db, "max", "{}")
	now := time.Now().UTC().Truncate(time.Second)

	// 已过期的 Plus 人工授予不再生效；Pro CDK 7 天与 Max 捐域 1 天同时运行。
	pastStart := now.Add(-48 * time.Hour)
	grantHTTPTestMembership(t, db, user.ID, plus, models.EntitlementSourceRootAssignment, "view-plus-expired", 1, pastStart)
	proGrant := grantHTTPTestMembership(t, db, user.ID, pro, models.EntitlementSourceCDKRedemption, "view-pro-cdk", 7, now)
	maxGrant := grantHTTPTestMembership(t, db, user.ID, maxPlan, models.EntitlementSourceDonationDraw, "view-max-don", 1, now)

	other := quotaEnforcementUser(t, db, "other@example.test", &pro, models.UserRoleUser)
	if err := db.Model(&other).Update("created_at", user.CreatedAt.Add(time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	own := quotaLogin(t, router, user.Email)
	check := func(filter string, page, total int, want models.Plan) {
		t.Helper()
		plan, expiry, err := quota.MembershipAt(db, &user, time.Now())
		if err != nil || plan == nil || plan.ID != want.ID {
			t.Fatalf("membership=%v: %v", plan, err)
		}
		resp := perform(router, http.MethodGet, "/api/admin/users?role=user&page_size=1&page="+uintPath(uint(page))+"&plan_id="+filter, nil, headers)
		var list testEnvelope[struct {
			paginatedResponse[map[string]any]
			PlanOptions []struct {
				ID uint `json:"id"`
			} `json:"plan_options"`
		}]
		if err := json.Unmarshal(resp.Body.Bytes(), &list); err != nil || int(list.Data.Total) != total || len(list.Data.Items) != 1 || len(list.Data.PlanOptions) != 4 {
			t.Fatalf("filter=%s total=%d status=%d: %v", filter, list.Data.Total, resp.Code, err)
		}
		me := perform(router, http.MethodGet, "/api/auth/me", nil, own)
		var profile testEnvelope[struct {
			User map[string]any `json:"user"`
		}]
		if err := json.Unmarshal(me.Body.Bytes(), &profile); err != nil {
			t.Fatal(err)
		}
		for _, row := range []map[string]any{list.Data.Items[0], profile.Data.User} {
			if row["id"] != float64(user.ID) || row["plan_id"] != nil || row["effective_plan_id"] != float64(want.ID) || row["effective_plan_name"] != want.Name {
				t.Fatalf("filter=%s assigned=%v effective=%v, want %s", filter, row["plan_id"], row["effective_plan_name"], want.Name)
			}
			var until *time.Time
			raw, _ := json.Marshal(row["effective_plan_expires_at"])
			if err := json.Unmarshal(raw, &until); err != nil || (expiry == nil) != (until == nil) || (expiry != nil && !expiry.Equal(*until)) {
				t.Fatalf("expiry=%v want %v: %v", until, expiry, err)
			}
		}
	}
	if err := db.Model(&maxPlan).Updates(map[string]any{"listed": false, "is_active": false}).Error; err != nil {
		t.Fatal(err)
	}
	check(uintPath(maxPlan.ID), 1, 1, maxPlan)

	past := now.Add(-time.Hour)
	if err := db.Model(&models.MembershipSchedule{}).Where("grant_id = ?", maxGrant.Grant.ID).Updates(map[string]any{
		"start_at": past.Add(-time.Hour), "end_at": past,
	}).Error; err != nil {
		t.Fatal(err)
	}
	check(uintPath(pro.ID), 2, 2, pro)

	if err := db.Model(&models.MembershipSchedule{}).Where("grant_id = ?", proGrant.Grant.ID).Updates(map[string]any{
		"start_at": past.Add(-time.Hour), "end_at": past,
	}).Error; err != nil {
		t.Fatal(err)
	}
	check("free", 1, 1, free)
	check(uintPath(free.ID), 1, 1, free)
}

func TestRevokingManualGrantPreservesPermanentOtherSourceAndPatchRejectsPlanFields(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	seedPlanForUsers(t, db, "free", "{}")
	plus := seedPlanForUsers(t, db, "plus", "{}")
	maxPlan := seedPlanForUsers(t, db, "max", "{}")
	now := time.Now().UTC()

	// 同时持有 Root 人工永久 Plus 与 CDK 永久 Max。
	manualPlus := grantHTTPTestMembership(t, db, user.ID, plus, models.EntitlementSourceRootAssignment, "ra-keep-max-1", 0, now)
	grantHTTPTestMembership(t, db, user.ID, maxPlan, models.EntitlementSourceCDKRedemption, "cdk-keep-max-1", 0, now)

	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	// 旧 PATCH 携带 plan_id=0 必须返回 400 且零副作用。
	badPatch := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{"plan_id": 0}, headers)
	if badPatch.Code != http.StatusBadRequest {
		t.Fatalf("legacy PATCH plan_id=0 = %d, want 400: %s", badPatch.Code, badPatch.Body.String())
	}

	// 通过新 Root 撤销接口撤销人工 Plus，不影响永久 Max 来源。
	revoke := perform(router, http.MethodPost, "/api/admin/users/"+uintPath(user.ID)+"/manual-grants/"+uintPath(manualPlus.Grant.ID)+"/revoke", map[string]any{
		"request_id": "rev-keep-max-1",
		"reason":     "remove redundant manual grant",
	}, headers)
	if revoke.Code != http.StatusOK {
		t.Fatalf("revoke manual plus = %d: %s", revoke.Code, revoke.Body.String())
	}

	for _, filter := range []string{"none", uintPath(maxPlan.ID), "free"} {
		resp := perform(router, http.MethodGet, "/api/admin/users?role=user&plan_id="+filter, nil, headers)
		var list testEnvelope[paginatedResponse[UserDTO]]
		if err := json.Unmarshal(resp.Body.Bytes(), &list); err != nil || resp.Code != http.StatusOK {
			t.Fatalf("filter=%s status=%d: %v", filter, resp.Code, err)
		}
		if filter == "free" {
			if list.Data.Total != 0 {
				t.Fatal("permanent grant matched free")
			}
		} else if list.Data.Total != 1 || len(list.Data.Items) != 1 || list.Data.Items[0].ID != user.ID {
			t.Fatalf("filter=%s total=%d", filter, list.Data.Total)
		}
	}
}

func TestMembershipViewsBatchGrantQueries(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	plus := seedPlanForUsers(t, db, "plus", "{}")
	users := []models.User{{Email: "batch-one@example.test", Role: models.UserRoleUser, Enabled: true}, {Email: "batch-two@example.test", Role: models.UserRoleUser, Enabled: true}}
	if err := db.Create(&users).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	grantHTTPTestMembership(t, db, users[0].ID, plus, models.EntitlementSourceCDKRedemption, "batch-cdk-1", 0, now)
	grantHTTPTestMembership(t, db, users[1].ID, plus, models.EntitlementSourceDonationDraw, "batch-don-1", 0, now)

	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	counts := map[string]int{"membership_schedule": 0, "membership_grants": 0}
	if err := db.Callback().Query().Before("gorm:query").Register("test:count_membership_reads", func(tx *gorm.DB) {
		if _, ok := counts[tx.Statement.Table]; ok {
			counts[tx.Statement.Table]++
		}
	}); err != nil {
		t.Fatal(err)
	}
	resp := perform(router, http.MethodGet, "/api/admin/users?role=user&plan_id="+uintPath(plus.ID), nil, headers)
	var result testEnvelope[paginatedResponse[UserDTO]]
	if err := json.Unmarshal(resp.Body.Bytes(), &result); err != nil || len(result.Data.Items) != 2 {
		t.Fatalf("status=%d count=%d: %v", resp.Code, len(result.Data.Items), err)
	}
	for _, row := range result.Data.Items {
		if row.PlanID != nil || row.EffectivePlanID == nil || *row.EffectivePlanID != plus.ID {
			t.Fatalf("unexpected grant for user %d: %+v", row.ID, row)
		}
	}
	for table, count := range counts {
		if count != 1 {
			t.Fatalf("%s read %d times, want 1 batched query", table, count)
		}
	}
}
