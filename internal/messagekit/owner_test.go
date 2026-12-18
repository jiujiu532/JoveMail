package messagekit

import (
	"testing"
	"time"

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
	if err := db.AutoMigrate(&models.User{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestMailboxOwnershipAcrossTimeZones(t *testing.T) {
	db := testMessageDB(t)
	if err := db.AutoMigrate(&models.Mailbox{}); err != nil {
		t.Fatal(err)
	}
	owner := uint(7)
	for _, tc := range []struct {
		name   string
		offset int
		delta  time.Duration
		active bool
	}{
		{"expired", 14, -time.Hour, false},
		{"live", -12, time.Hour, true},
	} {
		end := time.Now().Add(tc.delta).In(time.FixedZone(tc.name, tc.offset*3600))
		box := models.Mailbox{OwnerID: owner, Email: tc.name + "@example.test", ExpiresAt: &end}
		if err := db.Create(&box).Error; err != nil {
			t.Fatal(err)
		}
		msg := models.Message{ID: tc.name, OwnerID: &owner, MailboxID: &box.ID, Recipient: box.Email}
		if err := db.Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
		if _, ok, err := OwnerForMessage(db, msg); err != nil || ok != tc.active {
			t.Errorf("%s ownership = %v, %v", tc.name, ok, err)
		}
	}
	var ids []string
	if err := ScopeOwnedMessages(db, db.Model(&models.Message{}), owner).Pluck("id", &ids).Error; err != nil || len(ids) != 1 || ids[0] != "live" {
		t.Fatalf("owned messages = %v, %v", ids, err)
	}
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
