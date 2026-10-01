package messagekit

import (
	"testing"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func testMessageDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.User{}, &models.PublicMailbox{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	return db
}

// 回归缺陷 #6：ScopeOwnedMessages 必须排除远程（Gmail/Outlook）导入邮件，
// 否则首方统计接口（/api/stats、/api/stats/timeseries）会把远程邮件计入首方口径。
func TestScopeOwnedMessagesExcludesRemoteMessages(t *testing.T) {
	db := testMessageDB(t)
	ownerID := uint(1)
	connectionID := uint(2)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "owner@private.test"}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, Recipient: "owner@gmail.com", RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	var messages []models.Message
	query := ScopeOwnedMessages(db, db.Model(&models.Message{}), ownerID)
	if err := query.Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("ScopeOwnedMessages = %#v, want only %q", messages, local.ID)
	}
}

func TestScopeOwnedMessagesExcludesPublicMailboxMessages(t *testing.T) {
	db := testMessageDB(t)
	ownerID := uint(1)
	publicMailboxID := uint(9)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "owner@private.test"}
	publicMsg := models.Message{ID: "public-message", OwnerID: &ownerID, Recipient: "temp@guerrillamail.com", PublicMailboxID: &publicMailboxID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&publicMsg).Error; err != nil {
		t.Fatal(err)
	}

	var messages []models.Message
	query := ScopeOwnedMessages(db, db.Model(&models.Message{}), ownerID)
	if err := query.Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("ScopeOwnedMessages = %#v, want only %q", messages, local.ID)
	}
}
