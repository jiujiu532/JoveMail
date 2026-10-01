package spool

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/extractor"
	mailparser "jovemail/internal/mail"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

type MailStore interface {
	Read(key string) ([]byte, error)
	StoreAttachment(messageID string, sequence int, filename string, data []byte) (string, error)
}

// Processor claims pending spool rows and materializes messages.
type Processor struct {
	DB        *gorm.DB
	Store     MailStore
	Hub       *events.Hub
	Retention time.Duration
	// EnqueueWebhook if set is called after message create inside transaction.
	EnqueueWebhook func(tx *gorm.DB, msg models.Message) error
	// MaxAttachmentBytes for parser
	MaxMessageBytes    int64
	MaxAttachmentBytes int64
	WorkerID           string
}

func (p *Processor) Start(ctx context.Context) {
	if p.WorkerID == "" {
		p.WorkerID = "spool-" + uuid.NewString()[:8]
	}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		for {
			processed, err := p.ProcessOne(ctx)
			if err != nil {
				slog.Warn("spool process failed", "error", err)
				break
			}
			if !processed {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (p *Processor) ProcessOne(ctx context.Context) (bool, error) {
	if p.DB == nil || p.Store == nil {
		return false, fmt.Errorf("spool processor not configured")
	}
	if p.WorkerID == "" {
		p.WorkerID = "spool-" + uuid.NewString()[:8]
	}
	now := time.Now().UTC()
	var item models.InboundSpoolItem
	err := p.DB.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Pending ready, or processing with expired lease (2m).
		if err := tx.Where(
			"(status = ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) OR (status = ? AND locked_at IS NOT NULL AND locked_at < ?)",
			models.SpoolStatusPending, now,
			models.SpoolStatusProcessing, now.Add(-2*time.Minute),
		).Order("id asc").First(&item).Error; err != nil {
			return err
		}
		// Atomic CAS claim: only one worker may win RowsAffected=1.
		result := tx.Model(&models.InboundSpoolItem{}).
			Where("id = ?", item.ID).
			Where(
				"(status = ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) OR (status = ? AND locked_at IS NOT NULL AND locked_at < ?)",
				models.SpoolStatusPending, now,
				models.SpoolStatusProcessing, now.Add(-2*time.Minute),
			).
			Updates(map[string]interface{}{
				"status":        models.SpoolStatusProcessing,
				"attempt_count": gorm.Expr("attempt_count + 1"),
				"locked_at":     now,
				"locked_by":     p.WorkerID,
			})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		return tx.First(&item, item.ID).Error
	})
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}

	if err := p.materialize(ctx, &item); err != nil {
		_ = p.failItem(ctx, &item, err)
		return true, err
	}
	return true, nil
}

func (p *Processor) materialize(ctx context.Context, item *models.InboundSpoolItem) error {
	raw, err := p.Store.Read(item.RawStorageKey)
	if err != nil {
		return fmt.Errorf("read raw eml: %w", err)
	}
	parsed, err := mailparser.ParseWithOptions(raw, mailparser.ParseOptions{
		MaxAttachmentBytes:  maxBytes(p.MaxAttachmentBytes, p.MaxMessageBytes),
		MaxBodyBytes:        maxBytes(p.MaxMessageBytes, 10*1024*1024),
		KeepAttachmentBytes: true,
	})
	if err != nil {
		return fmt.Errorf("parse: %w", err)
	}
	now := time.Now()
	retention := p.Retention
	if retention <= 0 {
		retention = 24 * time.Hour
	}
	messageID := item.MessageID
	if messageID == "" {
		messageID = uuid.NewString()
	}
	storageKeys := make(map[int]string, len(parsed.Attachments))
	for i := range parsed.Attachments {
		att := &parsed.Attachments[i]
		if len(att.Content) == 0 {
			continue
		}
		seq := att.Sequence
		if seq <= 0 {
			seq = i + 1
		}
		key, storeErr := p.Store.StoreAttachment(messageID, seq, att.Filename, att.Content)
		if storeErr != nil {
			return fmt.Errorf("store attachment: %w", storeErr)
		}
		storageKeys[seq] = key
		att.Content = nil
	}
	msg := models.Message{
		ID:                 messageID,
		Recipient:          item.Recipient,
		RecipientLocal:     localPart(item.Recipient),
		RecipientDomain:    domainPart(item.Recipient),
		RootDomain:         p.rootDomainFor(item),
		DomainID:           item.DomainID,
		OwnerID:            item.OwnerID,
		MailboxID:          item.MailboxID,
		FromAddress:        parsed.FromAddress,
		FromName:           parsed.FromName,
		Subject:            parsed.Subject,
		TextContent:        parsed.Text,
		HTMLContent:        parsed.HTML,
		HeadersJSON:        parsed.HeadersJSON,
		RawStorageKey:      item.RawStorageKey,
		OccupiedBytes:      quota.OccupiedOf(item.RawStorageKey, int64(len(raw)), parsed.Text, parsed.HTML, 0),
		OccupiedBytesReady: true,
		ExpiresAt:          now.Add(retention),
	}
	if msg.FromAddress == "" {
		msg.FromAddress = "unknown@localhost"
	}

	return p.DB.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&msg).Error; err != nil {
			return err
		}
		if err := appdb.IncrementMessageDailyStat(tx, now, 1); err != nil {
			return err
		}
		if err := createAttachments(tx, msg.ID, parsed.Attachments, storageKeys); err != nil {
			return err
		}
		if err := runExtractors(tx, msg); err != nil {
			slog.Warn("extractor failed", "message_id", msg.ID, "error", err)
		}
		if p.EnqueueWebhook != nil {
			if err := p.EnqueueWebhook(tx, msg); err != nil {
				return err
			}
		}
		item.Status = models.SpoolStatusCompleted
		item.MessageID = msg.ID
		item.LastError = ""
		item.LockedAt = nil
		item.LockedBy = ""
		item.NextAttemptAt = nil
		if err := tx.Save(item).Error; err != nil {
			return err
		}
		if p.Hub != nil {
			p.Hub.Publish(msg.Recipient, events.MessageEvent{
				ID:        msg.ID,
				Recipient: msg.Recipient,
				Subject:   msg.Subject,
				From:      msg.FromAddress,
				CreatedAt: now.Format(time.RFC3339),
			})
		}
		return nil
	})
}

func (p *Processor) failItem(ctx context.Context, item *models.InboundSpoolItem, cause error) error {
	now := time.Now().UTC()
	item.LastError = cause.Error()
	item.LockedAt = nil
	item.LockedBy = ""
	if item.AttemptCount >= item.MaxAttempts && item.MaxAttempts > 0 {
		item.Status = models.SpoolStatusFailed
		item.NextAttemptAt = nil
	} else {
		item.Status = models.SpoolStatusPending
		next := now.Add(time.Duration(item.AttemptCount) * time.Minute)
		item.NextAttemptAt = &next
	}
	return p.DB.WithContext(ctx).Save(item).Error
}

func createAttachments(tx *gorm.DB, messageID string, parsed []mailparser.ParsedAttachment, storageKeys map[int]string) error {
	if len(parsed) == 0 {
		return nil
	}
	rows := make([]models.MessageAttachment, 0, len(parsed))
	for i, attachment := range parsed {
		seq := attachment.Sequence
		if seq <= 0 {
			seq = i + 1
		}
		rows = append(rows, models.MessageAttachment{
			ID:               uuid.NewString(),
			MessageID:        messageID,
			Sequence:         seq,
			Filename:         attachment.Filename,
			ContentType:      attachment.ContentType,
			Disposition:      attachment.Disposition,
			ContentID:        attachment.ContentID,
			TransferEncoding: attachment.TransferEncoding,
			SizeBytes:        attachment.SizeBytes,
			SHA256:           attachment.SHA256,
			Inline:           attachment.Inline,
			StorageKey:       storageKeys[seq],
		})
	}
	return tx.Create(&rows).Error
}

func runExtractors(tx *gorm.DB, msg models.Message) error {
	var rules []models.ExtractorRule
	q := tx.Where("enabled = ?", true)
	if msg.OwnerID != nil {
		q = q.Where("owner_id IS NULL OR owner_id = ?", *msg.OwnerID)
	} else {
		q = q.Where("owner_id IS NULL")
	}
	if err := q.Order("sort_order asc, id asc").Find(&rules).Error; err != nil {
		return err
	}
	content := extractor.MessageContent{
		Subject: msg.Subject,
		From:    msg.FromAddress,
		Text:    msg.TextContent,
		HTML:    msg.HTMLContent,
	}
	for _, rule := range rules {
		fields := parseTargetFields(rule.TargetFieldsJSON)
		matches, err := extractor.Evaluate(extractor.RuleInput{
			Name:              rule.Name,
			Label:             rule.Label,
			Enabled:           rule.Enabled,
			Pattern:           rule.Pattern,
			Flags:             rule.Flags,
			ResultMode:        extractor.ResultMode(rule.ResultMode),
			CaptureGroupIndex: rule.CaptureGroupIndex,
			TargetFields:      fields,
			SenderContains:    rule.SenderContains,
			SubjectContains:   rule.SubjectContains,
		}, content)
		if err != nil {
			continue
		}
		for _, match := range matches {
			if err := tx.Create(&models.ExtractionResult{
				MessageID:   msg.ID,
				RuleID:      rule.ID,
				RuleName:    match.RuleName,
				Label:       match.Label,
				SourceField: string(match.SourceField),
				Value:       match.Value,
			}).Error; err != nil {
				return err
			}
		}
	}
	return nil
}

func parseTargetFields(raw string) []extractor.TargetField {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]extractor.TargetField, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, extractor.TargetField(p))
		}
	}
	return out
}

func localPart(addr string) string {
	at := strings.LastIndex(addr, "@")
	if at <= 0 {
		return addr
	}
	return addr[:at]
}

func domainPart(addr string) string {
	at := strings.LastIndex(addr, "@")
	if at < 0 || at == len(addr)-1 {
		return ""
	}
	return addr[at+1:]
}

// rootDomainFor prefers the Domain row linked by DomainID so wildcard/subdomain
// recipients keep the same RootDomain as the sync SMTP path.
func (p *Processor) rootDomainFor(item *models.InboundSpoolItem) string {
	if item == nil {
		return ""
	}
	if item.DomainID != nil && p.DB != nil {
		var d models.Domain
		if err := p.DB.Select("domain").First(&d, *item.DomainID).Error; err == nil && strings.TrimSpace(d.Domain) != "" {
			return d.Domain
		}
	}
	return domainPart(item.Recipient)
}

func maxBytes(v, fallback int64) int64 {
	if v > 0 {
		return v
	}
	return fallback
}
