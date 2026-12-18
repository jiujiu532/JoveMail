package jobs

import (
	"testing"
	"time"

	mailparser "jovemail/internal/mail"
	"jovemail/internal/models"
)

func TestDeliveryEvidenceOutlivesMessageButHasRetentionBoundary(t *testing.T) {
	db := openBlobCleanupDB(t)
	if err := db.AutoMigrate(&models.DeliveryEvidence{}); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	boundary := now.Add(-models.DeliveryEvidenceRetention)
	owner, box := uint(1), uint(2)
	parsed, err := mailparser.Parse([]byte("From: Alice <Alice@example.test>\r\nMessage-ID: <notice-1@example.test>\r\n\r\nfirst delivery"))
	if err != nil {
		t.Fatal(err)
	}
	msg := models.Message{ID: "boundary", OwnerID: &owner, MailboxID: &box, AcceptedAt: &boundary,
		FromAddress: parsed.FromAddress, HeadersJSON: parsed.HeadersJSON, ExpiresAt: now.Add(-time.Hour).In(time.FixedZone("east", 8*3600))}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := models.RecordDeliveryEvidence(db, msg); err != nil {
		t.Fatal(err)
	}
	earlier := boundary.Add(-time.Second)
	msg.ID, msg.AcceptedAt = "older", &earlier
	if err := models.RecordDeliveryEvidence(db, msg); err != nil {
		t.Fatal(err)
	}
	msg.ID, msg.RemoteConnectionID = "remote", &owner
	if err := models.RecordDeliveryEvidence(db, msg); err != nil {
		t.Fatal(err)
	}
	live := models.Message{ID: "live", ExpiresAt: now.Add(time.Hour).In(time.FixedZone("west", -6*3600))}
	if err := db.Create(&live).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunCleanup(db, now); err != nil {
		t.Fatal(err)
	}
	var ids []string
	if err := db.Unscoped().Model(&models.Message{}).Pluck("id", &ids).Error; err != nil || len(ids) != 1 || ids[0] != live.ID {
		t.Errorf("messages after TTL cleanup = %v, %v", ids, err)
	}
	var rows []models.DeliveryEvidence
	if err := db.Find(&rows).Error; err != nil || len(rows) != 1 || rows[0].MessageID != "boundary" || !rows[0].AcceptedAt.Equal(boundary) {
		t.Fatalf("evidence after TTL cleanup: %d rows, %v", len(rows), err)
	}
	retry := models.Message{FromAddress: " ALICE@example.test ", HeadersJSON: parsed.HeadersJSON, TextContent: "another delivery"}
	if len(rows[0].Fingerprint) != 64 || rows[0].Fingerprint != models.DeliveryFingerprint(retry) {
		t.Fatal("replay identity did not survive deletion")
	}
	for _, invalid := range []string{`{}`, `{"Message-Id":["none"]}`, `{"Message-Id":["<a b@test>"]}`, `{"Message-Id":["<@test>"]}`, `{"Message-Id":["<a@test>","<b@test>"]}`} {
		retry.HeadersJSON = invalid
		if models.DeliveryFingerprint(retry) != "" {
			t.Fatal("missing or invalid Message-ID supplied a replay identity")
		}
	}
	if err := RunCleanup(db, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	var left int64
	if err := db.Model(&models.DeliveryEvidence{}).Count(&left).Error; err != nil || left != 0 {
		t.Fatalf("expired evidence = %d, %v", left, err)
	}
}
