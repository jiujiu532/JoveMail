package smtpserver

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	appdb "jovemail/internal/db"
	"jovemail/internal/domain"
	"jovemail/internal/events"
	"jovemail/internal/extractor"
	mailparser "jovemail/internal/mail"
	"jovemail/internal/models"
	"jovemail/internal/observability"
	"jovemail/internal/quota"
	"jovemail/internal/spool"
	"jovemail/internal/webhook"

	gosmtp "github.com/emersion/go-smtp"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

type Backend struct {
	Service Service
}

type Session struct {
	service    Service
	from       string
	recipients []acceptedRecipient
}

type acceptedRecipient struct {
	Policy        quota.InboundPolicy
	MailboxExpiry *time.Time
	Parts         domain.RecipientParts
	Domain        *models.Domain
	OwnerID       uint
	MailboxID     *uint
}

const (
	maxAttachmentFilenameLength         = 500
	maxAttachmentContentTypeLength      = 255
	maxAttachmentDispositionLength      = 40
	maxAttachmentContentIDLength        = 255
	maxAttachmentTransferEncodingLength = 40
)

func (b *Backend) NewSession(_ *gosmtp.Conn) (gosmtp.Session, error) {
	return &Session{service: b.Service}, nil
}

func (s *Session) Mail(from string, _ *gosmtp.MailOptions) error {
	s.from = strings.ToLower(strings.TrimSpace(from))
	s.recipients = nil
	return nil
}

func (s *Session) Rcpt(to string, _ *gosmtp.RcptOptions) error {
	parts, err := domain.NormalizeRecipient(to)
	if err != nil {
		observability.ObserveSMTPMessageRejected("invalid_recipient")
		return &gosmtp.SMTPError{Code: 550, Message: "invalid recipient"}
	}
	resolved, err := s.service.Resolver.ResolveDomain(parts.Recipient)
	if err != nil {
		observability.ObserveSMTPMessageRejected("unknown_domain")
		return &gosmtp.SMTPError{Code: 550, Message: "unknown recipient domain"}
	}
	ownerID, mailboxID, err := s.resolveRecipientOwner(parts, resolved)
	if err != nil {
		return err
	}
	s.recipients = append(s.recipients, acceptedRecipient{
		Parts:     parts,
		Domain:    resolved,
		OwnerID:   ownerID,
		MailboxID: mailboxID,
	})
	return nil
}

func (s *Session) resolveRecipientOwner(parts domain.RecipientParts, resolved *models.Domain) (uint, *uint, error) {
	var mailbox models.Mailbox
	err := s.service.DB.Where("email = ?", parts.Recipient).First(&mailbox).Error
	if err == nil {
		if mailbox.DomainID == resolved.ID {
			if mailbox.ExpiredAt(s.service.DB.NowFunc()) {
				observability.ObserveSMTPMessageRejected("mailbox_not_found")
				return 0, nil, &gosmtp.SMTPError{Code: 550, Message: "mailbox not found"}
			}
			mailboxID := mailbox.ID
			return mailbox.OwnerID, &mailboxID, nil
		}
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		slog.Warn("smtp failed to resolve recipient mailbox", "recipient", parts.Recipient, "error", err)
		observability.ObserveSMTPMessageRejected("recipient_lookup_error")
		return 0, nil, &gosmtp.SMTPError{Code: 451, Message: "failed to resolve recipient"}
	}
	if resolved.Mode == models.DomainModePublic {
		observability.ObserveSMTPMessageRejected("mailbox_not_found")
		return 0, nil, &gosmtp.SMTPError{Code: 550, Message: "mailbox not found"}
	}
	if resolved.OwnerID == nil {
		observability.ObserveSMTPMessageRejected("recipient_owner_missing")
		return 0, nil, &gosmtp.SMTPError{Code: 550, Message: "recipient owner not found"}
	}
	return *resolved.OwnerID, nil, nil
}

func (s *Session) Data(r io.Reader) error {
	if len(s.recipients) == 0 {
		observability.ObserveSMTPMessageRejected("no_valid_recipients")
		return &gosmtp.SMTPError{Code: 554, Message: "no valid recipients"}
	}
	raw, err := readLimited(r, s.service.Config.MaxMessageBytes)
	if err != nil {
		if errors.Is(err, errMessageTooLarge) {
			observability.ObserveSMTPMessageRejected("message_too_large")
			return &gosmtp.SMTPError{Code: 552, Message: "message exceeds size limit"}
		}
		slog.Warn("smtp failed to read message", "error", err)
		observability.ObserveSMTPMessageRejected("read_error")
		return &gosmtp.SMTPError{Code: 451, Message: "failed to read message"}
	}
	parsed, err := mailparser.ParseWithOptions(raw, mailparser.ParseOptions{
		MaxAttachmentBytes: maxAttachmentBytes(s.service.Config.MaxAttachmentBytes, s.service.Config.MaxMessageBytes),
		MaxBodyBytes:       s.service.Config.MaxMessageBytes,
	})
	if err != nil {
		if errors.Is(err, mailparser.ErrAttachmentTooLarge) {
			observability.ObserveSMTPMessageRejected("attachment_too_large")
			return &gosmtp.SMTPError{Code: 552, Message: "attachment exceeds size limit"}
		}
		slog.Warn("smtp failed to parse message", "error", err)
		observability.ObserveSMTPMessageRejected("parse_error")
		return &gosmtp.SMTPError{Code: 554, Message: "failed to parse message"}
	}
	// 同一账号多名收件人共用一份权限快照，存储按实际副本数合计。
	policies := make(map[uint]quota.InboundPolicy)
	occupied := make(map[uint]int64)
	site := quota.InboundPolicy{MaxMessageBytes: s.service.Config.MaxMessageBytes, MaxAttachmentBytes: s.service.Config.MaxAttachmentBytes, Retention: s.service.Config.MessageRetention}
	size := int64(len(raw))
	if s.service.MailStore == nil {
		size = quota.OccupiedOf("", 0, parsed.Text, parsed.HTML, sumAttachmentBytes(parsed.Attachments))
	}
	now := s.service.DB.NowFunc()
	for i := range s.recipients {
		recipient := &s.recipients[i]
		policy, found := policies[recipient.OwnerID]
		if !found {
			policy, err = quota.ResolveInbound(s.service.DB, recipient.OwnerID, site, now)
			if err != nil {
				observability.ObserveSMTPMessageRejected("recipient_policy_error")
				return &gosmtp.SMTPError{Code: 451, Message: "failed to store message"}
			}
			policies[recipient.OwnerID] = policy
		}
		if policy.MaxMessageBytes > 0 && int64(len(raw)) > policy.MaxMessageBytes {
			observability.ObserveSMTPMessageRejected("message_too_large")
			return &gosmtp.SMTPError{Code: 552, Message: "message exceeds recipient size limit"}
		}
		if recipient.MailboxID != nil {
			var box models.Mailbox
			err := s.service.DB.Select("id,expires_at").Where("id = ? AND owner_id = ? AND domain_id = ? AND email = ?", *recipient.MailboxID, recipient.OwnerID, recipient.Domain.ID, recipient.Parts.Recipient).First(&box).Error
			if err != nil || box.ExpiredAt(now) {
				return &gosmtp.SMTPError{Code: 451, Message: "recipient no longer available"}
			}
			recipient.MailboxExpiry = nil
			if box.ExpiresAt != nil {
				expires := box.ExpiresAt.UTC()
				recipient.MailboxExpiry = &expires
			}
		}
		recipient.Policy = policy
		occupied[recipient.OwnerID] += size
	}
	for owner, size := range occupied {
		if err := quota.AllowWrite(s.service.DB, owner, size); err != nil {
			if quota.IsQuotaExhausted(err) {
				observability.ObserveSMTPMessageRejected("storage_exhausted")
				return &gosmtp.SMTPError{Code: 452, Message: "insufficient storage"}
			}
			slog.Warn("smtp storage gate failed", "owner_id", owner)
			observability.ObserveSMTPMessageRejected("storage_check_error")
			return &gosmtp.SMTPError{Code: 451, Message: "failed to store message"}
		}
	}
	if s.service.MailStore != nil {
		fingerprint := models.DeliveryFingerprint(models.Message{FromAddress: parsed.FromAddress, HeadersJSON: parsed.HeadersJSON})
		return s.enqueue(raw, fingerprint, occupied)
	}
	return s.deliverSync(parsed, occupied)
}

func (r acceptedRecipient) snapshot() models.InboundSpoolItem {
	return models.InboundSpoolItem{
		MessageID:        uuid.NewString(),
		Recipient:        r.Parts.Recipient,
		OwnerID:          &r.OwnerID,
		MailboxID:        r.MailboxID,
		DomainID:         &r.Domain.ID,
		Retention:        r.Policy.Retention,
		MailboxExpiresAt: r.MailboxExpiry,
	}
}

// 多账号按固定次序上锁，防止两封收件顺序相反的邮件互相等待。
func recheckStorage(tx *gorm.DB, occupied map[uint]int64) error {
	for _, owner := range slices.Sorted(maps.Keys(occupied)) {
		if err := quota.CheckStorageWrite(tx, owner, occupied[owner]); err != nil {
			return err
		}
	}
	return nil
}

func (s *Session) enqueue(raw []byte, fingerprint string, occupied map[uint]int64) error {
	// 全部原信写完再开启事务。失败或提交结果不明时，未引用的原信交给 GC 核对。
	items := make([]models.InboundSpoolItem, 0, len(s.recipients))
	for _, recipient := range s.recipients {
		item := recipient.snapshot()
		rawKey, err := s.service.MailStore.StoreEML(item.MessageID, raw)
		if err != nil || rawKey == "" {
			slog.Warn("smtp failed to store raw eml", "delivery_id", item.MessageID, "error", err)
			observability.ObserveSMTPMessageRejected("store_error")
			return &gosmtp.SMTPError{Code: 451, Message: "failed to store raw message"}
		}
		item.RawStorageKey = rawKey
		item.ReservedBytes = int64(len(raw))
		item.Status = models.SpoolStatusPending
		item.MaxAttempts = 8
		items = append(items, item)
	}
	if err := spool.DeliveryDB(s.service.DB).Transaction(func(tx *gorm.DB) error {
		if err := recheckStorage(tx, occupied); err != nil {
			return err
		}
		for i := range items {
			if _, err := spool.LockRecipient(tx, &items[i]); err != nil {
				return err
			}
		}
		insert := tx.Create(&items)
		if insert.Error != nil {
			return insert.Error
		}
		if insert.RowsAffected != int64(len(s.recipients)) {
			return fmt.Errorf("incomplete spool batch: created %d of %d", insert.RowsAffected, len(s.recipients))
		}
		// 首次写入可能等锁。整批写齐后再统一记录到站时间，仅在提交成功时生效。
		ids := make([]uint, len(items))
		for i := range items {
			ids[i] = items[i].ID
		}
		acceptedAt := tx.NowFunc().UTC()
		for _, item := range items {
			if item.MailboxExpiresAt != nil && !item.MailboxExpiresAt.After(acceptedAt) {
				return errors.New("mailbox expired before acceptance")
			}
		}
		result := tx.Model(&models.InboundSpoolItem{}).Where("id IN ?", ids).
			Update("created_at", acceptedAt)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != int64(len(items)) {
			return fmt.Errorf("incomplete spool batch: recorded %d of %d", result.RowsAffected, len(items))
		}
		// 队列可能倒序物化或最终失败。接收证据必须和整批入队一起提交。
		var evidence []models.DeliveryEvidence
		for _, item := range items {
			if item.MailboxID != nil && item.OwnerID != nil {
				evidence = append(evidence, models.DeliveryEvidence{
					OwnerID: *item.OwnerID, MailboxID: *item.MailboxID, MessageID: item.MessageID,
					AcceptedAt: acceptedAt, Fingerprint: fingerprint,
				})
			}
		}
		if len(evidence) == 0 {
			return nil
		}
		written := tx.Create(&evidence)
		if written.Error != nil {
			return written.Error
		}
		if written.RowsAffected != int64(len(evidence)) {
			return errors.New("incomplete delivery evidence")
		}
		return nil
	}); err != nil {
		if quota.IsQuotaExhausted(err) {
			observability.ObserveSMTPMessageRejected("storage_exhausted")
			return &gosmtp.SMTPError{Code: 452, Message: "insufficient storage"}
		}
		slog.Warn("smtp failed to enqueue spool", "recipients", len(items), "error", err)
		observability.ObserveSMTPMessageRejected("store_error")
		return &gosmtp.SMTPError{Code: 451, Message: "failed to store message"}
	}
	for range items {
		observability.ObserveSMTPMessageReceived()
	}
	return nil
}

// 未配置 MailStore 的同步路径同样按整封提交，提交成功后才通知各收件人。
func (s *Session) deliverSync(parsed mailparser.ParsedMessage, occupied map[uint]int64) error {
	type delivery struct {
		events.MessageEvent
		expiresAt time.Time
	}
	notices := make([]delivery, 0, len(s.recipients))
	db := spool.DeliveryDB(s.service.DB)
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := recheckStorage(tx, occupied); err != nil {
			return err
		}
		acceptedAt := tx.NowFunc()
		for _, recipient := range s.recipients {
			item := recipient.snapshot()
			root, err := spool.LockRecipient(tx, &item)
			if err != nil {
				return err
			}
			msg := models.Message{
				ID:                 item.MessageID,
				Recipient:          item.Recipient,
				RecipientLocal:     recipient.Parts.Local,
				RecipientDomain:    recipient.Parts.Host,
				RootDomain:         root,
				DomainID:           item.DomainID,
				OwnerID:            item.OwnerID,
				MailboxID:          item.MailboxID,
				FromAddress:        parsed.FromAddress,
				FromName:           parsed.FromName,
				Subject:            parsed.Subject,
				TextContent:        parsed.Text,
				HTMLContent:        parsed.HTML,
				HeadersJSON:        parsed.HeadersJSON,
				OccupiedBytes:      quota.OccupiedOf("", 0, parsed.Text, parsed.HTML, sumAttachmentBytes(parsed.Attachments)),
				OccupiedBytesReady: true,
				AcceptedAt:         &acceptedAt,
				ExpiresAt:          acceptedAt.Add(24 * time.Hour),
			}
			if expires := recipient.Policy.ExpiresAt(acceptedAt, item.MailboxExpiresAt); expires != nil {
				if !expires.After(tx.NowFunc()) {
					return errors.New("mailbox expired before acceptance")
				}
				msg.ExpiresAt = expires.UTC()
			}
			if msg.FromAddress == "" {
				msg.FromAddress = s.from
			}
			if err := tx.Create(&msg).Error; err != nil {
				return err
			}
			if err := models.RecordDeliveryEvidence(tx, msg); err != nil {
				return err
			}
			explicitCal := s.service.Calendar
			if explicitCal == nil && s.service.CalendarProvider != nil {
				explicitCal = s.service.CalendarProvider()
				if explicitCal == nil {
					return &gosmtp.SMTPError{
						Code:         451,
						EnhancedCode: gosmtp.EnhancedCode{4, 3, 0},
						Message:      "Site business calendar is not confirmed yet; please retry later",
					}
				}
			}
			cal, calErr := appdb.ResolveSiteCalendarOrLegacy(tx, explicitCal)
			if calErr != nil {
				return calErr
			}
			if err := appdb.IncrementMessageDailyStat(tx, cal, msg.CreatedAt, 1); err != nil {
				return err
			}
			if err := createMessageAttachments(tx, msg.ID, parsed.Attachments); err != nil {
				return err
			}
			if err := runExtractors(tx, msg); err != nil {
				slog.Warn("extractor evaluate failed", "message_id", msg.ID, "error", err)
			}
			if err := webhook.EnqueueMessage(appdb.WithCalendar(tx, cal), s.service.Config, msg); err != nil {
				return err
			}
			notices = append(notices, delivery{
				expiresAt: msg.ExpiresAt,
				MessageEvent: events.MessageEvent{
					ID:        msg.ID,
					Recipient: msg.Recipient,
					Subject:   msg.Subject,
					From:      msg.FromAddress,
					CreatedAt: msg.CreatedAt.Format(time.RFC3339),
				},
			})
		}
		now := tx.NowFunc()
		for _, notice := range notices {
			if !notice.expiresAt.After(now) {
				return errors.New("mailbox expired before acceptance")
			}
		}
		return nil
	})
	if err != nil {
		if quota.IsQuotaExhausted(err) {
			observability.ObserveSMTPMessageRejected("storage_exhausted")
			return &gosmtp.SMTPError{Code: 452, Message: "insufficient storage"}
		}
		slog.Warn("smtp failed to store message", "recipients", len(s.recipients), "error", err)
		observability.ObserveSMTPMessageRejected("store_error")
		return &gosmtp.SMTPError{Code: 451, Message: "failed to store message"}
	}
	for _, notice := range notices {
		observability.ObserveSMTPMessageReceived()
		if s.service.Hub != nil && notice.expiresAt.After(db.NowFunc()) {
			s.service.Hub.Publish(notice.Recipient, notice.MessageEvent)
		}
	}
	return nil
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
	if len(rules) == 0 {
		return nil
	}
	content := extractor.MessageContent{
		Subject: msg.Subject,
		From:    msg.FromAddress,
		Text:    msg.TextContent,
		HTML:    msg.HTMLContent,
	}
	for _, rule := range rules {
		fields := extractor.ParseTargetFields(rule.TargetFieldsJSON)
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
			row := models.ExtractionResult{
				MessageID:   msg.ID,
				RuleID:      rule.ID,
				RuleName:    match.RuleName,
				Label:       match.Label,
				SourceField: string(match.SourceField),
				Value:       match.Value,
			}
			if err := tx.Create(&row).Error; err != nil {
				return err
			}
		}
	}
	return nil
}

func sumAttachmentBytes(parsed []mailparser.ParsedAttachment) int64 {
	var n int64
	for _, attachment := range parsed {
		if attachment.SizeBytes > 0 {
			n += attachment.SizeBytes
		}
	}
	return n
}

func createMessageAttachments(tx *gorm.DB, messageID string, parsed []mailparser.ParsedAttachment) error {
	if len(parsed) == 0 {
		return nil
	}
	attachments := make([]models.MessageAttachment, 0, len(parsed))
	for _, attachment := range parsed {
		sequence := attachment.Sequence
		if sequence <= 0 {
			sequence = len(attachments) + 1
		}
		attachments = append(attachments, models.MessageAttachment{
			ID:               uuid.NewString(),
			MessageID:        messageID,
			Sequence:         sequence,
			Filename:         truncateString(attachment.Filename, maxAttachmentFilenameLength),
			ContentType:      truncateString(attachment.ContentType, maxAttachmentContentTypeLength),
			Disposition:      truncateString(attachment.Disposition, maxAttachmentDispositionLength),
			ContentID:        truncateString(attachment.ContentID, maxAttachmentContentIDLength),
			TransferEncoding: truncateString(attachment.TransferEncoding, maxAttachmentTransferEncodingLength),
			SizeBytes:        attachment.SizeBytes,
			SHA256:           attachment.SHA256,
			Inline:           attachment.Inline,
		})
	}
	return tx.Create(&attachments).Error
}

func maxAttachmentBytes(configured, maxMessageBytes int64) int64 {
	if configured > 0 {
		return configured
	}
	if maxMessageBytes > 0 {
		return maxMessageBytes
	}
	return 10 * 1024 * 1024
}

func (s *Session) Reset() {
	s.from = ""
	s.recipients = nil
}

func (s *Session) Logout() error {
	return nil
}

func readLimited(r io.Reader, max int64) ([]byte, error) {
	if max <= 0 {
		max = 10 * 1024 * 1024
	}
	var buf bytes.Buffer
	n, err := io.Copy(&buf, io.LimitReader(r, max+1))
	if err != nil {
		return nil, err
	}
	if n > max {
		return nil, fmt.Errorf("%w: maximum %d bytes", errMessageTooLarge, max)
	}
	return buf.Bytes(), nil
}

var errMessageTooLarge = errors.New("message exceeds size limit")

func truncateString(value string, maxRunes int) string {
	if maxRunes <= 0 || value == "" {
		return value
	}
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	runes := []rune(value)
	return string(runes[:maxRunes])
}
