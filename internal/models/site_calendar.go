package models

import "time"

const (
	SiteCalendarSourceInstall        = "install"
	SiteCalendarSourceUpgradeAuto    = "upgrade_auto"
	SiteCalendarSourceUpgradeConfirm = "upgrade_confirm"
	SiteCalendarSourceCLI            = "cli"

	CalendarJobStatusRunning   = "running"
	CalendarJobStatusSucceeded = "succeeded"
	CalendarJobStatusFailed    = "failed"
)

// SiteCalendar 持久化全站唯一的业务时区规则（单行 id=1，确认后不可在线修改）。
type SiteCalendar struct {
	ID           uint      `gorm:"primaryKey;autoIncrement:false" json:"id"`
	TimezoneName string    `gorm:"size:128;not null" json:"timezone_name"`
	ConfirmedAt  time.Time `gorm:"not null" json:"confirmed_at"`
	ConfirmedBy  *uint     `json:"confirmed_by,omitempty"`
	Source       string    `gorm:"size:32;not null" json:"source"`
	RulesBuild   string    `gorm:"size:64;not null;default:''" json:"rules_build"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// TableName 固定为单数表名 site_calendar，与 000027 迁移保持一致。
func (SiteCalendar) TableName() string {
	return "site_calendar"
}

// ValidSiteCalendarSource 校验站点日历确认来源枚举。
func ValidSiteCalendarSource(source string) bool {
	switch source {
	case SiteCalendarSourceInstall,
		SiteCalendarSourceUpgradeAuto,
		SiteCalendarSourceUpgradeConfirm,
		SiteCalendarSourceCLI:
		return true
	default:
		return false
	}
}

// CalendarJobRun 记录按站点日历周期调度的幂等领取与执行事实，
// 通过 UNIQUE(job_kind, scope, period_key) 防止 DST 重复小时或多实例重复执行。
type CalendarJobRun struct {
	ID         uint       `gorm:"primaryKey" json:"id"`
	JobKind    string     `gorm:"size:64;not null;uniqueIndex:idx_calendar_job_runs_unique,priority:1" json:"job_kind"`
	Scope      string     `gorm:"size:64;not null;default:'site';uniqueIndex:idx_calendar_job_runs_unique,priority:2" json:"scope"`
	PeriodKey  string     `gorm:"size:32;not null;uniqueIndex:idx_calendar_job_runs_unique,priority:3" json:"period_key"`
	StartedAt  time.Time  `gorm:"not null" json:"started_at"`
	FinishedAt *time.Time `json:"finished_at,omitempty"`
	Status     string     `gorm:"size:32;not null;default:'running'" json:"status"`
	CreatedAt  time.Time  `json:"created_at"`
	UpdatedAt  time.Time  `json:"updated_at"`
}

// TableName 固定表名 calendar_job_runs，与 000027 迁移保持一致。
func (CalendarJobRun) TableName() string {
	return "calendar_job_runs"
}
