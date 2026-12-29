package quota

import (
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestInboundPolicyUsesWholePlanOverrideSiteAndAcceptance(t *testing.T) {
	db := openQuotaTestDB(t)
	free := seedPlan(t, db, "free", `{"mailbox_retention_days":7,"message_size_mb":5}`)
	pro := seedPlan(t, db, "pro", `{"mailbox_retention_days":90,"message_size_mb":25}`)
	start := time.Date(2026, 12, 31, 23, 50, 0, 0, time.UTC)
	end := start.Add(30 * time.Minute)
	u := quotaUser(t, db, nil)
	grantTestEntitlement(t, db, u.ID, pro, models.EntitlementSourceRootAssignment, "ra-inb-1", models.EntitlementTermFinite, nil, int64Ptr(1800), start)

	site := InboundPolicy{MaxMessageBytes: 10 << 20, MaxAttachmentBytes: 8 << 20, Retention: 30 * 24 * time.Hour}
	first, err := ResolveInbound(db, u.ID, site, start)
	if err != nil || first != site {
		t.Fatalf("site cap %+v %v", first, err)
	}
	after, err := ResolveInbound(db, u.ID, site, end)
	if err != nil || after.MaxMessageBytes != 5<<20 || after.MaxAttachmentBytes != 5<<20 || after.Retention != 7*24*time.Hour {
		t.Fatalf("free limits %+v %v", after, err)
	}
	if before := first.ExpiresAt(start, nil); before == nil || !before.Equal(start.Add(30*24*time.Hour)) {
		t.Fatalf("accepted expiry %v", before)
	}
	if before := first.ExpiresAt(start, &end); before == nil || !before.Equal(end) {
		t.Fatalf("mailbox expiry %v", before)
	}
	if err := db.Create(&models.UserQuotaOverride{UserID: u.ID, Dimension: string(DimMessageSizeMB), Limit: 2}).Error; err != nil {
		t.Fatal(err)
	}
	personal, err := ResolveInbound(db, u.ID, site, start)
	if err != nil || personal.MaxMessageBytes != 2<<20 || personal.MaxAttachmentBytes != 2<<20 {
		t.Fatalf("override %+v %v", personal, err)
	}
	free.QuotaJSON = `{}`
	if err := db.Model(&free).Update("quota_json", `{}`).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := PublishPlanBenefitVersionIfChanged(db, &free, 1, end); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.UserQuotaOverride{}).Where("user_id = ?", u.ID).Update("quota_limit", 0).Error; err != nil {
		t.Fatal(err)
	}
	unlimited, err := ResolveInbound(db, u.ID, site, end)
	if err != nil || unlimited != site {
		t.Fatalf("unlimited still capped %+v %v", unlimited, err)
	}
}
