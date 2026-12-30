package httpapi

import "jovemail/internal/models"

// T12 控制台数据集查询协议声明（A05/A06/A07/A09-D04/A10）。
// 通过独立文件在 init() 注册到 consoleDatasetRegistry，避免与并行任务争抢 query_scope.go。

var adminSiteDomainsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_site_domains",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "donated_at",
	AllowedFilters: map[string][]string{
		"status":   {"all", models.PoolMembershipIn, models.PoolMembershipSuspended, "paused"},
		"origin":   {"all", models.PoolOriginSite, models.PoolOriginUser},
		"mx":       {"all", "verified", "missing", "misconfigured", "propagating"},
		"health":   {"all", "healthy", "unhealthy", "error", "paused"},
		"wildcard": {"all", "1", "0", "true", "false"},
	},
	AllowedSortKeys:  []string{"joined", "created_at", "last_check", "mailbox_count", "domain", "id"},
	DefaultSort:      "joined",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		"in_pool",
		"suspended",
		"paused",
		"site_origin",
		"user_origin",
		"mx_verified",
		"unhealthy",
	},
	CandidateExportColumns: nil,
}

var adminDomainHealthDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_domain_health",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      false,
	TimeField:              "",
	AllowedFilters: map[string][]string{
		"mode":     {"all", models.DomainModePublic, models.DomainModePrivate},
		"status":   {"all", "active", "inactive"},
		"mx":       {"all", "verified", "failed", "wildcard_failed", "unchecked", "stale"},
		"severity": {"all", "critical", "warning", "ok"},
	},
	AllowedSortKeys:  []string{"severity", "domain", "last_check", "mailbox_count", "expires_at", "id"},
	DefaultSort:      "severity",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		"critical",
		"warning",
		"ok",
		"active",
		"inactive",
		"mx_verified",
	},
	CandidateExportColumns: nil,
}

var adminDomainCheckRunsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_domain_check_runs",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "started_at",
	AllowedFilters: map[string][]string{
		"status":  {"all", "running", "success", "completed", "failed", "canceled", "interrupted"},
		"trigger": {"all", "manual", "schedule", "scheduled"},
	},
	AllowedSortKeys:  []string{"started_at", "finished_at", "failed", "total", "id"},
	DefaultSort:      "started_at",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		"running",
		"success",
		"failed",
		"canceled",
		"manual",
		"schedule",
	},
	CandidateExportColumns: nil,
}

var adminDonateLedgersDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_donate_ledgers",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status": {
			"all",
			models.DonateLedgerActive,
			models.DonateLedgerExitedMX,
			models.DonateLedgerExitedAdmin,
			models.DonateLedgerExitedUser,
		},
		"violation": {"all", "none", "active", "released", "expired", "blocked"},
		"event":     {"all", "cooling", "qualified", "granted", "paused", "exited"},
	},
	AllowedSortKeys:  []string{"created_at", "id", "domain", "user_id", "reward_cents", "exited_at"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		"distinct_users",
		"eligible_unblock_users",
		"in_pool",
		"exited",
		"cooling",
		"granted",
		"active_violations",
	},
	CandidateExportColumns: []string{
		"id",
		"domain",
		"user_id",
		"user_email",
		"status",
		"event",
		"reward_cents",
		"reward_api_calls",
		"reward_draws",
		"created_at",
	},
}

var dnsChangeSetsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "dns_change_sets",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status": {"all", "draft", "previewed", "applying", "applied", "failed", "superseded"},
	},
	AllowedSortKeys:  []string{"created_at", "applied_at", "id", "status", "zone_name"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		"previewed",
		"applying",
		"applied",
		"failed",
		"superseded",
	},
	CandidateExportColumns: nil,
}

func init() {
	consoleDatasetRegistry[adminSiteDomainsDatasetSpec.Name] = adminSiteDomainsDatasetSpec
	consoleDatasetRegistry[adminDomainHealthDatasetSpec.Name] = adminDomainHealthDatasetSpec
	consoleDatasetRegistry[adminDomainCheckRunsDatasetSpec.Name] = adminDomainCheckRunsDatasetSpec
	consoleDatasetRegistry[adminDonateLedgersDatasetSpec.Name] = adminDonateLedgersDatasetSpec
	consoleDatasetRegistry[dnsChangeSetsDatasetSpec.Name] = dnsChangeSetsDatasetSpec
}
