package models

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/mail"
	"strings"
	"time"

	"gorm.io/gorm"
)

// DeliveryEvidence 与第一方接收同事务保存。即使物化失败、队列清理或原信删除也能核对覆盖及重投。
// 不关联原信外键，不在此表保留地址、原始头、正文或提取值。
type DeliveryEvidence struct {
	ID          uint      `gorm:"primaryKey"`
	OwnerID     uint      `gorm:"not null"`
	MailboxID   uint      `gorm:"not null;index:idx_evidence_window,priority:1;index:idx_evidence_replay,priority:1"`
	MessageID   string    `gorm:"size:36;not null;uniqueIndex"`
	Fingerprint string    `gorm:"size:64;index:idx_evidence_replay,priority:2"`
	AcceptedAt  time.Time `gorm:"not null;index;index:idx_evidence_window,priority:2"`
}

// 覆盖最长单轮及其补核期。超过此范围的回查不能推断证据完整。
const DeliveryEvidenceRetention = 366 * 24 * time.Hour

func DeliveryFingerprint(msg Message) string {
	var headers mail.Header
	if json.Unmarshal([]byte(msg.HeadersJSON), &headers) != nil {
		return ""
	}
	// 多个或明显无效的标识不能把不同邮件合并成同一次投递。
	if len(headers["Message-Id"]) != 1 {
		return ""
	}
	id := strings.TrimSpace(headers.Get("Message-ID"))
	if !strings.HasPrefix(id, "<") || !strings.HasSuffix(id, ">") {
		return ""
	}
	local, host, ok := strings.Cut(id[1:len(id)-1], "@")
	if !ok || local == "" || host == "" || strings.ContainsAny(host, "@") || strings.ContainsAny(local+host, "<> \t\r\n") {
		return ""
	}
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(msg.FromAddress)) + "\x00" + id))
	return hex.EncodeToString(sum[:])
}

func RecordDeliveryEvidence(tx *gorm.DB, msg Message) error {
	if msg.RemoteConnectionID != nil || msg.MailboxID == nil || msg.OwnerID == nil || msg.AcceptedAt == nil {
		return nil
	}
	return tx.Create(&DeliveryEvidence{OwnerID: *msg.OwnerID, MailboxID: *msg.MailboxID, MessageID: msg.ID,
		Fingerprint: DeliveryFingerprint(msg), AcceptedAt: msg.AcceptedAt.UTC()}).Error
}
