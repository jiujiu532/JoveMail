package smtpserver

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log/slog"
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
	Parts     domain.RecipientParts
	Domain    *models.Domain
	OwnerID   uint
	MailboxID *uint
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
	// 总存储闸必须在 StoreEML / Create 之前：任一收件人超限整封 452，禁止先收再丢。
	for _, recipient := range s.recipients {
		if err := quota.AllowWrite(s.service.DB, recipient.OwnerID, int64(len(raw))); err != nil {
			if quota.IsQuotaExhausted(err) {
				observability.ObserveSMTPMessageRejected("storage_exhausted")
				return &gosmtp.SMTPError{Code: 452, Message: "insufficient storage"}
			}
			slog.Warn("smtp storage gate failed", "recipient", recipient.Parts.Recipient, "error", err)
			observability.ObserveSMTPMessageRejected("storage_check_error")
			return &gosmtp.SMTPError{Code: 451, Message: "failed to store message"}
		}
	}
	// Async durable path: require MailStore. Write EML + pending spool only; worker materializes message.
	if s.service.MailStore != nil {
		for _, recipient := range s.recipients {
			deliveryID := uuid.NewString()
			rawKey, storeErr := s.service.MailStore.StoreEML(deliveryID, raw)
			if storeErr != nil {
				slog.Warn("smtp failed to store raw eml", "delivery_id", deliveryID, "error", storeErr)
				observability.ObserveSMTPMessageRejected("store_error")
				return &gosmtp.SMTPError{Code: 451, Message: "failed to store raw message"}
			}
			// Light parse only for attachment size rejection already done above.
			_ = parsed
			ownerID := recipient.OwnerID
			spool := models.InboundSpoolItem{
				MessageID:     deliveryID, // provisional id reused as message id on process
				Recipient:     recipient.Parts.Recipient,
				OwnerID:       &ownerID,
				MailboxID:     recipient.MailboxID,
				DomainID:      &recipient.Domain.ID,
				RawStorageKey: rawKey,
				Status:        models.SpoolStatusPending,
				AttemptCount:  0,
				MaxAttempts:   8,
			}
			if err := s.service.DB.Create(&spool).Error; err != nil {
				slog.Warn("smtp failed to enqueue spool", "recipient", recipient.Parts.Recipient, "error", err)
				observability.ObserveSMTPMessageRejected("store_error")
				return &gosmtp.SMTPError{Code: 451, Message: "failed to store message"}
			}
			observability.ObserveSMTPMessageReceived()
		}
		return nil
	}

	// Legacy sync path (tests without MailStore): create message immediately.
	now := time.Now()
	for _, recipient := range s.recipients {
		messageID := uuid.NewString()
		msg := models.Message{
			ID:                 messageID,
			Recipient:          recipient.Parts.Recipient,
			RecipientLocal:     recipient.Parts.Local,
			RecipientDomain:    recipient.Parts.Host,
			RootDomain:         recipient.Domain.Domain,
			DomainID:           &recipient.Domain.ID,
			OwnerID:            &recipient.OwnerID,
			MailboxID:          recipient.MailboxID,
			FromAddress:        parsed.FromAddress,
			FromName:           parsed.FromName,
			Subject:            parsed.Subject,
			TextContent:        parsed.Text,
			HTMLContent:        parsed.HTML,
			HeadersJSON:        parsed.HeadersJSON,
			OccupiedBytes:      quota.OccupiedOf("", 0, parsed.Text, parsed.HTML, sumAttachmentBytes(parsed.Attachments)),
			OccupiedBytesReady: true,
			ExpiresAt:          now.Add(s.service.Config.MessageRetention),
		}
		if msg.FromAddress == "" {
			msg.FromAddress = s.from
		}
		if err := s.service.DB.Transaction(func(tx *gorm.DB) error {
			if err := tx.Create(&msg).Error; err != nil {
				return err
			}
			if err := appdb.IncrementMessageDailyStat(tx, now, 1); err != nil {
				return err
			}
			if err := createMessageAttachments(tx, msg.ID, parsed.Attachments); err != nil {
				return err
			}
			if err := runExtractors(tx, msg); err != nil {
				slog.Warn("extractor evaluate failed", "message_id", msg.ID, "error", err)
			}
			return webhook.EnqueueMessage(tx, s.service.Config, msg)
		}); err != nil {
			slog.Warn("smtp failed to store message", "recipient", msg.Recipient, "message_id", msg.ID, "error", err)
			observability.ObserveSMTPMessageRejected("store_error")
			return &gosmtp.SMTPError{Code: 451, Message: "failed to store message"}
		}
		observability.ObserveSMTPMessageReceived()
		if s.service.Hub != nil {
			s.service.Hub.Publish(recipient.Parts.Recipient, events.MessageEvent{
				ID:        msg.ID,
				Recipient: msg.Recipient,
				Subject:   msg.Subject,
				From:      msg.FromAddress,
				CreatedAt: now.Format(time.RFC3339),
			})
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
