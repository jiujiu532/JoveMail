package httpapi

import (
	"testing"

	"jovemail/internal/messagekit"
	"jovemail/internal/models"
)

func TestScopeInboxMessagesForOwnerExcludesRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	ownerID := uint(1)
	connectionID := uint(2)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "owner@private.test"}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, Recipient: "owner@private.test", RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	var messages []models.Message
	handler := &Handler{DB: db}
	owner := messagekit.OwnerInfo{OwnerID: ownerID, Source: messagekit.OwnerSourcePrivateDomain}
	if err := handler.scopeInboxMessagesForOwner(db, local.Recipient, owner).Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("local inbox messages = %#v, want only %q", messages, local.ID)
	}
}

func TestScopeInboxMessagesForMailboxExcludesRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	ownerID := uint(1)
	mailbox := models.Mailbox{OwnerID: ownerID, Email: "owner@private.test"}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	connectionID := uint(2)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, MailboxID: &mailbox.ID, Recipient: mailbox.Email}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, MailboxID: &mailbox.ID, Recipient: mailbox.Email, RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	var messages []models.Message
	handler := &Handler{DB: db}
	if err := handler.scopeInboxMessagesForMailbox(db, mailbox).Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("mailbox inbox messages = %#v, want only %q", messages, local.ID)
	}
}

func TestScopeInboxMessagesForOwnerWithMailboxExcludesRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	ownerID := uint(1)
	mailbox := models.Mailbox{OwnerID: ownerID, Email: "owner@private.test"}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	connectionID := uint(2)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, MailboxID: &mailbox.ID, Recipient: mailbox.Email}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, MailboxID: &mailbox.ID, Recipient: mailbox.Email, RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{DB: db}
	owner := messagekit.OwnerInfo{OwnerID: ownerID, Source: messagekit.OwnerSourceMailbox, MailboxID: &mailbox.ID}
	var messages []models.Message
	if err := handler.scopeInboxMessagesForOwner(db, mailbox.Email, owner).Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("owner mailbox scope = %#v, want only %q", messages, local.ID)
	}
}

func TestActorCanAccessMessageRejectsRemoteImported(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	connectionID := uint(9)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "owner@private.test"}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, Recipient: "owner@private.test", RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{DB: db}
	actor := &requestActor{User: &user}
	okLocal, err := handler.actorCanAccessMessage(actor, local)
	if err != nil || !okLocal {
		t.Fatalf("local access = %v err=%v, want true", okLocal, err)
	}
	okRemote, err := handler.actorCanAccessMessage(actor, remote)
	if err != nil {
		t.Fatal(err)
	}
	if okRemote {
		t.Fatal("remote-imported message must not pass first-party actorCanAccessMessage")
	}
}

func TestScopeInboxAndActorRejectPublicMailboxMessages(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	box := models.PublicMailbox{OwnerID: ownerID, SourceID: models.PublicSourceGuerrilla, Address: "temp@guerrillamail.com"}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "owner@private.test"}
	publicMsg := models.Message{ID: "public-message", OwnerID: &ownerID, Recipient: "owner@private.test", PublicMailboxID: &box.ID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&publicMsg).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{DB: db}
	owner := messagekit.OwnerInfo{OwnerID: ownerID, Source: messagekit.OwnerSourcePrivateDomain}
	var messages []models.Message
	if err := handler.scopeInboxMessagesForOwner(db, local.Recipient, owner).Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("owner inbox = %#v, want only %q", messages, local.ID)
	}

	actor := &requestActor{User: &user}
	okLocal, err := handler.actorCanAccessMessage(actor, local)
	if err != nil || !okLocal {
		t.Fatalf("local access = %v err=%v, want true", okLocal, err)
	}
	okPublic, err := handler.actorCanAccessMessage(actor, publicMsg)
	if err != nil {
		t.Fatal(err)
	}
	if okPublic {
		t.Fatal("public mailbox message must not pass first-party actorCanAccessMessage")
	}
}

func TestDeleteMailboxLeavesRemoteImportedMessages(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain: "private.test", Mode: models.DomainModePrivate, OwnerID: &user.ID,
		Active: true, MXVerified: true, VerificationToken: "tok",
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: user.ID, Email: "owner@private.test", LocalPart: "owner", Host: "private.test", DomainID: domain.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	connectionID := uint(3)
	local := models.Message{ID: "local-message", OwnerID: &user.ID, MailboxID: &mailbox.ID, Recipient: mailbox.Email, DomainID: &domain.ID, RootDomain: domain.Domain}
	remote := models.Message{ID: "remote-message", OwnerID: &user.ID, Recipient: mailbox.Email, RemoteConnectionID: &connectionID, RootDomain: domain.Domain}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	// Replicate the deleteMailbox message predicate used in production.
	messageQuery := db.Model(&models.Message{}).Where(
		"remote_connection_id IS NULL AND public_mailbox_id IS NULL AND (mailbox_id = ? OR (owner_id = ? AND recipient = ?) OR (owner_id IS NULL AND recipient = ?))",
		mailbox.ID, mailbox.OwnerID, mailbox.Email, mailbox.Email,
	)
	if err := messageQuery.Unscoped().Delete(&models.Message{}).Error; err != nil {
		t.Fatal(err)
	}

	var remaining int64
	if err := db.Model(&models.Message{}).Where("id = ?", remote.ID).Count(&remaining).Error; err != nil {
		t.Fatal(err)
	}
	if remaining != 1 {
		t.Fatalf("remote message remaining=%d, want 1", remaining)
	}
	var localLeft int64
	if err := db.Model(&models.Message{}).Where("id = ?", local.ID).Count(&localLeft).Error; err != nil {
		t.Fatal(err)
	}
	if localLeft != 0 {
		t.Fatalf("local message remaining=%d, want 0", localLeft)
	}
}

func TestDeleteDomainWithDependentsLeavesRemoteImportedMessages(t *testing.T) {
	db := httpTestDB(t)
	if err := db.AutoMigrate(
		&models.MessageAttachment{},
		&models.ExtractionResult{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.WebhookEndpoint{},
		&models.WebhookDelivery{},
		&models.Notification{},
	); err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "domain-owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain: "split-private.test", Mode: models.DomainModePrivate, OwnerID: &user.ID,
		Active: true, MXVerified: false, VerificationToken: "tok-wait",
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{
		OwnerID: user.ID, Email: "box@split-private.test", LocalPart: "box",
		Host: "split-private.test", DomainID: domain.ID,
	}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	connectionID := uint(11)
	local := models.Message{
		ID: "domain-local-message", OwnerID: &user.ID, MailboxID: &mailbox.ID,
		Recipient: mailbox.Email, DomainID: &domain.ID, RootDomain: domain.Domain,
	}
	// Remote import may share the same root_domain label but must not be first-party deleted.
	remote := models.Message{
		ID: "domain-remote-message", OwnerID: &user.ID, Recipient: "remote@gmail.com",
		RemoteConnectionID: &connectionID, RootDomain: domain.Domain,
	}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.ExtractionResult{
		MessageID: local.ID, RuleID: 1, RuleName: "r", Label: "l", SourceField: "subject", Value: "v",
	}).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{DB: db}
	if err := handler.deleteDomainWithDependents(domain); err != nil {
		t.Fatalf("deleteDomainWithDependents: %v", err)
	}

	var localLeft, remoteLeft, extractLeft, mailboxLeft, domainLeft int64
	if err := db.Model(&models.Message{}).Where("id = ?", local.ID).Count(&localLeft).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.Message{}).Where("id = ?", remote.ID).Count(&remoteLeft).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.ExtractionResult{}).Where("message_id = ?", local.ID).Count(&extractLeft).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.Mailbox{}).Where("id = ?", mailbox.ID).Count(&mailboxLeft).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.Domain{}).Where("id = ?", domain.ID).Count(&domainLeft).Error; err != nil {
		t.Fatal(err)
	}
	if localLeft != 0 || extractLeft != 0 || mailboxLeft != 0 || domainLeft != 0 {
		t.Fatalf("first-party leftovers local=%d extract=%d mailbox=%d domain=%d", localLeft, extractLeft, mailboxLeft, domainLeft)
	}
	if remoteLeft != 1 {
		t.Fatalf("remote-imported message remaining=%d, want 1", remoteLeft)
	}
}
