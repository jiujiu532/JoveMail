package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"jovemail/internal/domain"
	"jovemail/internal/domainpool"
	"jovemail/internal/events"
	"jovemail/internal/models"
	"jovemail/internal/scheduler"

	"gorm.io/gorm"
)

const (
	DomainCheckTriggerSchedule = "schedule"
	DomainCheckTriggerManual   = "manual"

	DomainCheckStatusRunning  = "running"
	DomainCheckStatusSuccess  = "success"
	DomainCheckStatusFailed   = "failed"
	DomainCheckStatusCanceled = "canceled"

	DomainHealthStatusHealthy   = "healthy"
	DomainHealthStatusUnhealthy = "unhealthy"
	DomainHealthStatusError     = "error"
)

var (
	ErrDomainCheckAlreadyRunning   = errors.New("domain check run already running")
	ErrDomainCheckSettingsConflict = errors.New("domain check settings changed, reload before saving")
)

type DomainHealthJob struct {
	DB            *gorm.DB
	Checker       domain.DNSChecker
	Hub           *events.Hub
	MailStore     domainpool.BlobStore
	OnRunProgress func(run models.DomainCheckRun)

	// 手动和定时入口共用此实例。只串行化任务登记和下次调度时间更新。
	runMu sync.Mutex
}

func (j *DomainHealthJob) emitRunProgress(runID uint) {
	if j == nil || j.OnRunProgress == nil || j.DB == nil || runID == 0 {
		return
	}
	var run models.DomainCheckRun
	if err := j.DB.Where("id = ?", runID).First(&run).Error; err != nil {
		return
	}
	j.OnRunProgress(run)
}

type domainCheckOutcome struct {
	domain models.Domain
	record models.DomainCheckResultRecord
	result healthProbe
	passed bool
	err    error
}

func NewDomainHealthJob(db *gorm.DB, checker domain.DNSChecker, hub *events.Hub) *DomainHealthJob {
	return NewDomainHealthJobWithStore(db, checker, hub, nil)
}

func NewDomainHealthJobWithStore(db *gorm.DB, checker domain.DNSChecker, hub *events.Hub, store domainpool.BlobStore) *DomainHealthJob {
	return &DomainHealthJob{DB: db, Checker: checker, Hub: hub, MailStore: store}
}

func StartDomainHealthMonitor(ctx context.Context, job *DomainHealthJob) {
	if job == nil {
		return
	}
	go scheduler.Every(ctx, "domain-health-monitor", time.Minute, true, func(taskCtx context.Context) {
		if err := job.RunDue(taskCtx); err != nil && !errors.Is(err, ErrDomainCheckAlreadyRunning) {
			slog.Warn("domain health monitor tick failed", "error", err)
		}
	})
}

func EnsureDomainCheckSettings(db *gorm.DB) (models.DomainCheckSettings, error) {
	var settings models.DomainCheckSettings
	err := db.First(&settings, "id = ?", 1).Error
	if err == nil {
		settings = normalizeDomainCheckSettings(settings)
		if settings.Revision < 1 {
			settings.Revision = 1
		}
		return settings, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return settings, err
	}
	now := time.Now()
	settings = models.DomainCheckSettings{
		ID:                1,
		Enabled:           true,
		IntervalMinutes:   30,
		TimeoutMS:         3500,
		MaxConcurrency:    5,
		ResolverListJSON:  mustMarshalJSON(defaultDomainCheckResolvers()),
		CheckInactive:     false,
		FailureThreshold:  2,
		RecoveryThreshold: 1,
		Revision:          1,
		NextRunAt:         &now,
	}
	if err := db.Create(&settings).Error; err != nil {
		if err2 := db.First(&settings, "id = ?", 1).Error; err2 != nil {
			return settings, err
		}
		settings = normalizeDomainCheckSettings(settings)
		if settings.Revision < 1 {
			settings.Revision = 1
		}
		return settings, nil
	}
	return settings, nil
}

// SaveDomainCheckSettings 仅更新域名巡检配置列，绝不覆盖后台巡检刚刷新的 last_run_at/next_run_at 与 revision。
func SaveDomainCheckSettings(db *gorm.DB, settings models.DomainCheckSettings) (models.DomainCheckSettings, error) {
	if _, err := EnsureDomainCheckSettings(db); err != nil {
		return settings, err
	}
	settings.ID = 1
	settings = normalizeDomainCheckSettings(settings)
	updates := domainCheckSettingsConfigUpdates(settings)
	if err := db.Model(&models.DomainCheckSettings{}).Where("id = ?", 1).Updates(updates).Error; err != nil {
		return settings, err
	}
	var reloaded models.DomainCheckSettings
	if err := db.First(&reloaded, "id = ?", 1).Error; err != nil {
		return settings, err
	}
	return normalizeDomainCheckSettings(reloaded), nil
}

// SaveDomainCheckSettingsVersioned 在事务内按预期版本号条件更新域名巡检配置列并递增 revision，
// 绝不触碰后台巡检实时维护的 last_run_at / next_run_at。
func SaveDomainCheckSettingsVersioned(tx *gorm.DB, expectedVersion int64, settings models.DomainCheckSettings) (models.DomainCheckSettings, error) {
	settings.ID = 1
	settings = normalizeDomainCheckSettings(settings)
	updates := domainCheckSettingsConfigUpdates(settings)
	updates["revision"] = expectedVersion + 1
	// 兼容异常未回填的 revision < 1 行（当 expectedVersion == 1 时视同基线版本 1 并推进至 2）。
	res := tx.Model(&models.DomainCheckSettings{}).
		Where("id = ? AND (revision = ? OR (? = 1 AND revision < 1))", 1, expectedVersion, expectedVersion).
		Updates(updates)
	if res.Error != nil {
		return settings, res.Error
	}
	if res.RowsAffected != 1 {
		return settings, ErrDomainCheckSettingsConflict
	}
	var reloaded models.DomainCheckSettings
	if err := tx.First(&reloaded, "id = ?", 1).Error; err != nil {
		return settings, err
	}
	return normalizeDomainCheckSettings(reloaded), nil
}

func domainCheckSettingsConfigUpdates(settings models.DomainCheckSettings) map[string]any {
	return map[string]any{
		"enabled":            settings.Enabled,
		"interval_minutes":   settings.IntervalMinutes,
		"timeout_ms":         settings.TimeoutMS,
		"max_concurrency":    settings.MaxConcurrency,
		"resolver_list_json": settings.ResolverListJSON,
		"check_inactive":     settings.CheckInactive,
		"failure_threshold":  settings.FailureThreshold,
		"recovery_threshold": settings.RecoveryThreshold,
	}
}

func DomainCheckResolvers(settings models.DomainCheckSettings) []string {
	var resolvers []string
	if err := json.Unmarshal([]byte(settings.ResolverListJSON), &resolvers); err != nil {
		return defaultDomainCheckResolvers()
	}
	out := make([]string, 0, len(resolvers))
	seen := map[string]bool{}
	for _, resolver := range resolvers {
		resolver = strings.TrimSpace(resolver)
		if resolver == "" || seen[resolver] {
			continue
		}
		seen[resolver] = true
		out = append(out, resolver)
	}
	if len(out) == 0 {
		return defaultDomainCheckResolvers()
	}
	return out
}

func domainCheckOptions(settings models.DomainCheckSettings) domain.CheckOptions {
	return domain.CheckOptions{
		Resolvers:     DomainCheckResolvers(settings),
		Timeout:       time.Duration(settings.TimeoutMS) * time.Millisecond,
		MaxConcurrent: settings.MaxConcurrency,
	}
}

func (j *DomainHealthJob) RunDue(ctx context.Context) error {
	j.runMu.Lock()
	settings, err := EnsureDomainCheckSettings(j.DB)
	if err != nil {
		j.runMu.Unlock()
		return err
	}
	if !settings.Enabled {
		j.runMu.Unlock()
		return nil
	}
	if settings.LastRunAt != nil && settings.NextRunAt != nil && settings.NextRunAt.After(time.Now()) {
		j.runMu.Unlock()
		return nil
	}
	run, err := j.createRunLocked(DomainCheckTriggerSchedule)
	j.runMu.Unlock()
	if err != nil {
		return err
	}
	if j.OnRunProgress != nil {
		j.OnRunProgress(run)
	}
	go j.executeRun(context.WithoutCancel(ctx), run.ID, settings)
	return nil
}

func (j *DomainHealthJob) StartRun(ctx context.Context, trigger string) (models.DomainCheckRun, error) {
	j.runMu.Lock()
	settings, err := EnsureDomainCheckSettings(j.DB)
	if err != nil {
		j.runMu.Unlock()
		return models.DomainCheckRun{}, err
	}
	run, err := j.createRunLocked(trigger)
	j.runMu.Unlock()
	if err != nil {
		return run, err
	}
	if j.OnRunProgress != nil {
		j.OnRunProgress(run)
	}
	go j.executeRun(context.WithoutCancel(ctx), run.ID, settings)
	return run, nil
}

func (j *DomainHealthJob) createRunLocked(trigger string) (models.DomainCheckRun, error) {
	var existing models.DomainCheckRun
	err := j.DB.Where("status = ?", DomainCheckStatusRunning).Order("started_at desc").First(&existing).Error
	if err == nil {
		return existing, ErrDomainCheckAlreadyRunning
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return models.DomainCheckRun{}, err
	}

	run := models.DomainCheckRun{
		Trigger:   trigger,
		Status:    DomainCheckStatusRunning,
		StartedAt: time.Now(),
		Revision:  1,
	}
	if err := j.DB.Create(&run).Error; err != nil {
		return run, err
	}
	return run, nil
}

func (j *DomainHealthJob) executeRun(ctx context.Context, runID uint, settings models.DomainCheckSettings) {
	if err := RunPendingDomainCleanup(j.DB, time.Now()); err != nil {
		j.finishRun(runID, DomainCheckStatusFailed, err.Error())
		return
	}

	query := j.DB.Model(&models.Domain{})
	if !settings.CheckInactive {
		query = query.Where("active = ?", true)
	}
	var total int64
	var lastID uint
	if err := query.Session(&gorm.Session{}).Select("COALESCE(MAX(id),0)").Scan(&lastID).Error; err != nil {
		j.finishRun(runID, DomainCheckStatusFailed, err.Error())
		return
	}
	query = query.Where("id <= ?", lastID)
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		j.finishRun(runID, DomainCheckStatusFailed, err.Error())
		return
	}
	if err := j.DB.Model(&models.DomainCheckRun{}).Where("id = ?", runID).Updates(map[string]any{
		"total":    total,
		"revision": gorm.Expr("revision + 1"),
	}).Error; err != nil {
		j.finishRun(runID, DomainCheckStatusFailed, err.Error())
		return
	}
	j.emitRunProgress(runID)

	options := domainCheckOptions(settings)
	saveFailed := false
	checked, passed, failed := 0, 0, 0
	var cursor uint
	// 固定本轮最大 ID，分批读取域名；结果通道仅按并发数缓冲。
	for ctx.Err() == nil && cursor < lastID {
		var domains []models.Domain
		if err := query.Session(&gorm.Session{}).Where("id > ?", cursor).Order("id").Limit(100).Find(&domains).Error; err != nil {
			j.finishRun(runID, DomainCheckStatusFailed, err.Error())
			return
		}
		if len(domains) == 0 {
			break
		}
		cursor = domains[len(domains)-1].ID
		for outcome := range j.checkDomains(ctx, domains, runID, options) {
			checked++
			if outcome.passed {
				passed++
			} else if outcome.err == nil {
				// 无法判断的探测只记已检查及错误明细，不计明确失败。
				failed++
			}
			if err := j.DB.Create(&outcome.record).Error; err != nil {
				saveFailed = true
				slog.Warn("failed to save domain check result", "domain", outcome.domain.Domain, "error", err)
			}
			if outcome.err == nil {
				if err := j.applyHealthResult(outcome.domain, outcome.result, outcome.passed, runID, settings); err != nil {
					saveFailed = true
					slog.Warn("failed to apply domain check", "domain_id", outcome.domain.ID, "error", err)
				}
			}
			if err := j.DB.Model(&models.DomainCheckRun{}).Where("id = ?", runID).Updates(map[string]interface{}{
				"checked":  checked,
				"passed":   passed,
				"failed":   failed,
				"revision": gorm.Expr("revision + 1"),
			}).Error; err != nil {
				saveFailed = true
			} else {
				j.emitRunProgress(runID)
			}
		}

	}
	if checked != int(total) && ctx.Err() == nil {
		j.finishRun(runID, DomainCheckStatusFailed, "domain set changed during health check")
		return
	}
	if ctx.Err() != nil {
		j.finishRun(runID, DomainCheckStatusCanceled, ctx.Err().Error())
		return
	}
	if saveFailed {
		j.finishRun(runID, DomainCheckStatusFailed, "could not persist domain health results")
		return
	}
	j.finishRun(runID, DomainCheckStatusSuccess, "")
}

func (j *DomainHealthJob) checkDomains(ctx context.Context, domains []models.Domain, runID uint, options domain.CheckOptions) <-chan domainCheckOutcome {
	workerCount := options.MaxConcurrent
	if workerCount < 1 {
		workerCount = 1
	}
	if workerCount > len(domains) && len(domains) > 0 {
		workerCount = len(domains)
	}
	work := make(chan models.Domain)
	outcomes := make(chan domainCheckOutcome, workerCount)
	var wg sync.WaitGroup
	for i := 0; i < workerCount; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for d := range work {
				outcomes <- j.checkOne(ctx, d, runID, options)
			}
		}()
	}
	go func() {
		defer close(outcomes)
		for _, d := range domains {
			select {
			case <-ctx.Done():
				close(work)
				wg.Wait()
				return
			case work <- d:
			}
		}
		close(work)
		wg.Wait()
	}()
	return outcomes
}

func (j *DomainHealthJob) checkOne(ctx context.Context, d models.Domain, runID uint, options domain.CheckOptions) domainCheckOutcome {
	start := time.Now()
	result, passed, err := probeHealth(ctx, j.Checker, d, options)
	// 生产巡检保留原有到期信息。替身探针不触发额外的外部查询。
	switch j.Checker.ProbeRunner.(type) {
	case nil, domain.MiekgDNSProbeRunner, *domain.MiekgDNSProbeRunner:
		if expires, lookupErr := domain.LookupDomainExpiry(ctx, d.Domain); lookupErr == nil {
			result.DomainExpiresAt = expires
		}
	}
	status := DomainHealthStatusUnhealthy
	if passed {
		status = DomainHealthStatusHealthy
	} else if err != nil {
		status = DomainHealthStatusError
	}
	record := models.DomainCheckResultRecord{
		RunID:         runID,
		DomainID:      d.ID,
		Domain:        d.Domain,
		ExpectedMX:    strings.TrimSuffix(strings.ToLower(j.Checker.Config.ExpectedMX), "."),
		MXVerified:    result.MXVerified,
		WildcardOK:    !result.WildcardChecked || result.WildcardEnabled,
		Status:        status,
		MXRecordsJSON: mustMarshalJSON(result.MXRecords),
		ProbesJSON: mustMarshalJSON(map[string][]domain.DNSProbe{
			"dns_checks":          result.DNSChecks,
			"wildcard_dns_checks": result.WildcardDNSChecks,
		}),
		DurationMS: time.Since(start).Milliseconds(),
		CreatedAt:  time.Now(),
	}
	if err != nil {
		record.ErrorMessage = err.Error()
	} else {
		record.ErrorMessage = result.CheckMessage
	}
	return domainCheckOutcome{domain: d, record: record, result: result, passed: passed, err: err}
}

func (j *DomainHealthJob) finishRun(runID uint, status string, message string) {
	j.runMu.Lock()
	now := time.Now()
	updates := map[string]interface{}{
		"status":      status,
		"finished_at": &now,
		"revision":    gorm.Expr("revision + 1"),
	}
	if message != "" {
		updates["error_message"] = message
	}
	_ = j.DB.Model(&models.DomainCheckRun{}).Where("id = ?", runID).Updates(updates).Error

	settings, err := EnsureDomainCheckSettings(j.DB)
	if err != nil {
		j.runMu.Unlock()
		slog.Warn("failed to load domain check settings after run", "error", err)
		j.emitRunProgress(runID)
		return
	}
	next := now.Add(time.Duration(settings.IntervalMinutes) * time.Minute)
	_ = j.DB.Model(&models.DomainCheckSettings{}).Where("id = ?", 1).Updates(map[string]interface{}{
		"last_run_at": &now,
		"next_run_at": &next,
	}).Error
	j.runMu.Unlock()
	j.emitRunProgress(runID)
}

func normalizeDomainCheckSettings(settings models.DomainCheckSettings) models.DomainCheckSettings {
	if settings.IntervalMinutes <= 0 {
		settings.IntervalMinutes = 30
	}
	if settings.TimeoutMS <= 0 {
		settings.TimeoutMS = 3500
	}
	if settings.MaxConcurrency <= 0 {
		settings.MaxConcurrency = 5
	}
	if settings.FailureThreshold <= 0 {
		settings.FailureThreshold = 2
	}
	if settings.RecoveryThreshold <= 0 {
		settings.RecoveryThreshold = 1
	}
	if strings.TrimSpace(settings.ResolverListJSON) == "" {
		settings.ResolverListJSON = mustMarshalJSON(defaultDomainCheckResolvers())
	}
	return settings
}

func defaultDomainCheckResolvers() []string {
	return []string{"1.1.1.1:53", "8.8.8.8:53", "223.5.5.5:53"}
}

func mustMarshalJSON(value interface{}) string {
	raw, err := json.Marshal(value)
	if err != nil {
		return "[]"
	}
	return string(raw)
}
