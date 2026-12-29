package domainpool

import (
	"errors"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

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
		&models.DonateAccount{}, &models.DonateViolation{}, &models.WalletOperation{}, &models.APICallHold{}, &models.UserPlanGrant{},
		&models.DonateDomainDraw{},
		&models.DonateRewardGrant{},
		&models.DonateRewardSettings{},
		&models.CreditLedger{},
		&models.Order{},
		&models.Plan{},
		&models.UserQuotaOverride{},
		&models.SystemQuotaSettings{},
		&models.UserAddonGrant{},
		&models.PlanBenefitVersion{},
		&models.CDKIssueSpec{},
		&models.RootAssignment{},
		&models.MembershipGrant{},
		&models.MembershipSchedule{},
		&models.MembershipRevocation{},
		&models.SiteCalendar{},
	); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_donate_draws_user_req ON donate_domain_draws(user_id, request_id) WHERE request_id IS NOT NULL`).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := LoadSettings(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.DonateRewardSettings{}).Where("id = ?", 1).Update("machine_json", testMachine).Error; err != nil {
		t.Fatal(err)
	}
	return db
}

const testMachine = `{"base_cents":103,"base_api_calls":101,"base_draws":3,"levels":[{"name":"first","days":0,"factor_bps":10000},{"name":"next","days":10,"factor_bps":15000}],"prizes":[{"id":"blank","kind":"empty","weight":1}]}`

func ptrUint(v uint) *uint { return &v }

func TestRemovalPreservesFirstPartyRowsBlobsAndAwards(t *testing.T) {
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
	domainHook := models.WebhookEndpoint{OwnerID: owner.ID, Name: "domain", URL: "https://example.test/d", EventsJSON: `["message.received"]`, Scope: models.WebhookScopeDomain, DomainID: &d.ID}
	mailboxHook := models.WebhookEndpoint{OwnerID: owner.ID, Name: "box", URL: "https://example.test/m", EventsJSON: `["message.received"]`, Scope: models.WebhookScopeMailbox, MailboxID: &ownerBox.ID}
	allHook := models.WebhookEndpoint{OwnerID: owner.ID, Name: "all", URL: "https://example.test/a", EventsJSON: `["message.received"]`, Scope: models.WebhookScopeAll, DomainID: &d.ID}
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
		RewardDraws: 2, Status: models.DonateLedgerActive, EligibleFrom: now,
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}

	if err := db.Transaction(func(tx *gorm.DB) error { return ExitAt(tx, d, models.DonateWipeReasonAdmin, now) }); err != nil {
		t.Fatal(err)
	}
	var attachment models.MessageAttachment
	if err := db.First(&attachment, "id = ?", att.ID).Error; err != nil || attachment.StorageKey != att.StorageKey {
		t.Fatal("attachment lost")
	}
	if err := db.First(&msg, "id = ?", msg.ID).Error; err != nil || msg.RawStorageKey != "eml/msg-1.eml" {
		t.Fatal("original message lost")
	}
	var domains int64
	db.Model(&models.Domain{}).Count(&domains)
	if domains != 1 {
		t.Fatalf("domain rows = %d", domains)
	}
	var mailboxes int64
	db.Model(&models.Mailbox{}).Count(&mailboxes)
	if mailboxes != 2 {
		t.Fatalf("mailbox rows = %d", mailboxes)
	}
	var messages int64
	db.Unscoped().Model(&models.Message{}).Count(&messages)
	if messages != 1 {
		t.Fatalf("message rows = %d", messages)
	}
	var spools int64
	db.Model(&models.InboundSpoolItem{}).Count(&spools)
	if spools != 1 {
		t.Fatalf("spool rows = %d", spools)
	}
	var shares int64
	db.Model(&models.ShareLink{}).Count(&shares)
	if shares != 1 {
		t.Fatalf("share rows = %d", shares)
	}
	var domainHooks, mailboxHooks, allHooks int64
	db.Model(&models.WebhookEndpoint{}).Where("scope = ?", models.WebhookScopeDomain).Count(&domainHooks)
	db.Model(&models.WebhookEndpoint{}).Where("scope = ?", models.WebhookScopeMailbox).Count(&mailboxHooks)
	db.Model(&models.WebhookEndpoint{}).Where("scope = ?", models.WebhookScopeAll).Count(&allHooks)
	if domainHooks != 1 || mailboxHooks != 1 || allHooks != 1 {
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
	if updatedOwner.QuotaForfeitMailboxes != 0 || updatedOwner.QuotaForfeitDomains != 0 {
		t.Fatalf("owner forfeit boxes=%d domains=%d", updatedOwner.QuotaForfeitMailboxes, updatedOwner.QuotaForfeitDomains)
	}
	if updatedBox.QuotaForfeitMailboxes != 0 || updatedBox.QuotaForfeitDomains != 0 {
		t.Fatalf("box user forfeit boxes=%d domains=%d", updatedBox.QuotaForfeitMailboxes, updatedBox.QuotaForfeitDomains)
	}
	if updatedOwner.DonateExitCount != 0 {
		t.Fatalf("exit count = %d", updatedOwner.DonateExitCount)
	}
	var updatedLedger models.DonateDomainLedger
	if err := db.First(&updatedLedger, ledger.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updatedLedger.Status != models.DonateLedgerExitedAdmin || updatedLedger.RewardDraws != 2 || updatedLedger.DomainID == nil {
		t.Fatalf("ledger = %+v", updatedLedger)
	}
}

func TestRemovalAdminKickDoesNotIncrementExitCount(t *testing.T) {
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
	if err := db.Transaction(func(tx *gorm.DB) error { return ExitAt(tx, d, models.DonateWipeReasonAdmin, time.Now()) }); err != nil {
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

func TestRemovalSiteOwnedDoesNotForfeitDomainOnUsers(t *testing.T) {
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
	if err := db.Transaction(func(tx *gorm.DB) error { return ExitAt(tx, d, models.DonateWipeReasonAdmin, time.Now()) }); err != nil {
		t.Fatal(err)
	}
	var updated models.User
	if err := db.First(&updated, boxUser.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.QuotaForfeitMailboxes != 0 || updated.QuotaForfeitDomains != 0 || updated.DonateExitCount != 0 {
		t.Fatalf("site kick forfeit = %+v", updated)
	}
}

func TestRemovalRejectsMembershipNone(t *testing.T) {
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
	err := ExitAt(db, d, models.DonateWipeReasonAdmin, time.Now())
	if !errors.Is(err, ErrNotInPool) {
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
		RewardDraws: 3, Status: models.DonateLedgerActive, EligibleFrom: now,
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error { return LeavePool(tx, d, ledger.ID) }); err != nil {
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
	if updatedLedger.Status != models.DonateLedgerExitedUser || updatedLedger.RewardDraws != 3 {
		t.Fatalf("leave ledger = %+v", updatedLedger)
	}
}

func TestRemovalWrongIDDoesNotDeleteOtherDomain(t *testing.T) {
	db := donateTestDB(t)
	owner := models.User{Email: "keep@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	keep := models.Domain{Domain: "keep.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser}
	if err := db.Create(&keep).Error; err != nil {
		t.Fatal(err)
	}
	err := ExitAt(db, models.Domain{ID: keep.ID + 99}, models.DonateWipeReasonAdmin, time.Now())
	if !errors.Is(err, ErrDomainGone) {
		t.Fatalf("err = %v", err)
	}
	var count int64
	db.Model(&models.Domain{}).Count(&count)
	if count != 1 {
		t.Fatalf("kept domains = %d", count)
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
