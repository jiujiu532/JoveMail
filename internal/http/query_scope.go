package httpapi

import (
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

const (
	consoleDefaultPerPage     = 50
	consoleMaxPerPage         = 500
	consoleMaxSearchLen       = 200
	consoleCanonicalUTCLayout = "2006-01-02T15:04:05.000000000Z"

	// ConsoleScopeModeSelected 表示仅对显式选中的记录 ID 集合生效。
	ConsoleScopeModeSelected = "selected"
	// ConsoleScopeModeMatching 表示对当前筛选条件命中的全部记录生效。
	ConsoleScopeModeMatching = "matching"
)

// ConsoleDatasetSpec 声明控制台列表与后续导出共用的查询协议元数据。
type ConsoleDatasetSpec struct {
	Name                   string
	DefaultPerPage         int
	MaxPerPage             int
	StandardPerPageOptions []int
	SupportsTimeRange      bool
	TimeField              string
	AllowedFilters         map[string][]string
	AllowedSortKeys        []string
	DefaultSort            string
	DefaultDirection       string
	SummaryKeys            []string
	CandidateExportColumns []string
}

var adminOrdersDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_orders",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"status": {
			"all",
			models.OrderStatusPending,
			models.OrderStatusManualReview,
			models.OrderStatusPaid,
			models.OrderStatusExpired,
			models.OrderStatusCancelled,
		},
		"kind": {"all", "plan", "topup"},
		"provider": {
			"all",
			models.PaymentProviderManual,
			models.PaymentProviderEpay,
			models.PaymentProviderEpusdt,
			models.PaymentProviderWallet,
		},
	},
	AllowedSortKeys:  []string{"created_at", "amount_cents", "status", "order_no"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys: []string{
		"total",
		models.OrderStatusManualReview,
		models.OrderStatusPaid,
		models.OrderStatusPending,
		models.OrderStatusExpired,
		models.OrderStatusCancelled,
	},
	CandidateExportColumns: []string{
		"order_no",
		"user_email",
		"plan_name",
		"amount_cents",
		"status",
		"provider",
		"created_at",
	},
}

var adminQuotaAlertsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_quota_alerts",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      false,
	TimeField:              "",
	AllowedFilters: map[string][]string{
		"severity": {"all", "critical", "warning"},
		"kind":     {"all", "user", "api_key"},
	},
	AllowedSortKeys:        []string{"severity", "usage", "last-used", "target"},
	DefaultSort:            "severity",
	DefaultDirection:       "desc",
	SummaryKeys:            []string{"total", "critical", "warning", "user", "api_key"},
	CandidateExportColumns: nil,
}

var adminTransactionsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_transactions",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"flow": {"all", "in", "out"},
		"reason": {
			"all",
			"topup",
			"plan_purchase",
			models.CreditReasonCdkRedeem,
			models.CreditReasonDonateReward,
			"domain_purchase",
			"rental",
			"exchange",
			"auto_exchange",
			"delivery",
			"refund",
			"compensation",
			models.CreditReasonManualAdjust,
		},
	},
	AllowedSortKeys:  []string{"created_at", "delta_cents", "reason", "id"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys:      []string{"total", "inflow_cents", "outflow_cents", "net_cents", "inflow_count", "outflow_count"},
	CandidateExportColumns: []string{
		"id",
		"created_at",
		"user_id",
		"user_email",
		"reason",
		"delta_cents",
		"delta_calls",
		"ref_id",
		"order_id",
		"order_no",
		"operation_id",
		"operation_status",
		"actor_email",
		"note",
	},
}

var adminCDKsDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_cdks",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"type":   {"all", models.CDKTypeBalance, models.CDKTypePlan, models.CDKTypeAddon},
		"status": {"all", models.CDKStatusActive, models.CDKStatusVoid, "exhausted", "expired"},
	},
	AllowedSortKeys:        []string{"created_at", "redeem_count", "max_uses", "expires_at", "id"},
	DefaultSort:            "created_at",
	DefaultDirection:       "desc",
	SummaryKeys:            []string{"total", models.CDKStatusActive, models.CDKStatusVoid, "exhausted", "expired"},
	CandidateExportColumns: nil,
}

var adminRemoteInventoryDatasetSpec = ConsoleDatasetSpec{
	Name:                   "admin_remote_inventory",
	DefaultPerPage:         consoleDefaultPerPage,
	MaxPerPage:             consoleMaxPerPage,
	StandardPerPageOptions: []int{50, 200, 500},
	SupportsTimeRange:      true,
	TimeField:              "created_at",
	AllowedFilters: map[string][]string{
		"family": {"all", models.RemoteFamilyGmail, models.RemoteFamilyOutlook},
		"inventory_status": {
			"all",
			models.RemotePoolInventoryAvailable,
			models.RemotePoolInventoryAssigned,
			models.RemotePoolInventoryReading,
			models.RemotePoolInventoryHandover,
			models.RemotePoolInventoryRevoking,
			"quarantined",
			models.RemotePoolInventoryQuarantine,
			"disabled",
			models.RemotePoolInventoryRetired,
			models.RemotePoolInventoryExpired,
		},
	},
	AllowedSortKeys:  []string{"created_at", "email", "inventory_status", "access_generation", "id"},
	DefaultSort:      "created_at",
	DefaultDirection: "desc",
	SummaryKeys:      []string{"total", "available", "assigned", "quarantined", "disabled"},
	CandidateExportColumns: []string{
		"id",
		"pool_id",
		"pool_name",
		"family",
		"provider_kind",
		"masked_address",
		"inventory_status",
		"access_generation",
		"created_at",
	},
}

var consoleDatasetRegistry = map[string]ConsoleDatasetSpec{
	adminOrdersDatasetSpec.Name:          adminOrdersDatasetSpec,
	adminQuotaAlertsDatasetSpec.Name:     adminQuotaAlertsDatasetSpec,
	adminTransactionsDatasetSpec.Name:    adminTransactionsDatasetSpec,
	adminCDKsDatasetSpec.Name:            adminCDKsDatasetSpec,
	adminRemoteInventoryDatasetSpec.Name: adminRemoteInventoryDatasetSpec,
}

// consoleDatasetSpec 按数据集标识返回已注册的查询协议定义。
func consoleDatasetSpec(name string) (ConsoleDatasetSpec, bool) {
	spec, ok := consoleDatasetRegistry[name]
	return spec, ok
}

// parseConsolePage 严格解析页码：省略/空白默认 1，非正整数或非数字一律报 400 错误。
func parseConsolePage(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 1, nil
	}
	parsed, err := strconv.Atoi(trimmed)
	if err != nil || parsed <= 0 {
		return 0, errors.New("page must be a positive integer")
	}
	return parsed, nil
}

// parseConsolePerPage 严格解析每页条数：省略/空白取 spec.DefaultPerPage；
// 显式传值必须在 [1, spec.MaxPerPage] 区间内，禁止静默截断。
func parseConsolePerPage(raw string, spec ConsoleDatasetSpec) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return spec.DefaultPerPage, nil
	}
	parsed, err := strconv.Atoi(trimmed)
	if err != nil || parsed <= 0 || parsed > spec.MaxPerPage {
		return 0, fmt.Errorf("per_page must be an integer between 1 and %d", spec.MaxPerPage)
	}
	return parsed, nil
}

// parseConsoleTimeRange 解析半开绝对时间区间 [created_from, created_before)。
// 不支持时间筛选的数据集收到任一非空时间参数时立即拒绝；
// 合法输入须为带显式时区偏移或 Z 的严格 RFC 3339 时刻，且统一归一化到 UTC。
func parseConsoleTimeRange(fromRaw, beforeRaw string, spec ConsoleDatasetSpec) (*time.Time, *time.Time, error) {
	fromText := strings.TrimSpace(fromRaw)
	beforeText := strings.TrimSpace(beforeRaw)
	if !spec.SupportsTimeRange {
		if fromText != "" || beforeText != "" {
			if spec.Name == adminQuotaAlertsDatasetSpec.Name {
				return nil, nil, errors.New("quota alerts do not support creation time filtering")
			}
			return nil, nil, fmt.Errorf("%s does not support creation time filtering", spec.Name)
		}
		return nil, nil, nil
	}

	var fromTime *time.Time
	if fromText != "" {
		parsed, err := time.Parse(time.RFC3339Nano, fromText)
		if err != nil {
			return nil, nil, errors.New("created_from must be a valid RFC 3339 timestamp with timezone")
		}
		utc := parsed.UTC()
		if utc.Year() < 1 || utc.Year() > 9999 {
			return nil, nil, errors.New("created_from must be within years 0001 to 9999 UTC")
		}
		fromTime = &utc
	}

	var beforeTime *time.Time
	if beforeText != "" {
		parsed, err := time.Parse(time.RFC3339Nano, beforeText)
		if err != nil {
			return nil, nil, errors.New("created_before must be a valid RFC 3339 timestamp with timezone")
		}
		utc := parsed.UTC()
		if utc.Year() < 1 || utc.Year() > 9999 {
			return nil, nil, errors.New("created_before must be within years 0001 to 9999 UTC")
		}
		beforeTime = &utc
	}

	if fromTime != nil && beforeTime != nil && !fromTime.Before(*beforeTime) {
		return nil, nil, errors.New("created_from must be earlier than created_before")
	}
	return fromTime, beforeTime, nil
}

// parseConsoleEnumFilter 解析白名单枚举筛选：空值或 "all" 视为未筛选，其余必须命中白名单。
func parseConsoleEnumFilter(field, raw string, spec ConsoleDatasetSpec) (string, error) {
	allowed, exists := spec.AllowedFilters[field]
	if !exists {
		return "", fmt.Errorf("unsupported filter %q", field)
	}
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" {
		return "", nil
	}
	if !slices.Contains(allowed, trimmed) {
		return "", fmt.Errorf("invalid %s filter", field)
	}
	if trimmed == "all" {
		return "", nil
	}
	return trimmed, nil
}

// parseConsoleSort 解析排序键与排序方向。
// 对于 admin_quota_alerts，当 sort=target 且未显式指定 direction 时默认按升序排列。
func parseConsoleSort(sortRaw, dirRaw string, spec ConsoleDatasetSpec) (string, string, error) {
	sortKey := strings.ToLower(strings.TrimSpace(sortRaw))
	if sortKey == "" {
		sortKey = spec.DefaultSort
	} else if !slices.Contains(spec.AllowedSortKeys, sortKey) {
		return "", "", fmt.Errorf("invalid sort key %q", sortKey)
	}

	direction := strings.ToLower(strings.TrimSpace(dirRaw))
	if direction == "" {
		if spec.Name == adminQuotaAlertsDatasetSpec.Name && sortKey == "target" {
			direction = "asc"
		} else {
			direction = spec.DefaultDirection
		}
	} else if direction != "asc" && direction != "desc" {
		return "", "", errors.New("direction must be asc or desc")
	}

	return sortKey, direction, nil
}

// parseConsoleSearch 规范化综合搜索关键字，拒绝非法 UTF-8、NUL 字节及超长输入（>200 字符）。
func parseConsoleSearch(raw string) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) {
		return "", errors.New("q contains invalid characters")
	}
	q := strings.TrimSpace(raw)
	if utf8.RuneCountInString(q) > consoleMaxSearchLen {
		return "", fmt.Errorf("q must be at most %d characters", consoleMaxSearchLen)
	}
	return q, nil
}

// parseConsolePositiveInt64 仅在输入为无前导零的纯 ASCII 正整数且 <= math.MaxInt64 时返回正 int64。
// 拒绝前导零（如 "0001"）防止单号后缀误命中 user_id=1，且限定 int64 上界防止驱动/PG int8 参数转换报 500。
func parseConsolePositiveInt64(raw string) (int64, bool) {
	if raw == "" || raw[0] == '0' {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	parsed, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || parsed <= 0 {
		return 0, false
	}
	return parsed, true
}

func isPostgresDialector(tx *gorm.DB) bool {
	return appdb.IsPostgres(tx)
}

func sqliteCanonicalUTCTimestampExpr(column string) string {
	return appdb.SQLiteCanonicalUTCTimestampExpr(column)
}

// consoleTimestampOrderExpr 返回跨方言精确时间排序表达式：
// PostgreSQL 原生 timestamptz 直接按列排序以利用索引；SQLite 按定长 UTC 纳秒规范串排序。
func consoleTimestampOrderExpr(tx *gorm.DB, column string) string {
	if isPostgresDialector(tx) {
		return column
	}
	return sqliteCanonicalUTCTimestampExpr(column)
}

// applyConsoleTimeRange 在指定时间列上施加半开区间 [from, before) 精确过滤。
func applyConsoleTimeRange(tx *gorm.DB, column string, from, before *time.Time) *gorm.DB {
	if from == nil && before == nil {
		return tx
	}
	if isPostgresDialector(tx) {
		if from != nil {
			tx = tx.Where(column+" >= ?", from.UTC())
		}
		if before != nil {
			tx = tx.Where(column+" < ?", before.UTC())
		}
		return tx
	}
	expr := sqliteCanonicalUTCTimestampExpr(column)
	if from != nil {
		tx = tx.Where(expr+" >= ?", from.UTC().Format(consoleCanonicalUTCLayout))
	}
	if before != nil {
		tx = tx.Where(expr+" < ?", before.UTC().Format(consoleCanonicalUTCLayout))
	}
	return tx
}

// withReadView 在同一只读快照事务中执行汇总、总数与明细查询，保证跨语句口径一致。
// PostgreSQL 显式使用 REPEATABLE READ READ ONLY；SQLite 使用只读延迟事务（BEGIN）固定读快照，
// 避免 glebarez/sqlite 对写锁或隔离级别选项的不兼容问题。
func withReadView(database *gorm.DB, fn func(tx *gorm.DB) error) error {
	if database == nil {
		return errors.New("database is nil")
	}
	opts := &sql.TxOptions{ReadOnly: true}
	if isPostgresDialector(database) {
		opts.Isolation = sql.LevelRepeatableRead
	}
	return database.Transaction(fn, opts)
}

// ConsoleScopeSelection 描述批量动作与导出共用的范围选择协议。
// selected 与 matching 严格互斥，任何空选、零匹配或混用一律拒绝且绝不回退为全量。
type ConsoleScopeSelection struct {
	ScopeMode    string         `json:"scope_mode"`
	SelectedIDs  []string       `json:"selected_ids,omitempty"`
	Filters      map[string]any `json:"filters,omitempty"`
	PreviewToken string         `json:"preview_token,omitempty"`
}

// validatedConsoleScope 表示已通过互斥与非空校验的范围选择结果。
type validatedConsoleScope struct {
	Mode        string
	SelectedIDs []string
	Filters     map[string]any
}

// validateConsoleScopeSelection 严格校验范围选择：
//   - scope_mode 仅接受 "selected" 或 "matching"；
//   - selected 模式要求非空去重 selected_ids 且禁止同时携带 filters；
//   - matching 模式禁止携带 selected_ids 且要求命中条数 matchingCount > 0。
func validateConsoleScopeSelection(sel ConsoleScopeSelection, matchingCount int64) (validatedConsoleScope, error) {
	mode := strings.ToLower(strings.TrimSpace(sel.ScopeMode))
	switch mode {
	case ConsoleScopeModeSelected:
		if len(sel.Filters) > 0 {
			return validatedConsoleScope{}, errors.New("selected scope must not include filters")
		}
		dedup := make([]string, 0, len(sel.SelectedIDs))
		seen := make(map[string]struct{}, len(sel.SelectedIDs))
		for _, rawID := range sel.SelectedIDs {
			id := strings.TrimSpace(rawID)
			if id == "" {
				return validatedConsoleScope{}, errors.New("selected_ids must not contain empty values")
			}
			if _, exists := seen[id]; exists {
				continue
			}
			seen[id] = struct{}{}
			dedup = append(dedup, id)
		}
		if len(dedup) == 0 {
			return validatedConsoleScope{}, errors.New("selected_ids must contain at least one id")
		}
		return validatedConsoleScope{
			Mode:        ConsoleScopeModeSelected,
			SelectedIDs: dedup,
		}, nil

	case ConsoleScopeModeMatching:
		if len(sel.SelectedIDs) > 0 {
			return validatedConsoleScope{}, errors.New("matching scope must not include selected_ids")
		}
		if sel.Filters == nil {
			return validatedConsoleScope{}, errors.New("matching scope requires explicit filters")
		}
		if matchingCount <= 0 {
			return validatedConsoleScope{}, errors.New("matching scope has zero matched records")
		}
		return validatedConsoleScope{
			Mode:    ConsoleScopeModeMatching,
			Filters: sel.Filters,
		}, nil

	default:
		return validatedConsoleScope{}, errors.New("scope_mode must be selected or matching")
	}
}
