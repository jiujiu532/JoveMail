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
	now := time.Now()
	past, later := now.Add(-time.Hour), now.Add(time.Hour)
	if err := db.Model(&user).Updates(map[string]any{"plan_id": plus.ID, "plan_expires_at": past}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := quota.ExtendMembership(tx, user.ID, pro.ID, 7, nil, now)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	reward := models.DonateRewardGrant{UserID: user.ID, Kind: models.DonateRewardKindPlan, PlanID: &maxPlan.ID, ExpiresAt: &later}
	if err := db.Create(&reward).Error; err != nil {
		t.Fatal(err)
	}
	other := quotaEnforcementUser(t, db, "other@example.test", &pro, models.UserRoleUser)
	if err := db.Model(&other).Update("created_at", now.Add(time.Minute)).Error; err != nil {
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
			if row["id"] != float64(user.ID) || row["plan_id"] != float64(plus.ID) || row["effective_plan_id"] != float64(want.ID) || row["effective_plan_name"] != want.Name {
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
	if err := db.Model(&reward).Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	check(uintPath(pro.ID), 2, 2, pro)
	if err := db.Model(&models.UserPlanGrant{}).Where("user_id = ?", user.ID).Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	check("free", 1, 1, free)
	check(uintPath(free.ID), 1, 1, free)
}

func TestClearingAssignmentPreservesPermanentMembership(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	seedPlanForUsers(t, db, "free", "{}")
	plus := seedPlanForUsers(t, db, "plus", "{}")
	maxPlan := seedPlanForUsers(t, db, "max", "{}")
	if err := db.Model(&user).Update("plan_id", plus.ID).Error; err != nil {
		t.Fatal(err)
	}
	reward := models.DonateRewardGrant{UserID: user.ID, Kind: models.DonateRewardKindPlan, PlanID: &maxPlan.ID}
	if err := db.Create(&reward).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	patch := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{"plan_id": 0}, headers)
	var result testEnvelope[UserDTO]
	if err := json.Unmarshal(patch.Body.Bytes(), &result); err != nil || result.Data.PlanID != nil || result.Data.EffectivePlanID == nil || *result.Data.EffectivePlanID != maxPlan.ID || result.Data.EffectivePlanExpiresAt != nil {
		t.Fatalf("clear assignment status=%d: %v", patch.Code, err)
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
	if err := db.Create(&models.UserPlanGrant{UserID: users[0].ID, PlanID: plus.ID}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateRewardGrant{UserID: users[1].ID, Kind: models.DonateRewardKindPlan, PlanID: &plus.ID}).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	counts := map[string]int{"user_plan_grants": 0, "donate_reward_grants": 0}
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
			t.Fatalf("unexpected grant for user %d", row.ID)
		}
	}
	for table, count := range counts {
		if count != 1 {
			t.Fatalf("%s read %d times", table, count)
		}
	}
}
