package domainpool

import (
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

type recordingStore struct {
	keys []string
}

func (s *recordingStore) Delete(key string) error {
	s.keys = append(s.keys, key)
	return nil
}

func donateTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := db.AutoMigrate(
		&models.User{},
		&models.Domain{},
		&models.Mailbox{},
		&models.Message{},
		&models.MessageAttachment{},
		&models.InboundSpoolItem{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.WebhookEndpoint{},
		&models.WebhookDelivery{},
		&models.Notification{},
		&models.ExtractorRule{},
		&models.ExtractionResult{},
		&models.DonateDomainLedger{},
		&models.DonateDomainDraw{},
		&models.DonateRewardGrant{},
		&models.DonateRewardSettings{},
		&models.CreditLedger{},
		&models.Plan{},
	); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadSettings(db); err != nil {
		t.Fatal(err)
	}
	return db
}

func ptrUint(v uint) *uint { return &v }

func TestWipePoolDomainClearsFirstPartyAndKeepsScopeAll(t *testing.T) {
	db := donateTestDB(t)
	owner := models.User{Email: "owner@example.test", Role: models.UserRoleUser, Enabled: true}
	boxUser := models.User{Email: "box@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&boxUser).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	d := models.Domain{
		Domain:         "donate.example.test",
		Mode:           models.DomainModePublic,
		OwnerID:        &owner.ID,
		Active:         true,
		MXVerified:     true,
		PoolMembership: models.PoolMembershipIn,
		PoolOrigin:     models.PoolOriginUser,
		DonatedAt:      &now,
	}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	ownerBox := models.Mailbox{OwnerID: owner.ID, Email: "a@donate.example.test", LocalPart: "a", Host: "donate.example.test", DomainID: d.ID}
	otherBox := models.Mailbox{OwnerID: boxUser.ID, Email: "b@donate.example.test", LocalPart: "b", Host: "donate.example.test", DomainID: d.ID}
	if err := db.Create(&ownerBox).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&otherBox).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{
		ID: "msg-1", Recipient: "a@donate.example.test", RecipientLocal: "a", RecipientDomain: "donate.example.test",
		RootDomain: "donate.example.test", DomainID: &d.ID, OwnerID: &owner.ID, MailboxID: &ownerBox.ID,
		FromAddress: "from@example.test", Subject: "hi", RawStorageKey: "eml/msg-1.eml", ExpiresAt: now.Add(time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	att := models.MessageAttachment{ID: "att-1", MessageID: msg.ID, Sequence: 1, StorageKey: "attachments/msg-1/001.bin"}
	if err := db.Create(&att).Error; err != nil {
		t.Fatal(err)
	}
	spool := models.InboundSpoolItem{
		Recipient: "a@donate.example.test", DomainID: &d.ID, RawStorageKey: "spool/raw-1.eml",
		Status: models.SpoolStatusPending, MaxAttempts: 8,
	}
	if err := db.Create(&spool).Error; err != nil {
		t.Fatal(err)
	}
	share := models.ShareLink{OwnerID: owner.ID, TokenHash: "h", TokenPrefix: "pref", ResourceType: models.ShareResourceTypeMailbox, MailboxID: &ownerBox.ID}
	if err := db.Create(&share).Error; err != nil {
		t.Fatal(err)
	}
	domainHook := models.WebhookEndpoint{OwnerID: owner.ID, Name: "domain", URL: "https://example.test/d", Secret: "s", SecretPreview: "s***", EventsJSON: `["message.received"]`, Scope: models.WebhookScopeDomain, DomainID: &d.ID}
	mailboxHook := models.WebhookEndpoint{OwnerID: owner.ID, Name: "box", URL: "https://example.test/m", Secret: "s", SecretPreview: "s***", EventsJSON: `["message.received"]`, Scope: models.WebhookScopeMailbox, MailboxID: &ownerBox.ID}
	allHook := models.WebhookEndpoint{OwnerID: owner.ID, Name: "all", URL: "https://example.test/a", Secret: "s", SecretPreview: "s***", EventsJSON: `["message.received"]`, Scope: models.WebhookScopeAll, DomainID: &d.ID}
	if err := db.Create(&domainHook).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&mailboxHook).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&allHook).Error; err != nil {
		t.Fatal(err)
	}
	rule := models.ExtractorRule{OwnerID: &owner.ID, Name: "code", Pattern: `\d{6}`, ResultMode: "first_match"}
	if err := db.Create(&rule).Error; err != nil {
		t.Fatal(err)
	}
	grant := models.DonateRewardGrant{UserID: owner.ID, DrawID: 9, Kind: models.DonateRewardKindQuotaDelta, Dimension: "api_call_daily", Delta: 100}
	if err := db.Create(&grant).Error; err != nil {
		t.Fatal(err)
	}
	credit := models.CreditLedger{UserID: owner.ID, DeltaCents: 100, Reason: models.CreditReasonDonateReward, RefID: "donate-draw-9"}
	if err := db.Create(&credit).Error; err != nil {
		t.Fatal(err)
	}
	ledger := models.DonateDomainLedger{
		UserID: owner.ID, Domain: d.Domain, DomainID: &d.ID, Stage: models.DonateStageJunior,
		DrawsAvailable: 2, Status: models.DonateLedgerActive, EligibleFrom: now,
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}

	store := &recordingStore{}
	result, err := ExecuteWipe(db, store, d, models.DonateWipeReasonMX)
	if err != nil {
		t.Fatal(err)
	}
	if !contains(store.keys, "eml/msg-1.eml") || !contains(store.keys, "attachments/msg-1/001.bin") || !contains(store.keys, "spool/raw-1.eml") {
		t.Fatalf("blob keys = %v", store.keys)
	}
	if result.Stats.Mailboxes != 2 || !result.Stats.ExitCountAdded {
		t.Fatalf("stats = %+v", result.Stats)
	}

	var domains int64
	db.Model(&models.Domain{}).Count(&domains)
	if domains != 0 {
		t.Fatalf("domain rows = %d", domains)
	}
	var mailboxes int64
	db.Model(&models.Mailbox{}).Count(&mailboxes)
	if mailboxes != 0 {
		t.Fatalf("mailbox rows = %d", mailboxes)
	}
	var messages int64
	db.Unscoped().Model(&models.Message{}).Count(&messages)
	if messages != 0 {
		t.Fatalf("message rows = %d", messages)
	}
	var spools int64
	db.Model(&models.InboundSpoolItem{}).Count(&spools)
	if spools != 0 {
		t.Fatalf("spool rows = %d", spools)
	}
	var shares int64
	db.Model(&models.ShareLink{}).Count(&shares)
	if shares != 0 {
		t.Fatalf("share rows = %d", shares)
	}
	var domainHooks, mailboxHooks, allHooks int64
	db.Model(&models.WebhookEndpoint{}).Where("scope = ?", models.WebhookScopeDomain).Count(&domainHooks)
	db.Model(&models.WebhookEndpoint{}).Where("scope = ?", models.WebhookScopeMailbox).Count(&mailboxHooks)
	db.Model(&models.WebhookEndpoint{}).Where("scope = ?", models.WebhookScopeAll).Count(&allHooks)
	if domainHooks != 0 || mailboxHooks != 0 || allHooks != 1 {
		t.Fatalf("hooks domain=%d mailbox=%d all=%d", domainHooks, mailboxHooks, allHooks)
	}
	var rules int64
	db.Model(&models.ExtractorRule{}).Count(&rules)
	if rules != 1 {
		t.Fatalf("extractor rules = %d", rules)
	}
	var grants int64
	db.Model(&models.DonateRewardGrant{}).Count(&grants)
	if grants != 1 {
		t.Fatalf("grants = %d", grants)
	}
	var credits int64
	db.Model(&models.CreditLedger{}).Count(&credits)
	if credits != 1 {
		t.Fatalf("credits = %d", credits)
	}

	var updatedOwner, updatedBox models.User
	if err := db.First(&updatedOwner, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&updatedBox, boxUser.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updatedOwner.QuotaForfeitMailboxes != 1 || updatedOwner.QuotaForfeitDomains != 1 {
		t.Fatalf("owner forfeit boxes=%d domains=%d", updatedOwner.QuotaForfeitMailboxes, updatedOwner.QuotaForfeitDomains)
	}
	if updatedBox.QuotaForfeitMailboxes != 1 || updatedBox.QuotaForfeitDomains != 0 {
		t.Fatalf("box user forfeit boxes=%d domains=%d", updatedBox.QuotaForfeitMailboxes, updatedBox.QuotaForfeitDomains)
	}
	if updatedOwner.DonateExitCount != 1 {
		t.Fatalf("exit count = %d", updatedOwner.DonateExitCount)
	}
	var updatedLedger models.DonateDomainLedger
	if err := db.First(&updatedLedger, ledger.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updatedLedger.Status != models.DonateLedgerExitedMX || updatedLedger.DrawsAvailable != 0 || updatedLedger.DomainID != nil {
		t.Fatalf("ledger = %+v", updatedLedger)
	}
}

func TestWipeAdminKickDoesNotIncrementExitCount(t *testing.T) {
	db := donateTestDB(t)
	owner := models.User{Email: "kick@example.test", Role: models.UserRoleUser, Enabled: true, DonateExitCount: 1}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	d := models.Domain{
		Domain: "kick.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser, DonatedAt: &now,
	}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := ExecuteWipe(db, &recordingStore{}, d, models.DonateWipeReasonAdmin); err != nil {
		t.Fatal(err)
	}
	var updated models.User
	if err := db.First(&updated, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.DonateExitCount != 1 || updated.DonateBlocked {
		t.Fatalf("kick must not +1: %+v", updated)
	}
}

func TestWipeSiteOwnedDoesNotForfeitDomainOnUsers(t *testing.T) {
	db := donateTestDB(t)
	admin := models.User{Email: "admin@example.test", Role: models.UserRoleAdmin, Enabled: true}
	boxUser := models.User{Email: "renter@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&boxUser).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{
		Domain: "site.example.test", Mode: models.DomainModePublic, OwnerID: &admin.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite,
	}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	box := models.Mailbox{OwnerID: boxUser.ID, Email: "x@site.example.test", LocalPart: "x", Host: "site.example.test", DomainID: d.ID}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := ExecuteWipe(db, &recordingStore{}, d, models.DonateWipeReasonAdmin); err != nil {
		t.Fatal(err)
	}
	var updated models.User
	if err := db.First(&updated, boxUser.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.QuotaForfeitMailboxes != 1 || updated.QuotaForfeitDomains != 0 || updated.DonateExitCount != 0 {
		t.Fatalf("site kick forfeit = %+v", updated)
	}
}

func TestWipeRejectsMembershipNone(t *testing.T) {
	db := donateTestDB(t)
	owner := models.User{Email: "private@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{
		Domain: "private.example.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipNone,
	}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	_, err := ExecuteWipe(db, &recordingStore{}, d, models.DonateWipeReasonMX)
	if !errorsIs(err, ErrNotInPool) {
		t.Fatalf("err = %v", err)
	}
	var still models.Domain
	if err := db.First(&still, d.ID).Error; err != nil {
		t.Fatal(err)
	}
}

func TestLeavePoolKeepsRowsAndDoesNotForfeit(t *testing.T) {
	db := donateTestDB(t)
	owner := models.User{Email: "leave@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	d := models.Domain{
		Domain: "leave.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser, DonatedAt: &now,
	}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	box := models.Mailbox{OwnerID: owner.ID, Email: "a@leave.example.test", LocalPart: "a", Host: "leave.example.test", DomainID: d.ID}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{
		ID: "leave-msg", Recipient: "a@leave.example.test", RecipientLocal: "a", RecipientDomain: "leave.example.test",
		RootDomain: "leave.example.test", DomainID: &d.ID, FromAddress: "from@example.test", Subject: "hi", ExpiresAt: now.Add(time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	ledger := models.DonateDomainLedger{
		UserID: owner.ID, Domain: d.Domain, DomainID: &d.ID, Stage: models.DonateStageJunior,
		DrawsAvailable: 3, Status: models.DonateLedgerActive, EligibleFrom: now,
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error { return LeavePool(tx, d) }); err != nil {
		t.Fatal(err)
	}
	var updated models.Domain
	if err := db.First(&updated, d.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.PoolMembership != models.PoolMembershipNone || updated.PoolOrigin != "" || updated.DonatedAt != nil {
		t.Fatalf("leave pool domain = %+v", updated)
	}
	var boxes, messages int64
	db.Model(&models.Mailbox{}).Count(&boxes)
	db.Model(&models.Message{}).Count(&messages)
	if boxes != 1 || messages != 1 {
		t.Fatalf("leave must keep rows boxes=%d messages=%d", boxes, messages)
	}
	var updatedUser models.User
	db.First(&updatedUser, owner.ID)
	if updatedUser.DonateExitCount != 0 || updatedUser.QuotaForfeitMailboxes != 0 || updatedUser.QuotaForfeitDomains != 0 {
		t.Fatalf("leave must not forfeit: %+v", updatedUser)
	}
	var updatedLedger models.DonateDomainLedger
	db.First(&updatedLedger, ledger.ID)
	if updatedLedger.Status != models.DonateLedgerExitedUser || updatedLedger.DrawsAvailable != 0 {
		t.Fatalf("leave ledger = %+v", updatedLedger)
	}
}

func TestWipeWrongIDDoesNotDeleteOtherDomain(t *testing.T) {
	db := donateTestDB(t)
	owner := models.User{Email: "keep@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	keep := models.Domain{Domain: "keep.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser}
	if err := db.Create(&keep).Error; err != nil {
		t.Fatal(err)
	}
	_, err := ExecuteWipe(db, &recordingStore{}, models.Domain{ID: keep.ID + 99}, models.DonateWipeReasonMX)
	if !errorsIs(err, ErrDomainGone) {
		t.Fatalf("err = %v", err)
	}
	var count int64
	db.Model(&models.Domain{}).Count(&count)
	if count != 1 {
		t.Fatalf("kept domains = %d", count)
	}
}

func TestGrantPrizePlanSetsExpiresAt(t *testing.T) {
	db := donateTestDB(t)
	user := models.User{Email: "prize@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{Code: models.PlanCodePlus, Name: "plus", IsActive: true, QuotaJSON: `{"mailboxes_total":10}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	ledger := models.DonateDomainLedger{
		UserID: user.ID, Domain: "prize.example.test", Stage: models.DonateStageJunior,
		Status: models.DonateLedgerActive, EligibleFrom: time.Now(),
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}

	timed := models.DonateDomainDraw{
		LedgerID: ledger.ID, UserID: user.ID, Stage: models.DonateStageJunior,
		PrizeID: "plus-7", PrizeKind: models.DonatePrizePlan, Granted: true,
	}
	if err := db.Create(&timed).Error; err != nil {
		t.Fatal(err)
	}
	before := time.Now()
	if err := grantPrize(db, &ledger, timed, PrizeSpec{
		ID: "plus-7", Kind: models.DonatePrizePlan, PlanID: plan.ID, PlanDays: 7,
	}); err != nil {
		t.Fatal(err)
	}
	after := time.Now()
	var grant models.DonateRewardGrant
	if err := db.Where("draw_id = ?", timed.ID).First(&grant).Error; err != nil {
		t.Fatal(err)
	}
	if grant.ExpiresAt == nil {
		t.Fatal("PlanDays>0 must set ExpiresAt")
	}
	wantMin := before.AddDate(0, 0, 7).Add(-time.Second)
	wantMax := after.AddDate(0, 0, 7).Add(time.Second)
	if grant.ExpiresAt.Before(wantMin) || grant.ExpiresAt.After(wantMax) {
		t.Fatalf("expires=%s want between %s and %s", grant.ExpiresAt, wantMin, wantMax)
	}

	permanent := models.DonateDomainDraw{
		LedgerID: ledger.ID, UserID: user.ID, Stage: models.DonateStageJunior,
		PrizeID: "plus-perm", PrizeKind: models.DonatePrizePlan, Granted: true,
	}
	if err := db.Create(&permanent).Error; err != nil {
		t.Fatal(err)
	}
	if err := grantPrize(db, &ledger, permanent, PrizeSpec{
		ID: "plus-perm", Kind: models.DonatePrizePlan, PlanID: plan.ID, PlanDays: 0,
	}); err != nil {
		t.Fatal(err)
	}
	var forever models.DonateRewardGrant
	if err := db.Where("draw_id = ?", permanent.ID).First(&forever).Error; err != nil {
		t.Fatal(err)
	}
	if forever.ExpiresAt != nil {
		t.Fatalf("PlanDays=0 must be permanent, got %v", forever.ExpiresAt)
	}
}

func TestUsedHelpersDocumentForfeit(t *testing.T) {
	user := models.User{QuotaForfeitMailboxes: 2, QuotaForfeitDomains: 1}
	if got := UsedMailboxesTotal(3, user); got != 5 {
		t.Fatalf("mailboxes used = %d", got)
	}
	if got := UsedDomains(0, user); got != 1 {
		t.Fatalf("domains used = %d", got)
	}
}

func contains(keys []string, want string) bool {
	for _, key := range keys {
		if key == want {
			return true
		}
	}
	return false
}

func errorsIs(err, target error) bool {
	return err != nil && (err == target || err.Error() == target.Error() || unwrapIs(err, target))
}

func unwrapIs(err, target error) bool {
	type unwrap interface{ Unwrap() error }
	for err != nil {
		if err == target {
			return true
		}
		u, ok := err.(unwrap)
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}
