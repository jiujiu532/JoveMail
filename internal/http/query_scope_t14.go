package httpapi

import (
	"fmt"
	"strconv"
	"strings"

	"jovemail/internal/models"
)

// T14 个人业务工作台控制台数据集查询协议声明（app_donations / app_batch_tasks / batch_review_results）。
// 通过独立文件在 init() 注册到 consoleDatasetRegistry，避免与既有查询作用域文件冲突。

var appDonationsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "app_donations",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status": {
			"all",
			models.DonateLedgerActive,
			models.DonateLedgerExitedUser,
			models.DonateLedgerExitedMX,
			models.DonateLedgerExitedAdmin,
		},
		"event": {"all", "cooling", "qualified", "granted", "paused", "exited"},
	},
	AllowedSortKeys:  []string{"created_at", "eligible_from", "reward_cents", "status", "id"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		"active",
		"cooling",
		"qualified",
		"granted",
		"paused",
		"exited",
		"total_reward_cents",
		"total_reward_api_calls",
		"total_reward_draws",
	},
	CandidateExportColumns: nil,
}

var appBatchTasksDatasetSpec = ConsoleDatasetSpec{
	Name:                   "app_batch_tasks",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status": {"all", "draft", "partial", "running", "checking", "completed", "stopped"},
		"mode":   {"all", "precise", "quick"},
	},
	AllowedSortKeys:  []string{"created_at", "updated_at", "status", "id"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		"draft",
		"partial",
		"running",
		"checking",
		"completed",
		"stopped",
	},
	CandidateExportColumns: nil,
}

var batchReviewResultsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "batch_review_results",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      false,
	TimeField:              "",
	AllowedFilters: map[string][]string{
		"status":    {"all", "pending", "waiting", "review", "confirmed", "missed", "incomplete", "stopped"},
		"corrected": {"all", "true", "false"},
	},
	AllowedSortKeys:  []string{"id", "email", "status"},
	DefaultSort:      "id",
	DefaultDirection: "asc",
	SummaryKeys: []string{
		"total",
		"pending",
		"waiting",
		"review",
		"confirmed",
		"missed",
		"incomplete",
		"stopped",
		"corrected",
	},
	// D02 导出安全列白名单：严禁邮件主题、发件人、正文、原始 EML、附件或任务密钥。
	CandidateExportColumns: []string{
		"id",
		"email",
		"status",
		"original_status",
		"problem",
		"round_id",
		"corrected",
		"message_available",
	},
}

// personalTimeRangeDatasetSpec 供既有本人列表（账单时间线、CDK 兑换记录等）复用严格 RFC3339 半开时间区间解析。
var personalTimeRangeDatasetSpec = ConsoleDatasetSpec{
	Name:              "personal_time_range",
	SupportsTimeRange: true,
	TimeField:         "created_at",
}

func init() {
	consoleDatasetRegistry[appDonationsDatasetSpec.Name] = appDonationsDatasetSpec
	consoleDatasetRegistry[appBatchTasksDatasetSpec.Name] = appBatchTasksDatasetSpec
	consoleDatasetRegistry[batchReviewResultsDatasetSpec.Name] = batchReviewResultsDatasetSpec
}

// parseStrictPerPage 严格解析既有本人列表的 per_page：
// 省略或空白时保留原默认页容量 defaultVal；显式传值必须在 [1, maxVal] 内，越界或非法一律返回 400（不静默截断）。
func parseStrictPerPage(raw string, defaultVal, maxVal int) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultVal, nil
	}
	parsed, err := strconv.Atoi(trimmed)
	if err != nil || parsed <= 0 || parsed > maxVal {
		return 0, fmt.Errorf("per_page must be an integer between 1 and %d", maxVal)
	}
	return parsed, nil
}
