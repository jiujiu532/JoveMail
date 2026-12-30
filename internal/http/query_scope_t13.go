package httpapi

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

var adminUsersDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_users",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"role":    {"all", models.UserRoleAdmin, models.UserRoleUser},
		"status":  {"all", "enabled", "disabled"},
		"plan_id": {"all", "free", "none"},
	},
	AllowedSortKeys:  []string{"created_at", "email", "used_today", "total_used", "last_used_at", "id"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys:      []string{"total", "enabled", "disabled", "admin", "user"},
	CandidateExportColumns: []string{
		"id",
		"email",
		"nickname",
		"role",
		"enabled",
		"effective_plan_name",
		"created_at",
	},
}

var adminFeedbackTicketsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_feedback_tickets",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status":  {"all", models.FeedbackStatusOpen, models.FeedbackStatusClosed},
		"waiting": {"all", "admin", "user"},
	},
	AllowedSortKeys:        []string{"last_message_at", "created_at", "status", "id"},
	DefaultSort:            "last_message_at",
	DefaultDirection:       "desc",
	SummaryKeys:            []string{"total", "open", "closed", "waiting_admin", "waiting_user"},
	CandidateExportColumns: nil,
}

var adminAnnouncementsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_announcements",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters:         nil,
	AllowedSortKeys:        []string{"created_at", "reader_count", "title", "id"},
	DefaultSort:            "created_at",
	DefaultDirection:       "desc",
	SummaryKeys:            []string{"total", "read_records"},
	CandidateExportColumns: nil,
}

var adminShareLinksDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_share_links",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status":        {"all", "active", "revoked", "expired"},
		"resource_type": {"all", models.ShareResourceTypeMailbox, models.ShareResourceTypeRemoteConnection},
	},
	AllowedSortKeys:        []string{"created_at", "expires_at", "access_count", "last_accessed_at", "id"},
	DefaultSort:            "created_at",
	DefaultDirection:       "desc",
	SummaryKeys:            []string{"total", "active", "revoked", "expired"},
	CandidateExportColumns: nil,
}

var adminWebhooksDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_webhooks",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status": {"all", "enabled", "disabled", "failing"},
		"scope":  {"any", models.WebhookScopeAll, models.WebhookScopeDomain, models.WebhookScopeMailbox},
	},
	AllowedSortKeys:        []string{"created_at", "failure_count", "last_success_at", "last_failure_at", "id"},
	DefaultSort:            "created_at",
	DefaultDirection:       "desc",
	SummaryKeys:            []string{"total", "enabled", "disabled", "failing"},
	CandidateExportColumns: nil,
}

var adminAuditLogsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_audit_logs",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"category":    {"all", auditCategorySecurity, auditCategoryActivity, auditCategorySystem},
		"severity":    {"all", auditSeverityCritical, auditSeverityWarning, auditSeverityInfo},
		"action":      {"all"},
		"target_type": {"all"},
	},
	AllowedSortKeys:  []string{"created_at", "severity", "category", "action", "id"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys:      []string{"total", "security", "activity", "system", "critical", "warning", "info"},
	// 严禁将 metadata 载荷列加入候选导出列。
	CandidateExportColumns: []string{
		"id",
		"actor",
		"action",
		"category",
		"severity",
		"target_type",
		"target",
		"created_at",
	},
}

func init() {
	consoleDatasetRegistry[adminUsersDatasetSpec.Name] = adminUsersDatasetSpec
	consoleDatasetRegistry[adminFeedbackTicketsDatasetSpec.Name] = adminFeedbackTicketsDatasetSpec
	consoleDatasetRegistry[adminAnnouncementsDatasetSpec.Name] = adminAnnouncementsDatasetSpec
	consoleDatasetRegistry[adminShareLinksDatasetSpec.Name] = adminShareLinksDatasetSpec
	consoleDatasetRegistry[adminWebhooksDatasetSpec.Name] = adminWebhooksDatasetSpec
	consoleDatasetRegistry[adminAuditLogsDatasetSpec.Name] = adminAuditLogsDatasetSpec
}

// parseConsolePerPageCompat 解析 per_page（兼容旧 page_size），两者均严格遵守 [1, spec.MaxPerPage] 不静默截断。
func parseConsolePerPageCompat(c *gin.Context, spec ConsoleDatasetSpec) (int, error) {
	perPageRaw := strings.TrimSpace(c.Query("per_page"))
	pageSizeRaw := strings.TrimSpace(c.Query("page_size"))
	if perPageRaw != "" && pageSizeRaw != "" {
		pp, err := parseConsolePerPage(perPageRaw, spec)
		if err != nil {
			return 0, err
		}
		ps, err := parseConsolePerPage(pageSizeRaw, spec)
		if err != nil {
			return 0, err
		}
		if pp != ps {
			return 0, errors.New("per_page and page_size must match when both are provided")
		}
		return pp, nil
	}
	if perPageRaw != "" {
		return parseConsolePerPage(perPageRaw, spec)
	}
	return parseConsolePerPage(pageSizeRaw, spec)
}

// parseConsoleSearchCompat 解析综合搜索词 q（兼容旧 search 参数），同样执行 UTF-8、NUL 与 200 字上限检查。
func parseConsoleSearchCompat(c *gin.Context) (string, error) {
	qRaw := c.Query("q")
	searchRaw := c.Query("search")
	if strings.TrimSpace(qRaw) != "" {
		return parseConsoleSearch(qRaw)
	}
	if searchRaw != "" {
		return parseConsoleSearch(searchRaw)
	}
	return parseConsoleSearch(qRaw)
}

// parseConsoleNamedSearch 规范化指定查询参数文本，拒绝非法 UTF-8、NUL 字节及超长输入（>200 字符），并在错误中保留真实参数名。
func parseConsoleNamedSearch(field, raw string) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("%s contains invalid characters", field)
	}
	trimmed := strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) > consoleMaxSearchLen {
		return "", fmt.Errorf("%s must be at most %d characters", field, consoleMaxSearchLen)
	}
	return trimmed, nil
}

// parseConsoleIdentifierFilter 校验审计动作或目标类型等标识符筛选值：空值或 "all" 视为未筛选，其余仅允许安全可见字符。
func parseConsoleIdentifierFilter(field, raw string, maxRunes int) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("invalid %s filter", field)
	}
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" || trimmed == "all" {
		return "", nil
	}
	if utf8.RuneCountInString(trimmed) > maxRunes {
		return "", fmt.Errorf("%s filter exceeds maximum length", field)
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", fmt.Errorf("invalid %s filter", field)
		}
	}
	return trimmed, nil
}
