package spool

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/extractor"
	"jovemail/internal/localday"
	mailparser "jovemail/internal/mail"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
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
	Calendar  *localday.Calendar
	Retention time.Duration
	// EnqueueWebhook if set is called after message create inside transaction.
	EnqueueWebhook func(tx *gorm.DB, msg models.Message) error
	// 仅在作业缺少接收时间时按当前限制解析。已验收的原信不按新配置重判。
	MaxMessageBytes    int64
	MaxAttachmentBytes int64
	WorkerID           string
	// CheckEpoch 在领单前及物化提交前快速校验职责配置代次；返回 false 时立即跳过领单或放弃提交。
	CheckEpoch func() bool
	// CheckEpochTx 在领单与物化写事务内原子校验职责配置代次；返回 false 或报错一律中止回滚，
	// 消除外部 Worker 心跳周期空窗内的旧写与抢单风险。
	CheckEpochTx func(tx *gorm.DB) (bool, error)
	// OnMessage 在邮件物化事务提交成功且推送本地 Hub 后调用（绝不在事务内或持锁调用），
	// 供独立 inbound Worker 写入跨进程事件发件箱。
	OnMessage func(recipient string, ev events.MessageEvent)

	mu         sync.Mutex
	draining   atomic.Bool
	loopCancel context.CancelFunc
	inFlight   sync.WaitGroup
}

func (p *Processor) Start(ctx context.Context) {
	if p == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if p.WorkerID == "" {
		p.WorkerID = "spool-" + uuid.NewString()[:8]
	}
	loopCtx, cancelLoop := context.WithCancel(ctx)
	// 在途物化事务不受外层循环停止信号直接打断，配合 Drain 平滑收尾。
	workCtx := context.WithoutCancel(ctx)
	p.mu.Lock()
	p.loopCancel = cancelLoop
	p.mu.Unlock()
	defer func() {
		cancelLoop()
		p.mu.Lock()
		p.loopCancel = nil
		p.mu.Unlock()
	}()

	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		for !p.draining.Load() && loopCtx.Err() == nil {
			processed, err := p.ProcessOne(workCtx)
			if err != nil {
				slog.Warn("spool process failed", "error", err)
				break
			}
			if !processed {
				break
			}
		}
		if p.draining.Load() || loopCtx.Err() != nil {
			return
		}
		select {
		case <-loopCtx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Drain 设置排空停止标记阻止继续领取新入站任务，并在 ctx 截止前等待当前在途 ProcessOne 完成。
func (p *Processor) Drain(ctx context.Context) error {
	if p == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	p.mu.Lock()
	p.draining.Store(true)
	cancelLoop := p.loopCancel
	p.mu.Unlock()
	if cancelLoop != nil {
		cancelLoop()
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		p.inFlight.Wait()
	}()

	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

const (
	claimLease            = 2 * time.Minute
	maxSQLiteClaimRetries = 5
)

var (
	errClaimLost        = errors.New("spool claim expired or replaced")
	errClaimContention  = errors.New("spool claim contention")
	errEpochStale       = errors.New("spool worker role epoch stale")
	errEpochCheckFailed = errors.New("spool worker role epoch check failed")
)

func (p *Processor) verifyEpochTx(tx *gorm.DB) error {
	if p == nil || p.CheckEpochTx == nil {
		return nil
	}
	ok, err := p.CheckEpochTx(tx)
	if err != nil {
		return fmt.Errorf("%w: %w", errEpochCheckFailed, err)
	}
	if !ok {
		return errEpochStale
	}
	return nil
}

func (p *Processor) finishClaimChecked(db *gorm.DB, item *models.InboundSpoolItem, changes map[string]any) error {
	if p != nil && p.CheckEpoch != nil && !p.CheckEpoch() {
		return errClaimLost
	}
	if p == nil || p.CheckEpochTx == nil {
		return finishClaim(db, item, changes)
	}
	return db.Transaction(func(tx *gorm.DB) error {
		if err := p.verifyEpochTx(tx); err != nil {
			if errors.Is(err, errEpochStale) {
				return errClaimLost
			}
			return err
		}
		return finishClaim(tx, item, changes)
	})
}

func (p *Processor) failItemChecked(db *gorm.DB, item *models.InboundSpoolItem, cause error) error {
	status := models.SpoolStatusFailed
	var next *time.Time
	if item.MaxAttempts <= 0 || item.AttemptCount < item.MaxAttempts {
		status = models.SpoolStatusPending
		retryAt := db.NowFunc().Add(time.Duration(item.AttemptCount) * time.Minute)
		next = &retryAt
	}
	return p.finishClaimChecked(db, item, map[string]any{
		"status": status, "last_error": cause.Error(), "next_attempt_at": next,
	})
}

func isSQLiteBusyErr(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "database is locked") ||
		strings.Contains(lower, "database table is locked") ||
		strings.Contains(lower, "sqlite_busy") ||
		strings.Contains(lower, "database is deadlocked")
}

func claimable(tx *gorm.DB, now time.Time) *gorm.DB {
	return tx.Where(
		`(status = ? AND (next_attempt_at IS NULL OR next_attempt_at <= ? OR
			(last_error = ? AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = inbound_spool_items.owner_id AND users.enabled = ?))))
			OR (status = ? AND locked_at <= ?)`,
		models.SpoolStatusPending, now, errRecipientPaused.Error(), false, models.SpoolStatusProcessing, now.Add(-claimLease),
	)
}

func (p *Processor) ProcessOne(ctx context.Context) (bool, error) {
	if p == nil || p.DB == nil || p.Store == nil {
		return false, fmt.Errorf("spool processor not configured")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}

	p.mu.Lock()
	if p.draining.Load() {
		p.mu.Unlock()
		return false, nil
	}
	p.inFlight.Add(1)
	p.mu.Unlock()
	defer p.inFlight.Done()

	if p.CheckEpoch != nil && !p.CheckEpoch() {
		return false, nil
	}

	workerID := p.WorkerID
	if workerID == "" {
		workerID = "spool-" + uuid.NewString()[:8]
	}
	db := DeliveryDB(p.DB.WithContext(ctx))
	isPostgres := db.Dialector != nil && strings.EqualFold(db.Name(), "postgres")
	_, inOuterTx := db.Statement.ConnPool.(gorm.TxCommitter)
	maxAttempts := 1
	if !isPostgres && !inOuterTx {
		maxAttempts = maxSQLiteClaimRetries + 1
	}

	var item models.InboundSpoolItem
	var err error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		if p.draining.Load() || (p.CheckEpoch != nil && !p.CheckEpoch()) {
			return false, nil
		}
		item = models.InboundSpoolItem{}
		err = db.Transaction(func(tx *gorm.DB) error {
			if err := p.verifyEpochTx(tx); err != nil {
				return err
			}
			now := tx.NowFunc()
			q := claimable(tx, now).Order("id asc")
			if tx.Dialector != nil && strings.EqualFold(tx.Name(), "postgres") {
				q = q.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"})
			}
			if err := q.First(&item).Error; err != nil {
				return err
			}
			// 每次领取都递增次数，防止同名 Worker 重领后旧任务仍能写回。
			result := claimable(tx.Model(&models.InboundSpoolItem{}), now).
				Where("id = ?", item.ID).
				Updates(map[string]any{
					"status":        models.SpoolStatusProcessing,
					"attempt_count": gorm.Expr("attempt_count + 1"),
					"locked_at":     now,
					"locked_by":     workerID,
				})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected != 1 {
				return errClaimContention
			}
			return tx.First(&item, item.ID).Error
		})
		if err == nil || errors.Is(err, gorm.ErrRecordNotFound) || errors.Is(err, errEpochStale) {
			break
		}
		if errors.Is(err, errClaimContention) {
			if attempt == maxAttempts-1 {
				return false, nil
			}
			continue
		}
		if isPostgres || inOuterTx || !isSQLiteBusyErr(err) || attempt == maxAttempts-1 {
			break
		}
		backoff := time.Duration(attempt+1) * 20 * time.Millisecond
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false, ctx.Err()
		case <-timer.C:
		}
	}
	if errors.Is(err, gorm.ErrRecordNotFound) || errors.Is(err, errClaimContention) || errors.Is(err, errEpochStale) {
		return false, nil
	}
	if err != nil {
		return false, err
	}

	if err := p.materialize(ctx, db, &item); err != nil {
		if errors.Is(err, errClaimLost) || errors.Is(err, errEpochCheckFailed) {
			return true, err
		}
		if errors.Is(err, errRecipientPaused) {
			// 停用期间只等恢复或原保留期截止，既不空转也不消耗失败重试名额。
			return true, p.finishClaimChecked(db, &item, map[string]any{
				"status": models.SpoolStatusPending, "last_error": errRecipientPaused.Error(), "next_attempt_at": item.NextAttemptAt,
				"max_attempts": gorm.Expr("CASE WHEN max_attempts > 0 THEN max_attempts + 1 ELSE max_attempts END"),
			})
		}
		if errors.Is(err, errRecipientGone) {
			// 物化事务已回滚。仅结束本次作业，不重试、不产生投递事件。
			return true, p.finishClaimChecked(db, &item, map[string]any{
				"status": models.SpoolStatusCompleted, "last_error": "", "next_attempt_at": nil,
			})
		}
		return true, errors.Join(err, p.failItemChecked(db, &item, err))
	}
	return true, nil
}

func (p *Processor) materialize(ctx context.Context, db *gorm.DB, item *models.InboundSpoolItem) error {
	retention := item.Retention
	if retention <= 0 {
		retention = p.Retention
	}
	if retention <= 0 {
		retention = 24 * time.Hour
	}
	// 缺失到站时间时只为保留期兜底，不推算核对证据。
	accepted := item.CreatedAt.UTC()
	base := accepted
	if base.IsZero() {
		base = db.NowFunc()
	}
	policy := quota.InboundPolicy{Retention: retention}
	item.NextAttemptAt = policy.ExpiresAt(base, item.MailboxExpiresAt)
	if !item.NextAttemptAt.After(db.NowFunc()) {
		return errRecipientGone
	}
	raw, err := p.Store.Read(item.RawStorageKey)
	if err != nil {
		return fmt.Errorf("read raw eml: %w", err)
	}
	options := mailparser.ParseOptions{
		MaxAttachmentBytes:  maxBytes(p.MaxAttachmentBytes, p.MaxMessageBytes),
		MaxBodyBytes:        maxBytes(p.MaxMessageBytes, 10*1024*1024),
		KeepAttachmentBytes: true,
	}
	if !accepted.IsZero() {
		// SMTP 已校验并保存不可变原信。现有传输解码不扩大字节数，重试以原信大小为界。
		options.MaxAttachmentBytes = int64(len(raw))
		options.MaxBodyBytes = int64(len(raw))
	}
	parsed, err := mailparser.ParseWithOptions(raw, options)
	if err != nil {
		return fmt.Errorf("parse: %w", err)
	}
	messageID := item.MessageID
	if messageID == "" {
		messageID = uuid.NewString()
	}
	// 旧领取者可能还在写文件。重试使用独立的存储键，回滚残留由 GC 核对。
	attachmentScope := messageID
	if item.AttemptCount > 1 {
		attachmentScope = fmt.Sprintf("%s-%d", messageID, item.AttemptCount)
	}
	storageKeys := make(map[int]string, len(parsed.Attachments))
	for i := range parsed.Attachments {
		att := &parsed.Attachments[i]
		// 零字节附件同样需要正式存储键，下载接口用它区分空文件与未保存内容。
		seq := att.Sequence
		if seq <= 0 {
			seq = i + 1
		}
		key, storeErr := p.Store.StoreAttachment(attachmentScope, seq, att.Filename, att.Content)
		if storeErr != nil {
			return fmt.Errorf("store attachment: %w", storeErr)
		}
		if strings.TrimSpace(key) == "" {
			return errors.New("store attachment: missing storage key")
		}
		storageKeys[seq] = key
		att.Content = nil
	}
	msg := models.Message{
		ID:                 messageID,
		Recipient:          item.Recipient,
		RecipientLocal:     localPart(item.Recipient),
		RecipientDomain:    domainPart(item.Recipient),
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
	}
	if !accepted.IsZero() {
		msg.AcceptedAt = &accepted
	}
	if msg.FromAddress == "" {
		msg.FromAddress = "unknown@localhost"
	}

	// 进入物化提交事务前在事务外复核配置代次，防止回退一体后旧外部节点提交迟到结果，同时避免 SQLite 单连接池在事务内自锁。
	isPostgres := db.Dialector != nil && strings.EqualFold(db.Name(), "postgres")
	_, inOuterTx := db.Statement.ConnPool.(gorm.TxCommitter)
	maxCommitAttempts := 1
	if !isPostgres && !inOuterTx {
		maxCommitAttempts = maxSQLiteClaimRetries + 1
	}

	for attempt := 0; attempt < maxCommitAttempts; attempt++ {
		if p.CheckEpoch != nil && !p.CheckEpoch() {
			return errClaimLost
		}
		attemptItem := *item
		attemptMsg := msg
		err = db.Transaction(func(tx *gorm.DB) error {
			// 在物化提交事务内原子复核配置代次，消除外部 Worker 心跳周期空窗内的迟到提交。
			if epochErr := p.verifyEpochTx(tx); epochErr != nil {
				if errors.Is(epochErr, errEpochStale) {
					return errClaimLost
				}
				return epochErr
			}
			// 文件读写期间可能已被重领。先锁定本次作业，避免旧处理器进入投递回调。
			var claim models.InboundSpoolItem
			err := activeClaim(tx, &attemptItem).Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").Take(&claim).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errClaimLost
			}
			if err != nil {
				return err
			}
			root, err := LockRecipient(tx, &attemptItem)
			if err != nil {
				return err
			}
			attemptMsg.RootDomain = root
			attemptMsg.ExpiresAt = policy.ExpiresAt(base, attemptItem.MailboxExpiresAt).UTC()
			if err := checkDeadline(&attemptItem, attemptMsg.ExpiresAt, tx.NowFunc()); err != nil {
				return err
			}
			if err := tx.Create(&attemptMsg).Error; err != nil {
				return err
			}
			// SMTP 入队时已有接收证据，直接入队的作业在物化时补齐，不能覆盖更早的接收记录。
			evidence := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "message_id"}}, DoNothing: true})
			if err := models.RecordDeliveryEvidence(evidence, attemptMsg); err != nil {
				return err
			}
			cal, calErr := appdb.ResolveSiteCalendarOrLegacy(tx, p.Calendar)
			if calErr != nil {
				return calErr
			}
			if err := appdb.IncrementMessageDailyStat(tx, cal, attemptMsg.CreatedAt, 1); err != nil {
				return err
			}
			if err := createAttachments(tx, attemptMsg.ID, parsed.Attachments, storageKeys); err != nil {
				return err
			}
			if err := runExtractors(tx, attemptMsg); err != nil {
				slog.Warn("extractor failed", "message_id", attemptMsg.ID, "error", err)
			}
			if p.EnqueueWebhook != nil {
				if err := checkDeadline(&attemptItem, attemptMsg.ExpiresAt, tx.NowFunc()); err != nil {
					return err
				}
				if err := p.EnqueueWebhook(tx, attemptMsg); err != nil {
					return err
				}
			}
			// 最后一次条件更新失去租约或写入期间到期时，连同 Webhook 一起回滚。
			if err := finishClaim(tx, &attemptItem, map[string]any{
				"status": models.SpoolStatusCompleted, "message_id": attemptMsg.ID,
				"last_error": "", "next_attempt_at": nil,
			}); err != nil {
				return err
			}
			return checkDeadline(&attemptItem, attemptMsg.ExpiresAt, tx.NowFunc())
		})
		if err == nil {
			*item = attemptItem
			msg = attemptMsg
			break
		}
		if isPostgres || inOuterTx || !isSQLiteBusyErr(err) || attempt == maxCommitAttempts-1 {
			break
		}
		backoff := time.Duration(attempt+1) * 20 * time.Millisecond
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
	if err != nil {
		return err
	}
	// 仅提交后提示本进程的订阅者，并触发跨进程事件桥接回调（绝不在事务内或持锁调用）。
	if checkDeadline(item, msg.ExpiresAt, db.NowFunc()) == nil {
		ev := events.MessageEvent{
			ID:        msg.ID,
			Recipient: msg.Recipient,
			Subject:   msg.Subject,
			From:      msg.FromAddress,
			CreatedAt: msg.CreatedAt.Format(time.RFC3339),
		}
		if p.Hub != nil {
			p.Hub.Publish(msg.Recipient, ev)
		}
		if p.OnMessage != nil {
			p.OnMessage(msg.Recipient, ev)
		}
	}
	return nil
}

func checkDeadline(item *models.InboundSpoolItem, expires, now time.Time) error {
	if item.LockedAt == nil || !item.LockedAt.Add(claimLease).After(now) {
		return errClaimLost
	}
	if !expires.After(now) {
		return errRecipientGone
	}
	return nil
}

func activeClaim(tx *gorm.DB, item *models.InboundSpoolItem) *gorm.DB {
	return tx.Model(&models.InboundSpoolItem{}).
		Where("id = ? AND status = ? AND locked_by = ? AND attempt_count = ?",
			item.ID, models.SpoolStatusProcessing, item.LockedBy, item.AttemptCount).
		Where("locked_at > ?", tx.NowFunc().Add(-claimLease))
}

func finishClaim(tx *gorm.DB, item *models.InboundSpoolItem, changes map[string]any) error {
	changes["locked_at"] = nil
	changes["locked_by"] = ""
	result := activeClaim(tx, item).Updates(changes)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return errClaimLost
	}
	return nil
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

func maxBytes(v, fallback int64) int64 {
	if v > 0 {
		return v
	}
	return fallback
}
