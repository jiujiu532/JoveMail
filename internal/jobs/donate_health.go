package jobs

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/domain"
	"jovemail/internal/domainpool"
	"jovemail/internal/events"
	"jovemail/internal/models"
)

var errMXUncertain = errors.New("MX verification inconclusive")

// 解析器可能在所有探针超时时返回 not_found。至少一次明确响应才算缺失。
func definiteMX(r domain.CheckResult, err error) bool {
	if err != nil || r.DNSStatus == domain.DNSStatusError || r.DNSStatus == domain.DNSStatusPropagating {
		return false
	}
	if r.MXVerified {
		return true
	}
	if r.DNSStatus != domain.DNSStatusNotFound && r.DNSStatus != domain.DNSStatusMisconfigured {
		return false
	}
	for _, probe := range r.DNSChecks {
		if probe.Error == "" {
			return true
		}
	}
	// 没有可用解析器也会汇总为 not_found，不能据此停供或处罚。
	return len(r.DNSChecks) == 0 && len(r.MXRecords) > 0
}

type healthProbe struct {
	domain.CheckResult
	rootKnown, wildcardKnown bool
}

// 巡检明细保留原始响应。仅一侧有结论时，另一侧沿用已有验证结果。
func (p healthProbe) forUpdate(d models.Domain) domain.CheckResult {
	if !p.rootKnown {
		p.MXVerified = d.MXVerified
		p.MXRecords = []string{d.LastMXRecords}
	}
	if !p.wildcardKnown {
		p.WildcardEnabled = d.WildcardEnabled
	}
	return p.CheckResult
}

// 巡检和捐域手动验证只采集证据，由 applyHealthResult 统一处理阈值和供给变更。
func probeHealth(ctx context.Context, c domain.DNSChecker, d models.Domain, options domain.CheckOptions) (healthProbe, bool, error) {
	runner := c.ProbeRunner
	if runner == nil {
		runner = domain.MiekgDNSProbeRunner{}
	}
	options.StrictMX = options.StrictMX || c.Config.MXStrict
	expected := strings.TrimSuffix(strings.ToLower(c.Config.ExpectedMX), ".")
	r, err := runner.CheckMX(ctx, d.Domain, expected, options)
	donation := domainpool.IsDonation(d)
	checkWildcard := donation || d.WildcardEnabled || d.WildcardRequested
	rootKnown := definiteMX(r, err)
	wildcardKnown := false
	if checkWildcard {
		wildcard, werr := runner.CheckMX(ctx, "probe-"+d.VerificationToken+"."+d.Domain, expected, options)
		wildcardKnown = definiteMX(wildcard, werr)
		r.WildcardChecked = true
		r.WildcardEnabled = wildcard.MXVerified
		r.WildcardDNSChecks = wildcard.DNSChecks
		if donation && wildcardKnown && !r.WildcardEnabled {
			r.CheckMessage = "Wildcard MX is missing or misconfigured"
		}
	}
	if c.Config.DevMode && strings.HasSuffix(d.Domain, ".test") {
		r.MXVerified = true
		r.WildcardEnabled = checkWildcard
		rootKnown = true
		wildcardKnown = checkWildcard
	}
	probe := healthProbe{CheckResult: r, rootKnown: rootKnown, wildcardKnown: wildcardKnown}
	if ctx.Err() != nil {
		return probe, false, errMXUncertain
	}
	if donation {
		if (rootKnown && !r.MXVerified) || (wildcardKnown && !r.WildcardEnabled) {
			return probe, false, nil
		}
		if rootKnown && wildcardKnown {
			return probe, true, nil
		}
	} else {
		if (rootKnown && r.MXVerified) || (wildcardKnown && r.WildcardEnabled) {
			return probe, true, nil
		}
		if rootKnown && (!checkWildcard || wildcardKnown) {
			return probe, false, nil
		}
	}
	return probe, false, errMXUncertain
}

// CheckDonationMX 只检查本次捐赠，不登记全站巡检或改变下次调度时间。
func (j *DomainHealthJob) CheckDonationMX(ctx context.Context, d models.Domain) (domain.CheckResult, error) {
	settings, err := EnsureDomainCheckSettings(j.DB)
	if err != nil {
		return domain.CheckResult{}, err
	}
	out := j.checkOne(ctx, d, 0, domainCheckOptions(settings))
	result := out.result.CheckResult
	result.Domain = d.Domain
	if errors.Is(out.err, errMXUncertain) {
		result.CheckMessage = "主域或泛域 MX 查询结果不确定，供给状态未变，请稍后重试。"
		return result, nil
	}
	if out.err != nil {
		return result, out.err
	}
	return result, j.applyHealthResult(d, out.result, out.passed, 0, settings)
}

func (j *DomainHealthJob) applyHealthResult(observed models.Domain, probe healthProbe, passed bool, runID uint, s models.DomainCheckSettings) error {
	s = normalizeDomainCheckSettings(s)
	var notes []models.Notification
	err := j.DB.Transaction(func(tx *gorm.DB) error {
		var d models.Domain
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&d, observed.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			return err
		}
		if d.Domain != observed.Domain || d.PoolOrigin != observed.PoolOrigin || !sameHealthTime(d.DonatedAt, observed.DonatedAt) {
			return nil
		}
		if runID != 0 && d.LastHealthRunID != nil && *d.LastHealthRunID >= runID {
			return nil
		}
		// 手动检查没有全站 run ID。两种入口都丢弃已被取代的捐域快照，同一时刻还要比较计数。
		donation := domainpool.IsDonation(d)
		if donation != domainpool.IsDonation(observed) || donation && (!sameHealthTime(d.LastMXCheckAt, observed.LastMXCheckAt) ||
			d.HealthFailureCount != observed.HealthFailureCount || d.HealthRecoveryCount != observed.HealthRecoveryCount) {
			return nil
		}
		// 仅在锁内合并不确定的一侧，避免旧快照覆盖探测期间的更新。
		r := probe.forUpdate(d)
		now := tx.NowFunc()
		state := d.LastHealthStatus
		updates := map[string]any{"last_mx_check_at": now, "last_mx_records": strings.Join(r.MXRecords, ", "), "last_check_message": r.CheckMessage}
		if runID != 0 {
			updates["last_health_run_id"] = runID
		}
		if r.DomainExpiresAt != nil {
			updates["domain_expires_at"] = r.DomainExpiresAt
		}
		if r.WildcardChecked {
			updates["wildcard_requested"] = true
		}
		event := ""
		confirmed := false
		if passed {
			d.HealthFailureCount = 0
			d.HealthRecoveryCount++
			// 首次告警已停建，但尚未达到失败阈值，健康状态仍可能是 healthy。
			needsRecovery := state == DomainHealthStatusUnhealthy || (donation && d.PoolMembership == models.PoolMembershipSuspended)
			confirmed = !needsRecovery || d.HealthRecoveryCount >= s.RecoveryThreshold
			if confirmed {
				if state == DomainHealthStatusUnhealthy {
					event = "MX_RECOVERED"
				}
				updates["last_health_status"] = DomainHealthStatusHealthy
				updates["last_healthy_at"] = now
				updates["first_verified_at"] = gorm.Expr("COALESCE(first_verified_at, ?)", now)
				updates["pending_delete_at"] = nil
				updates["mx_auto_retry_enabled"] = false
				updates["mx_auto_retry_next_at"] = nil
			}
		} else {
			d.HealthRecoveryCount = 0
			d.HealthFailureCount++
			confirmed = d.HealthFailureCount >= s.FailureThreshold
			if confirmed {
				if state != DomainHealthStatusUnhealthy && (state == DomainHealthStatusHealthy || d.HasMailboxCapability()) {
					event = "MX_FAILED"
				}
				updates["last_health_status"] = DomainHealthStatusUnhealthy
				updates["last_unhealthy_at"] = now
			}
		}
		updates["health_failure_count"] = d.HealthFailureCount
		updates["health_recovery_count"] = d.HealthRecoveryCount
		// 捐域首次明确失败立即停建。双项通过但尚未达到恢复阈值时仅登记本轮明细。
		if confirmed || (donation && !passed) {
			updates["mx_verified"] = r.MXVerified
			updates["wildcard_enabled"] = r.WildcardEnabled
		}
		if donation && (!passed || d.PoolMembership == models.PoolMembershipSuspended) {
			var err error
			event, err = domainpool.ApplyDonationHealth(tx, d, passed, confirmed, time.Time{})
			if err != nil {
				return err
			}
		}
		if err := tx.Model(&d).Updates(updates).Error; err != nil {
			return err
		}
		if event == "" {
			return nil
		}
		msg := map[string]string{
			"MX_RECOVERED":      "主机记录已恢复。",
			"MX_FAILED":         "MX 连续验证失败，请核对记录。",
			"DONATE_MX_WARNING": "主域或泛域 MX 异常，已暂停新建邮箱，请检查两条记录。",
			"DONATE_PAUSED":     "MX 持续异常，已暂停新建、有效计时和该域名的成长贡献。请在修复宽限期内恢复两条记录。",
			"DONATE_EXITED_MX":  "修复宽限期已满且 MX 仍异常，已退出公共供应池并记一次违规。已有邮箱和邮件保留。",
		}[event]
		if event == "MX_RECOVERED" && donation {
			msg = "主域和泛域 MX 已恢复，重新开放建箱并继续有效计时。"
		}
		notes = append(notes, models.Notification{UserID: d.OwnerID, DomainID: &d.ID, Type: event, Message: fmt.Sprintf("%s · %s", d.Domain, msg), CreatedAt: now})
		if event == "MX_FAILED" && d.OwnerID != nil {
			global := notes[0]
			global.UserID = nil
			notes = append(notes, global)
		}
		return tx.Create(&notes).Error
	})
	if err == nil && j.Hub != nil {
		for _, n := range notes {
			j.Hub.PublishNotification(notificationKeys(n.UserID), events.NotificationEvent{ID: n.ID, Type: n.Type, Message: n.Message, DomainID: n.DomainID, CreatedAt: n.CreatedAt.Format(time.RFC3339)})
		}
	}
	return err
}

func sameHealthTime(a, b *time.Time) bool {
	return a == nil && b == nil || a != nil && b != nil && a.Equal(*b)
}
