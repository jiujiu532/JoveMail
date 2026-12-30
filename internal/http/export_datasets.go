package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/domainpool"
	"jovemail/internal/exportkit"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

const exportStreamBatchSize = 500

var (
	errExportEmptyResult  = errors.New("export matched zero rows")
	errExportScopeChanged = errors.New("selected export rows changed or are no longer on the requested page")
	errExportTooManyRows  = errors.New("export row count exceeds maximum allowed limit")
	errExportNotFound     = errors.New("export source resource not found")
	errExportPermRevoked  = errors.New("export permission revoked")
)

// exportScopeFilter 承载一次导出请求的标准化范围与分页定位参数。
type exportScopeFilter struct {
	ScopeMode   string
	SelectedIDs []uint
	Page        int
	PerPage     int
}

// exportDatasetMeta 定义 7 类规范可导出数据集的视角、权限、列白名单与流式投影入口。
type exportDatasetMeta struct {
	Resource       string
	Scope          string
	RequiredModule string
	TitleZH        string
	DetailPath     string
	Spec           ConsoleDatasetSpec
	Columns        map[string]exportkit.ColumnDef
}

var exportDatasetOrder = []string{
	models.ExportResourceAdminOrders,
	models.ExportResourceAdminTransactions,
	models.ExportResourceAdminDonateLedgers,
	models.ExportResourceAdminRemoteInventory,
	models.ExportResourceAdminUsers,
	models.ExportResourceAdminAuditLogs,
	models.ExportResourceAppBatchResults,
}

var exportDatasetRegistry = map[string]exportDatasetMeta{
	models.ExportResourceAdminOrders: {
		Resource:       models.ExportResourceAdminOrders,
		Scope:          models.ExportScopeAdmin,
		RequiredModule: models.AdminOrders,
		TitleZH:        "订单",
		DetailPath:     "/admin/orders",
		Spec:           adminOrdersDatasetSpec,
		Columns: map[string]exportkit.ColumnDef{
			"order_no":     {Key: "order_no", Header: "Order No"},
			"user_email":   {Key: "user_email", Header: "User Email"},
			"plan_name":    {Key: "plan_name", Header: "Plan Name"},
			"amount_cents": {Key: "amount_cents", Header: "Amount"},
			"status":       {Key: "status", Header: "Status"},
			"provider":     {Key: "provider", Header: "Provider"},
			"created_at":   {Key: "created_at", Header: "Created At"},
		},
	},
	models.ExportResourceAdminTransactions: {
		Resource:       models.ExportResourceAdminTransactions,
		Scope:          models.ExportScopeAdmin,
		RequiredModule: models.AdminTransactions,
		TitleZH:        "资金流水",
		DetailPath:     "/admin/transactions",
		Spec:           adminTransactionsDatasetSpec,
		Columns: map[string]exportkit.ColumnDef{
			"id":               {Key: "id", Header: "ID"},
			"created_at":       {Key: "created_at", Header: "Created At"},
			"user_id":          {Key: "user_id", Header: "User ID"},
			"user_email":       {Key: "user_email", Header: "User Email"},
			"reason":           {Key: "reason", Header: "Reason"},
			"delta_cents":      {Key: "delta_cents", Header: "Amount Delta"},
			"delta_calls":      {Key: "delta_calls", Header: "Calls Delta"},
			"ref_id":           {Key: "ref_id", Header: "Reference ID"},
			"order_id":         {Key: "order_id", Header: "Order ID"},
			"order_no":         {Key: "order_no", Header: "Order No"},
			"operation_id":     {Key: "operation_id", Header: "Operation ID"},
			"operation_status": {Key: "operation_status", Header: "Operation Status"},
			"actor_email":      {Key: "actor_email", Header: "Actor Email"},
			"note":             {Key: "note", Header: "Note"},
		},
	},
	models.ExportResourceAdminDonateLedgers: {
		Resource:       models.ExportResourceAdminDonateLedgers,
		Scope:          models.ExportScopeAdmin,
		RequiredModule: models.AdminDonations,
		TitleZH:        "捐域奖励账本",
		DetailPath:     "/admin/domain-rewards",
		Spec:           adminDonateLedgersDatasetSpec,
		Columns: map[string]exportkit.ColumnDef{
			"id":               {Key: "id", Header: "ID"},
			"domain":           {Key: "domain", Header: "Domain"},
			"user_id":          {Key: "user_id", Header: "User ID"},
			"user_email":       {Key: "user_email", Header: "User Email"},
			"status":           {Key: "status", Header: "Status"},
			"event":            {Key: "event", Header: "Event"},
			"reward_cents":     {Key: "reward_cents", Header: "Reward Amount"},
			"reward_api_calls": {Key: "reward_api_calls", Header: "Reward API Calls"},
			"reward_draws":     {Key: "reward_draws", Header: "Reward Draws"},
			"created_at":       {Key: "created_at", Header: "Created At"},
		},
	},
	models.ExportResourceAdminRemoteInventory: {
		Resource:       models.ExportResourceAdminRemoteInventory,
		Scope:          models.ExportScopeAdmin,
		RequiredModule: models.AdminInventory,
		TitleZH:        "号池库存",
		DetailPath:     "/admin/remote-pools",
		Spec:           adminRemoteInventoryDatasetSpec,
		Columns: map[string]exportkit.ColumnDef{
			"id":                {Key: "id", Header: "ID"},
			"pool_id":           {Key: "pool_id", Header: "Pool ID"},
			"pool_name":         {Key: "pool_name", Header: "Pool Name"},
			"family":            {Key: "family", Header: "Family"},
			"provider_kind":     {Key: "provider_kind", Header: "Provider Kind"},
			"masked_address":    {Key: "masked_address", Header: "Masked Address"},
			"inventory_status":  {Key: "inventory_status", Header: "Inventory Status"},
			"access_generation": {Key: "access_generation", Header: "Access Generation"},
			"created_at":        {Key: "created_at", Header: "Created At"},
		},
	},
	models.ExportResourceAdminUsers: {
		Resource:       models.ExportResourceAdminUsers,
		Scope:          models.ExportScopeAdmin,
		RequiredModule: models.AdminUsers,
		TitleZH:        "用户列表",
		DetailPath:     "/admin/users",
		Spec:           adminUsersDatasetSpec,
		Columns: map[string]exportkit.ColumnDef{
			"id":                  {Key: "id", Header: "ID"},
			"email":               {Key: "email", Header: "Email"},
			"nickname":            {Key: "nickname", Header: "Nickname"},
			"role":                {Key: "role", Header: "Role"},
			"enabled":             {Key: "enabled", Header: "Enabled"},
			"effective_plan_name": {Key: "effective_plan_name", Header: "Effective Plan"},
			"created_at":          {Key: "created_at", Header: "Created At"},
		},
	},
	models.ExportResourceAdminAuditLogs: {
		Resource:       models.ExportResourceAdminAuditLogs,
		Scope:          models.ExportScopeAdmin,
		RequiredModule: models.AdminAudit,
		TitleZH:        "审计日志",
		DetailPath:     "/admin/audit",
		Spec:           adminAuditLogsDatasetSpec,
		Columns: map[string]exportkit.ColumnDef{
			"id":          {Key: "id", Header: "ID"},
			"actor":       {Key: "actor", Header: "Actor"},
			"action":      {Key: "action", Header: "Action"},
			"category":    {Key: "category", Header: "Category"},
			"severity":    {Key: "severity", Header: "Severity"},
			"target_type": {Key: "target_type", Header: "Target Type"},
			"target":      {Key: "target", Header: "Target"},
			"created_at":  {Key: "created_at", Header: "Created At"},
		},
	},
	models.ExportResourceAppBatchResults: {
		Resource:       models.ExportResourceAppBatchResults,
		Scope:          models.ExportScopeApp,
		RequiredModule: "",
		TitleZH:        "批量核对结果",
		DetailPath:     "/app/batch-review",
		Spec:           batchReviewResultsDatasetSpec,
		Columns: map[string]exportkit.ColumnDef{
			"id":                {Key: "id", Header: "ID"},
			"email":             {Key: "email", Header: "Email"},
			"status":            {Key: "status", Header: "Status"},
			"original_status":   {Key: "original_status", Header: "Original Status"},
			"problem":           {Key: "problem", Header: "Problem"},
			"round_id":          {Key: "round_id", Header: "Round ID"},
			"corrected":         {Key: "corrected", Header: "Corrected"},
			"message_available": {Key: "message_available", Header: "Message Available"},
		},
	},
}

func lookupExportDataset(resource string) (exportDatasetMeta, bool) {
	meta, ok := exportDatasetRegistry[strings.ToLower(strings.TrimSpace(resource))]
	return meta, ok
}

// resolveDatasetColumns 严格校验请求的列列表：必须非空、无重复、全部命中白名单且严格保留请求顺序。
func (m exportDatasetMeta) resolveColumns(rawCols []string) ([]exportkit.ColumnDef, error) {
	if len(rawCols) == 0 {
		return nil, errors.New("columns must contain at least one visible column")
	}
	allowedSet := make(map[string]struct{}, len(m.Spec.CandidateExportColumns))
	for _, col := range m.Spec.CandidateExportColumns {
		allowedSet[col] = struct{}{}
	}
	seen := make(map[string]struct{}, len(rawCols))
	defs := make([]exportkit.ColumnDef, 0, len(rawCols))
	for _, raw := range rawCols {
		col := strings.TrimSpace(raw)
		if col == "" {
			return nil, errors.New("columns must not contain empty values")
		}
		if _, dup := seen[col]; dup {
			return nil, fmt.Errorf("duplicate export column %q", col)
		}
		if _, okSpec := allowedSet[col]; !okSpec {
			return nil, fmt.Errorf("column %q is not allowed for dataset %s", col, m.Resource)
		}
		def, okDef := m.Columns[col]
		if !okDef {
			return nil, fmt.Errorf("column %q is not allowed for dataset %s", col, m.Resource)
		}
		seen[col] = struct{}{}
		defs = append(defs, def)
	}
	return defs, nil
}

// parsedExportQuery 保存已通过严格校验的 7 类数据集查询参数（多态字段仅激活对应数据集）。
type parsedExportQuery struct {
	Orders          adminOrdersQueryFilter
	Transactions    adminTransactionsQueryFilter
	DonateLedgers   parsedDonateLedgerFilter
	DonateSort      string
	DonateDirection string
	RemoteInventory adminRemoteInventoryFilter
	Users           adminUsersFilter
	AuditLogs       adminAuditLogsFilter
	BatchTaskID     uint
	BatchItems      appBatchTaskItemsQueryFilter
}

func parseExportDatasetQuery(meta exportDatasetMeta, filters map[string]any, sortRaw, dirRaw string, cal *localday.Calendar) (parsedExportQuery, error) {
	if filters == nil {
		filters = map[string]any{}
	}
	switch meta.Resource {
	case models.ExportResourceAdminOrders:
		return parseExportAdminOrdersQuery(filters, sortRaw, dirRaw)
	case models.ExportResourceAdminTransactions:
		return parseExportAdminTransactionsQuery(filters, sortRaw, dirRaw)
	case models.ExportResourceAdminDonateLedgers:
		return parseExportAdminDonateLedgersQuery(filters, sortRaw, dirRaw)
	case models.ExportResourceAdminRemoteInventory:
		return parseExportAdminRemoteInventoryQuery(filters, sortRaw, dirRaw)
	case models.ExportResourceAdminUsers:
		return parseExportAdminUsersQuery(filters, sortRaw, dirRaw)
	case models.ExportResourceAdminAuditLogs:
		return parseExportAdminAuditLogsQuery(filters, sortRaw, dirRaw, cal)
	case models.ExportResourceAppBatchResults:
		return parseExportAppBatchResultsQuery(filters, sortRaw, dirRaw)
	default:
		return parsedExportQuery{}, fmt.Errorf("unsupported export resource %q", meta.Resource)
	}
}

func parseExportAdminOrdersQuery(filters map[string]any, sortRaw, dirRaw string) (parsedExportQuery, error) {
	statusRaw, err := extractFilterString(filters, "status")
	if err != nil {
		return parsedExportQuery{}, err
	}
	kindRaw, err := extractFilterString(filters, "kind")
	if err != nil {
		return parsedExportQuery{}, err
	}
	providerRaw, err := extractFilterString(filters, "provider")
	if err != nil {
		return parsedExportQuery{}, err
	}
	qRaw, err := extractFilterString(filters, "q")
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromRaw, err := extractFilterString(filters, "created_from")
	if err != nil {
		return parsedExportQuery{}, err
	}
	beforeRaw, err := extractFilterString(filters, "created_before")
	if err != nil {
		return parsedExportQuery{}, err
	}
	status, err := parseConsoleEnumFilter("status", statusRaw, adminOrdersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	kind, err := parseConsoleEnumFilter("kind", kindRaw, adminOrdersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	provider, err := parseConsoleEnumFilter("provider", providerRaw, adminOrdersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	q, err := parseConsoleSearch(qRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(fromRaw, beforeRaw, adminOrdersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	sortKey, direction, err := parseConsoleSort(sortRaw, dirRaw, adminOrdersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	return parsedExportQuery{
		Orders: adminOrdersQueryFilter{
			Status:        status,
			Kind:          kind,
			Provider:      provider,
			Query:         q,
			CreatedFrom:   fromTime,
			CreatedBefore: beforeTime,
			Sort:          sortKey,
			Direction:     direction,
		},
	}, nil
}

func parseExportAdminTransactionsQuery(filters map[string]any, sortRaw, dirRaw string) (parsedExportQuery, error) {
	flowRaw, err := extractFilterString(filters, "flow")
	if err != nil {
		return parsedExportQuery{}, err
	}
	reasonRaw, err := extractFilterString(filters, "reason")
	if err != nil {
		return parsedExportQuery{}, err
	}
	qRaw, err := extractFilterString(filters, "q")
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromRaw, err := extractFilterString(filters, "created_from")
	if err != nil {
		return parsedExportQuery{}, err
	}
	beforeRaw, err := extractFilterString(filters, "created_before")
	if err != nil {
		return parsedExportQuery{}, err
	}
	flow, err := parseConsoleEnumFilter("flow", flowRaw, adminTransactionsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	reason, err := parseConsoleEnumFilter("reason", reasonRaw, adminTransactionsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	q, err := parseConsoleSearch(qRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(fromRaw, beforeRaw, adminTransactionsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	sortKey, direction, err := parseConsoleSort(sortRaw, dirRaw, adminTransactionsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	return parsedExportQuery{
		Transactions: adminTransactionsQueryFilter{
			Flow:          flow,
			Reason:        reason,
			Query:         q,
			CreatedFrom:   fromTime,
			CreatedBefore: beforeTime,
			Sort:          sortKey,
			Direction:     direction,
		},
	}, nil
}

func parseExportAdminDonateLedgersQuery(filters map[string]any, sortRaw, dirRaw string) (parsedExportQuery, error) {
	statusRaw, err := extractFilterString(filters, "status")
	if err != nil {
		return parsedExportQuery{}, err
	}
	violationRaw, err := extractFilterString(filters, "violation")
	if err != nil {
		return parsedExportQuery{}, err
	}
	eventRaw, err := extractFilterString(filters, "event")
	if err != nil {
		return parsedExportQuery{}, err
	}
	qRaw, err := extractFilterString(filters, "q")
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromRaw, err := extractFilterString(filters, "created_from")
	if err != nil {
		return parsedExportQuery{}, err
	}
	beforeRaw, err := extractFilterString(filters, "created_before")
	if err != nil {
		return parsedExportQuery{}, err
	}
	parsed, err := parseDonateLedgerFilter(donateLedgerFilterInput{
		Status:        statusRaw,
		Violation:     violationRaw,
		Event:         eventRaw,
		Q:             qRaw,
		CreatedFrom:   fromRaw,
		CreatedBefore: beforeRaw,
	})
	if err != nil {
		return parsedExportQuery{}, err
	}
	sortKey, direction, err := parseConsoleSort(sortRaw, dirRaw, adminDonateLedgersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	return parsedExportQuery{
		DonateLedgers:   parsed,
		DonateSort:      sortKey,
		DonateDirection: direction,
	}, nil
}

func parseExportAdminRemoteInventoryQuery(filters map[string]any, sortRaw, dirRaw string) (parsedExportQuery, error) {
	familyRaw, err := extractFilterString(filters, "family")
	if err != nil {
		return parsedExportQuery{}, err
	}
	invStatusRaw, err := extractFilterString(filters, "inventory_status")
	if err != nil {
		return parsedExportQuery{}, err
	}
	poolIDRaw, err := extractFilterString(filters, "pool_id")
	if err != nil {
		return parsedExportQuery{}, err
	}
	userIDRaw, err := extractFilterString(filters, "user_id")
	if err != nil {
		return parsedExportQuery{}, err
	}
	qRaw, err := extractFilterString(filters, "q")
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromRaw, err := extractFilterString(filters, "created_from")
	if err != nil {
		return parsedExportQuery{}, err
	}
	beforeRaw, err := extractFilterString(filters, "created_before")
	if err != nil {
		return parsedExportQuery{}, err
	}
	family, err := parseConsoleEnumFilter("family", familyRaw, adminRemoteInventoryDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	invStatus, err := parseConsoleEnumFilter("inventory_status", invStatusRaw, adminRemoteInventoryDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	var poolIDPtr *uint
	if strings.TrimSpace(poolIDRaw) != "" {
		parsed, parseErr := auth.ParseUintID(strings.TrimSpace(poolIDRaw))
		if parseErr != nil {
			return parsedExportQuery{}, errors.New("invalid pool_id")
		}
		poolIDPtr = &parsed
	}
	var userIDPtr *uint
	if strings.TrimSpace(userIDRaw) != "" {
		parsed, parseErr := auth.ParseUintID(strings.TrimSpace(userIDRaw))
		if parseErr != nil {
			return parsedExportQuery{}, errors.New("invalid user_id")
		}
		userIDPtr = &parsed
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(fromRaw, beforeRaw, adminRemoteInventoryDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	q, err := parseConsoleSearch(qRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	sortKey, direction, err := parseConsoleSort(sortRaw, dirRaw, adminRemoteInventoryDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	return parsedExportQuery{
		RemoteInventory: adminRemoteInventoryFilter{
			Family:          family,
			PoolID:          poolIDPtr,
			InventoryStatus: invStatus,
			UserID:          userIDPtr,
			CreatedFrom:     fromTime,
			CreatedBefore:   beforeTime,
			Q:               q,
			Sort:            sortKey,
			Direction:       direction,
		},
	}, nil
}

func parseExportAdminUsersQuery(filters map[string]any, sortRaw, dirRaw string) (parsedExportQuery, error) {
	qRaw, err := extractFilterString(filters, "q")
	if err != nil {
		return parsedExportQuery{}, err
	}
	if strings.TrimSpace(qRaw) == "" {
		searchRaw, sErr := extractFilterString(filters, "search")
		if sErr != nil {
			return parsedExportQuery{}, sErr
		}
		if searchRaw != "" {
			qRaw = searchRaw
		}
	}
	roleRaw, err := extractFilterString(filters, "role")
	if err != nil {
		return parsedExportQuery{}, err
	}
	statusRaw, err := extractFilterString(filters, "status")
	if err != nil {
		return parsedExportQuery{}, err
	}
	planRaw, err := extractFilterString(filters, "plan_id")
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromRaw, err := extractFilterString(filters, "created_from")
	if err != nil {
		return parsedExportQuery{}, err
	}
	beforeRaw, err := extractFilterString(filters, "created_before")
	if err != nil {
		return parsedExportQuery{}, err
	}
	q, err := parseConsoleSearch(qRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	role, err := parseConsoleEnumFilter("role", roleRaw, adminUsersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	status, err := parseConsoleEnumFilter("status", statusRaw, adminUsersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(fromRaw, beforeRaw, adminUsersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	sortKey, direction, err := parseConsoleSort(sortRaw, dirRaw, adminUsersDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	planNorm := strings.ToLower(strings.TrimSpace(planRaw))
	planFilter := ""
	var planID uint
	switch planNorm {
	case "", "all":
	case "none", "free":
		planFilter = planNorm
	default:
		parsedID, parseErr := auth.ParseUintID(planNorm)
		if parseErr != nil || parsedID == 0 {
			return parsedExportQuery{}, errors.New("plan_id must be 'all', 'free', 'none', or a numeric id")
		}
		planFilter = "id"
		planID = parsedID
	}
	return parsedExportQuery{
		Users: adminUsersFilter{
			Q:             q,
			Role:          role,
			Status:        status,
			PlanFilter:    planFilter,
			PlanID:        planID,
			CreatedFrom:   fromTime,
			CreatedBefore: beforeTime,
			Sort:          sortKey,
			Direction:     direction,
		},
	}, nil
}

func parseExportAdminAuditLogsQuery(filters map[string]any, sortRaw, dirRaw string, cal *localday.Calendar) (parsedExportQuery, error) {
	catRaw, err := extractFilterString(filters, "category")
	if err != nil {
		return parsedExportQuery{}, err
	}
	sevRaw, err := extractFilterString(filters, "severity")
	if err != nil {
		return parsedExportQuery{}, err
	}
	actionRaw, err := extractFilterString(filters, "action")
	if err != nil {
		return parsedExportQuery{}, err
	}
	targetTypeRaw, err := extractFilterString(filters, "target_type")
	if err != nil {
		return parsedExportQuery{}, err
	}
	actorRaw, err := extractFilterString(filters, "actor")
	if err != nil {
		return parsedExportQuery{}, err
	}
	targetRaw, err := extractFilterString(filters, "target")
	if err != nil {
		return parsedExportQuery{}, err
	}
	qRaw, err := extractFilterString(filters, "q")
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromRaw, err := extractFilterString(filters, "created_from")
	if err != nil {
		return parsedExportQuery{}, err
	}
	beforeRaw, err := extractFilterString(filters, "created_before")
	if err != nil {
		return parsedExportQuery{}, err
	}
	category, err := parseConsoleEnumFilter("category", catRaw, adminAuditLogsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	severity, err := parseConsoleEnumFilter("severity", sevRaw, adminAuditLogsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	action, err := parseConsoleIdentifierFilter("action", actionRaw, 120)
	if err != nil {
		return parsedExportQuery{}, err
	}
	targetType, err := parseConsoleIdentifierFilter("target_type", targetTypeRaw, 60)
	if err != nil {
		return parsedExportQuery{}, err
	}
	actorFilter, err := parseConsoleNamedSearch("actor", actorRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	targetFilter, err := parseConsoleNamedSearch("target", targetRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	q, err := parseConsoleSearch(qRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	sortKey, direction, err := parseConsoleSort(sortRaw, dirRaw, adminAuditLogsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(fromRaw, beforeRaw, adminAuditLogsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	var createdBeforeInclusive bool
	if fromTime == nil && beforeTime == nil {
		legacyFrom, err := extractFilterString(filters, "from")
		if err != nil {
			return parsedExportQuery{}, err
		}
		legacyTo, err := extractFilterString(filters, "to")
		if err != nil {
			return parsedExportQuery{}, err
		}
		if strings.TrimSpace(legacyFrom) != "" {
			parsed, _, okTime := parseAuditTime(legacyFrom, cal)
			if !okTime {
				return parsedExportQuery{}, errors.New("from must be a valid RFC 3339 timestamp or YYYY-MM-DD date")
			}
			fromTime = &parsed
		}
		if strings.TrimSpace(legacyTo) != "" {
			parsed, isDateOnly, okTime := parseAuditTime(legacyTo, cal)
			if !okTime {
				return parsedExportQuery{}, errors.New("to must be a valid RFC 3339 timestamp or YYYY-MM-DD date")
			}
			if isDateOnly {
				if cal == nil {
					cal = localday.SystemLocal()
				}
				_, nextDayStart := cal.DayBounds(parsed)
				endUTC := nextDayStart.UTC()
				beforeTime = &endUTC
			} else {
				endUTC := parsed.UTC()
				beforeTime = &endUTC
				createdBeforeInclusive = true
			}
		}
		if fromTime != nil && beforeTime != nil {
			if createdBeforeInclusive {
				if fromTime.After(*beforeTime) {
					return parsedExportQuery{}, errors.New("from must be earlier than or equal to to")
				}
			} else if !fromTime.Before(*beforeTime) {
				return parsedExportQuery{}, errors.New("from must be earlier than to")
			}
		}
	}
	return parsedExportQuery{
		AuditLogs: adminAuditLogsFilter{
			Category:               category,
			Severity:               severity,
			Action:                 action,
			Actor:                  actorFilter,
			TargetType:             targetType,
			Target:                 targetFilter,
			CreatedFrom:            fromTime,
			CreatedBefore:          beforeTime,
			CreatedBeforeInclusive: createdBeforeInclusive,
			Q:                      q,
			Sort:                   sortKey,
			Direction:              direction,
		},
	}, nil
}

func parseExportAppBatchResultsQuery(filters map[string]any, sortRaw, dirRaw string) (parsedExportQuery, error) {
	taskIDRaw, err := extractFilterString(filters, "task_id")
	if err != nil {
		return parsedExportQuery{}, err
	}
	if strings.TrimSpace(taskIDRaw) == "" {
		taskIDRaw, err = extractFilterString(filters, "batch_task_id")
		if err != nil {
			return parsedExportQuery{}, err
		}
	}
	taskIDStr := strings.TrimSpace(taskIDRaw)
	if _, okNum := parseConsolePositiveInt64(taskIDStr); !okNum {
		return parsedExportQuery{}, errors.New("filters.task_id must be a positive integer")
	}
	taskID, err := auth.ParseUintID(taskIDStr)
	if err != nil || taskID == 0 {
		return parsedExportQuery{}, errors.New("filters.task_id must be a positive integer")
	}
	fromRaw, err := extractFilterString(filters, "created_from")
	if err != nil {
		return parsedExportQuery{}, err
	}
	beforeRaw, err := extractFilterString(filters, "created_before")
	if err != nil {
		return parsedExportQuery{}, err
	}
	if _, _, err := parseConsoleTimeRange(fromRaw, beforeRaw, batchReviewResultsDatasetSpec); err != nil {
		return parsedExportQuery{}, err
	}
	statusRaw, err := extractFilterString(filters, "status")
	if err != nil {
		return parsedExportQuery{}, err
	}
	status, err := parseConsoleEnumFilter("status", statusRaw, batchReviewResultsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	correctedRaw, err := extractFilterString(filters, "corrected")
	if err != nil {
		return parsedExportQuery{}, err
	}
	correctedNorm, err := parseConsoleEnumFilter("corrected", correctedRaw, batchReviewResultsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	var corrected *bool
	switch correctedNorm {
	case "true":
		v := true
		corrected = &v
	case "false":
		v := false
		corrected = &v
	}
	roundRaw, err := extractFilterString(filters, "round_id")
	if err != nil {
		return parsedExportQuery{}, err
	}
	var roundID *int64
	if strings.TrimSpace(roundRaw) != "" {
		parsed, okID := parseConsolePositiveInt64(strings.TrimSpace(roundRaw))
		if !okID {
			return parsedExportQuery{}, errors.New("round_id must be a positive integer")
		}
		roundID = &parsed
	}
	qRaw, err := extractFilterString(filters, "q")
	if err != nil {
		return parsedExportQuery{}, err
	}
	q, err := parseConsoleSearch(qRaw)
	if err != nil {
		return parsedExportQuery{}, err
	}
	sortKey, direction, err := parseConsoleSort(sortRaw, dirRaw, batchReviewResultsDatasetSpec)
	if err != nil {
		return parsedExportQuery{}, err
	}
	return parsedExportQuery{
		BatchTaskID: taskID,
		BatchItems: appBatchTaskItemsQueryFilter{
			Status:    status,
			Corrected: corrected,
			RoundID:   roundID,
			Q:         q,
			Sort:      sortKey,
			Direction: direction,
		},
	}, nil
}

// streamExportDataset 在同一 T0 只读事务内完成权限归属、范围核验、有序分批读取与强类型投影。
func streamExportDataset(
	tx *gorm.DB,
	meta exportDatasetMeta,
	initiator *models.User,
	acceptedAt time.Time,
	query parsedExportQuery,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(rowID uint, cells []exportkit.Cell) error,
) error {
	switch meta.Resource {
	case models.ExportResourceAdminOrders:
		return streamAdminOrdersExport(tx, query.Orders, scope, cols, maxRows, onRow)
	case models.ExportResourceAdminTransactions:
		return streamAdminTransactionsExport(tx, query.Transactions, scope, cols, maxRows, onRow)
	case models.ExportResourceAdminDonateLedgers:
		return streamAdminDonateLedgersExport(tx, query.DonateLedgers, query.DonateSort, query.DonateDirection, acceptedAt, scope, cols, maxRows, onRow)
	case models.ExportResourceAdminRemoteInventory:
		return streamAdminRemoteInventoryExport(tx, query.RemoteInventory, acceptedAt, scope, cols, maxRows, onRow)
	case models.ExportResourceAdminUsers:
		return streamAdminUsersExport(tx, initiator, query.Users, acceptedAt, scope, cols, maxRows, onRow)
	case models.ExportResourceAdminAuditLogs:
		return streamAdminAuditLogsExport(tx, query.AuditLogs, scope, cols, maxRows, onRow)
	case models.ExportResourceAppBatchResults:
		return streamAppBatchResultsExport(tx, initiator.ID, query.BatchTaskID, query.BatchItems, acceptedAt, scope, cols, maxRows, onRow)
	default:
		return fmt.Errorf("unsupported export resource %q", meta.Resource)
	}
}

// prepareScopedExportQuery 在 T0 读视图内校验 matching 零行/超限或 selected 页归属与全量命中，
// 返回可分页遍历的已限定查询（若 selected 数量 > 500 则通过 selectedSet 在流式扫描时过滤，避免 SQLite 绑定变量上限）。
func prepareScopedExportQuery(
	base *gorm.DB,
	idCol string,
	applyOrder func(*gorm.DB) *gorm.DB,
	scope exportScopeFilter,
	maxRows int,
) (*gorm.DB, map[uint]struct{}, error) {
	if scope.ScopeMode == models.ExportScopeModeSelected {
		if len(scope.SelectedIDs) == 0 {
			return nil, nil, errExportScopeChanged
		}
		if len(scope.SelectedIDs) > maxRows {
			return nil, nil, errExportTooManyRows
		}
		if scope.Page > 0 && scope.PerPage > 0 {
			var pageIDs []uint
			if err := applyOrder(base.Session(&gorm.Session{})).
				Offset((scope.Page-1)*scope.PerPage).
				Limit(scope.PerPage).
				Pluck(idCol, &pageIDs).Error; err != nil {
				return nil, nil, err
			}
			pageSet := make(map[uint]struct{}, len(pageIDs))
			for _, id := range pageIDs {
				pageSet[id] = struct{}{}
			}
			for _, wantID := range scope.SelectedIDs {
				if _, ok := pageSet[wantID]; !ok {
					return nil, nil, errExportScopeChanged
				}
			}
		}

		if len(scope.SelectedIDs) <= exportStreamBatchSize {
			scoped := base.Session(&gorm.Session{}).Where(idCol+" IN ?", scope.SelectedIDs)
			var matched int64
			if err := scoped.Session(&gorm.Session{}).Count(&matched).Error; err != nil {
				return nil, nil, err
			}
			if matched != int64(len(scope.SelectedIDs)) {
				return nil, nil, errExportScopeChanged
			}
			return scoped, nil, nil
		}

		// 大于 500 个显式选中 ID 时分批校验存在性，避免单次 IN 参数超限。
		var matchedTotal int64
		for start := 0; start < len(scope.SelectedIDs); start += exportStreamBatchSize {
			end := min(start+exportStreamBatchSize, len(scope.SelectedIDs))
			var c int64
			if err := base.Session(&gorm.Session{}).Where(idCol+" IN ?", scope.SelectedIDs[start:end]).Count(&c).Error; err != nil {
				return nil, nil, err
			}
			matchedTotal += c
		}
		if matchedTotal != int64(len(scope.SelectedIDs)) {
			return nil, nil, errExportScopeChanged
		}
		selSet := make(map[uint]struct{}, len(scope.SelectedIDs))
		for _, id := range scope.SelectedIDs {
			selSet[id] = struct{}{}
		}
		return base.Session(&gorm.Session{}), selSet, nil
	}

	var total int64
	if err := base.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		return nil, nil, err
	}
	if total == 0 {
		return nil, nil, errExportEmptyResult
	}
	if total > int64(maxRows) {
		return nil, nil, errExportTooManyRows
	}
	return base.Session(&gorm.Session{}), nil, nil
}

func streamAdminOrdersExport(
	tx *gorm.DB,
	filter adminOrdersQueryFilter,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(uint, []exportkit.Cell) error,
) error {
	base := buildAdminOrdersQuery(tx, filter)
	applyOrder := func(q *gorm.DB) *gorm.DB {
		return applyAdminOrdersOrder(q, filter.Sort, filter.Direction)
	}
	scoped, selSet, err := prepareScopedExportQuery(base, "orders.id", applyOrder, scope, maxRows)
	if err != nil {
		return err
	}

	for offset := 0; ; offset += exportStreamBatchSize {
		var orders []models.Order
		if err := applyOrder(scoped.Session(&gorm.Session{})).
			Offset(offset).
			Limit(exportStreamBatchSize).
			Find(&orders).Error; err != nil {
			return err
		}
		if len(orders) == 0 {
			break
		}
		filtered := orders
		if selSet != nil {
			filtered = make([]models.Order, 0, len(orders))
			for _, o := range orders {
				if _, ok := selSet[o.ID]; ok {
					filtered = append(filtered, o)
				}
			}
		}
		if len(filtered) > 0 {
			emailByID, err := userEmailsByIDTx(tx, filtered)
			if err != nil {
				return err
			}
			planNameByID, err := planNamesByIDTx(tx, filtered)
			if err != nil {
				return err
			}
			for _, o := range filtered {
				cells := make([]exportkit.Cell, len(cols))
				for i, col := range cols {
					switch col.Key {
					case "order_no":
						cells[i] = exportkit.StringCell(o.OrderNo)
					case "user_email":
						cells[i] = exportkit.StringCell(emailByID[o.UserID])
					case "plan_name":
						cells[i] = exportkit.StringCell(planNameByID[o.PlanID])
					case "amount_cents":
						cells[i] = exportkit.MoneyCentsCell(o.AmountCents)
					case "status":
						cells[i] = exportkit.StringCell(o.Status)
					case "provider":
						cells[i] = exportkit.StringCell(o.Provider)
					case "created_at":
						cells[i] = exportkit.TimeCell(o.CreatedAt)
					default:
						cells[i] = exportkit.NullCell()
					}
				}
				if err := onRow(o.ID, cells); err != nil {
					return err
				}
			}
		}
		if len(orders) < exportStreamBatchSize {
			break
		}
	}
	return nil
}

func streamAdminTransactionsExport(
	tx *gorm.DB,
	filter adminTransactionsQueryFilter,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(uint, []exportkit.Cell) error,
) error {
	base := buildAdminTransactionsQuery(tx, filter)
	applyOrder := func(q *gorm.DB) *gorm.DB {
		return applyAdminTransactionsOrder(q, filter.Sort, filter.Direction)
	}
	scoped, selSet, err := prepareScopedExportQuery(base, "credit_ledgers.id", applyOrder, scope, maxRows)
	if err != nil {
		return err
	}

	for offset := 0; ; offset += exportStreamBatchSize {
		var rows []models.CreditLedger
		if err := applyOrder(scoped.Session(&gorm.Session{})).
			Offset(offset).
			Limit(exportStreamBatchSize).
			Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			break
		}
		filtered := rows
		if selSet != nil {
			filtered = make([]models.CreditLedger, 0, len(rows))
			for _, r := range rows {
				if _, ok := selSet[r.ID]; ok {
					filtered = append(filtered, r)
				}
			}
		}
		if len(filtered) > 0 {
			userIDs := make([]uint, 0, len(filtered)*2)
			orderIDs := make([]uint, 0, len(filtered))
			opIDs := make([]uint, 0, len(filtered))
			for _, r := range filtered {
				if r.UserID > 0 {
					userIDs = append(userIDs, r.UserID)
				}
				if r.ActorID > 0 {
					userIDs = append(userIDs, r.ActorID)
				}
				if r.OrderID > 0 {
					orderIDs = append(orderIDs, r.OrderID)
				}
				if r.OperationID > 0 {
					opIDs = append(opIDs, r.OperationID)
				}
			}
			emailByID, err := batchEmailsByUserIDsTx(tx, userIDs)
			if err != nil {
				return err
			}
			orderNoByID, err := batchOrderNosByIDsTx(tx, orderIDs)
			if err != nil {
				return err
			}
			opByID, err := batchWalletOperationsByIDsTx(tx, opIDs)
			if err != nil {
				return err
			}
			for _, r := range filtered {
				cells := make([]exportkit.Cell, len(cols))
				for i, col := range cols {
					switch col.Key {
					case "id":
						cells[i] = exportkit.IntCell(safeUintToInt64(r.ID))
					case "created_at":
						cells[i] = exportkit.TimeCell(r.CreatedAt)
					case "user_id":
						cells[i] = exportkit.IntCell(safeUintToInt64(r.UserID))
					case "user_email":
						cells[i] = exportkit.StringCell(emailByID[r.UserID])
					case "reason":
						cells[i] = exportkit.StringCell(r.Reason)
					case "delta_cents":
						cells[i] = exportkit.MoneyCentsCell(r.DeltaCents)
					case "delta_calls":
						cells[i] = exportkit.IntCell(r.DeltaCalls)
					case "ref_id":
						cells[i] = exportkit.StringCell(r.RefID)
					case "order_id":
						if r.OrderID > 0 {
							cells[i] = exportkit.IntCell(safeUintToInt64(r.OrderID))
						} else {
							cells[i] = exportkit.NullCell()
						}
					case "order_no":
						cells[i] = exportkit.StringCell(orderNoByID[r.OrderID])
					case "operation_id":
						if r.OperationID > 0 {
							cells[i] = exportkit.IntCell(safeUintToInt64(r.OperationID))
						} else {
							cells[i] = exportkit.NullCell()
						}
					case "operation_status":
						cells[i] = exportkit.StringCell(opByID[r.OperationID].Status)
					case "actor_email":
						cells[i] = exportkit.StringCell(emailByID[r.ActorID])
					case "note":
						cells[i] = exportkit.StringCell(r.Note)
					default:
						cells[i] = exportkit.NullCell()
					}
				}
				if err := onRow(r.ID, cells); err != nil {
					return err
				}
			}
		}
		if len(rows) < exportStreamBatchSize {
			break
		}
	}
	return nil
}

func donateLedgerEvent(l models.DonateDomainLedger) string {
	if l.Status != models.DonateLedgerActive {
		return "exited"
	}
	if l.GrantedAt != nil {
		return "granted"
	}
	if l.PausedAt != nil || l.SuspendedAt != nil {
		return "paused"
	}
	if l.QualifiedAt != nil {
		return "qualified"
	}
	return "cooling"
}

func applyAdminDonateLedgersOrder(q *gorm.DB, sortKey, direction string) *gorm.DB {
	dirSQL := "DESC"
	if direction == "asc" {
		dirSQL = "ASC"
	}
	switch sortKey {
	case "id":
		return q.Order("donate_domain_ledgers.id " + dirSQL)
	case "domain":
		return q.Order("LOWER(donate_domain_ledgers.domain) " + dirSQL + ", donate_domain_ledgers.id " + dirSQL)
	case "user_id":
		return q.Order("donate_domain_ledgers.user_id " + dirSQL + ", donate_domain_ledgers.id " + dirSQL)
	case "reward_cents":
		return q.Order("donate_domain_ledgers.reward_cents " + dirSQL + ", donate_domain_ledgers.id " + dirSQL)
	case "exited_at":
		col := consoleTimestampOrderExpr(q, "donate_domain_ledgers.exited_at")
		return q.Order("CASE WHEN donate_domain_ledgers.exited_at IS NULL THEN 1 ELSE 0 END ASC, " + col + " " + dirSQL + ", donate_domain_ledgers.id " + dirSQL)
	default:
		return q.Order(consoleTimestampOrderExpr(q, "donate_domain_ledgers.created_at") + " " + dirSQL + ", donate_domain_ledgers.id " + dirSQL)
	}
}

func streamAdminDonateLedgersExport(
	tx *gorm.DB,
	filter parsedDonateLedgerFilter,
	sortKey, direction string,
	acceptedAt time.Time,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(uint, []exportkit.Cell) error,
) error {
	settings, err := domainpool.LoadSettingsReadOnly(tx)
	if err != nil {
		return err
	}
	base := applyDonateLedgerFilter(tx.Model(&models.DonateDomainLedger{}), filter, settings.ExitLimit, acceptedAt)
	applyOrder := func(q *gorm.DB) *gorm.DB {
		return applyAdminDonateLedgersOrder(q, sortKey, direction)
	}
	scoped, selSet, err := prepareScopedExportQuery(base, "donate_domain_ledgers.id", applyOrder, scope, maxRows)
	if err != nil {
		return err
	}

	for offset := 0; ; offset += exportStreamBatchSize {
		var rows []models.DonateDomainLedger
		if err := applyOrder(scoped.Session(&gorm.Session{})).
			Offset(offset).
			Limit(exportStreamBatchSize).
			Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			break
		}
		filtered := rows
		if selSet != nil {
			filtered = make([]models.DonateDomainLedger, 0, len(rows))
			for _, r := range rows {
				if _, ok := selSet[r.ID]; ok {
					filtered = append(filtered, r)
				}
			}
		}
		if len(filtered) > 0 {
			userIDs := make([]uint, 0, len(filtered))
			for _, r := range filtered {
				if r.UserID > 0 {
					userIDs = append(userIDs, r.UserID)
				}
			}
			emailByID, err := batchEmailsByUserIDsTx(tx, userIDs)
			if err != nil {
				return err
			}
			for _, r := range filtered {
				cells := make([]exportkit.Cell, len(cols))
				for i, col := range cols {
					switch col.Key {
					case "id":
						cells[i] = exportkit.IntCell(safeUintToInt64(r.ID))
					case "domain":
						cells[i] = exportkit.StringCell(r.Domain)
					case "user_id":
						cells[i] = exportkit.IntCell(safeUintToInt64(r.UserID))
					case "user_email":
						cells[i] = exportkit.StringCell(emailByID[r.UserID])
					case "status":
						cells[i] = exportkit.StringCell(r.Status)
					case "event":
						cells[i] = exportkit.StringCell(donateLedgerEvent(r))
					case "reward_cents":
						cells[i] = exportkit.MoneyCentsCell(r.RewardCents)
					case "reward_api_calls":
						cells[i] = exportkit.IntCell(r.RewardAPICalls)
					case "reward_draws":
						cells[i] = exportkit.IntCell(r.RewardDraws)
					case "created_at":
						cells[i] = exportkit.TimeCell(r.CreatedAt)
					default:
						cells[i] = exportkit.NullCell()
					}
				}
				if err := onRow(r.ID, cells); err != nil {
					return err
				}
			}
		}
		if len(rows) < exportStreamBatchSize {
			break
		}
	}
	return nil
}

// maskExportEmailAddress 对号池库存邮箱执行强制脱敏（如 alice@gmail.com -> a***@gmail.com），
// 绝不向任何导出文件泄露明文邮箱或凭据信息。
func maskExportEmailAddress(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	local, domain, hasAt := strings.Cut(trimmed, "@")
	if !hasAt {
		runes := []rune(trimmed)
		if len(runes) == 0 {
			return ""
		}
		return string(runes[0]) + "***"
	}
	runes := []rune(local)
	if len(runes) == 0 {
		return "***@" + domain
	}
	return string(runes[0]) + "***@" + domain
}

func streamAdminRemoteInventoryExport(
	tx *gorm.DB,
	filter adminRemoteInventoryFilter,
	acceptedAt time.Time,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(uint, []exportkit.Cell) error,
) error {
	base := buildAdminRemoteInventoryQuery(tx, filter, acceptedAt)
	applyOrder := func(q *gorm.DB) *gorm.DB {
		return applyAdminRemoteInventoryOrder(q, filter.Sort, filter.Direction)
	}
	scoped, selSet, err := prepareScopedExportQuery(base, "remote_connections.id", applyOrder, scope, maxRows)
	if err != nil {
		return err
	}

	for offset := 0; ; offset += exportStreamBatchSize {
		var rows []models.RemoteConnection
		// 仅选择安全非凭据列，数据库层即排除 secret_cipher / client_id 等敏感字段。
		if err := applyOrder(scoped.Session(&gorm.Session{})).
			Select("remote_connections.id, remote_connections.pool_id, remote_connections.provider_kind, remote_connections.address, remote_connections.inventory_status, remote_connections.access_generation, remote_connections.created_at").
			Offset(offset).
			Limit(exportStreamBatchSize).
			Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			break
		}
		filtered := rows
		if selSet != nil {
			filtered = make([]models.RemoteConnection, 0, len(rows))
			for _, r := range rows {
				if _, ok := selSet[r.ID]; ok {
					filtered = append(filtered, r)
				}
			}
		}
		if len(filtered) > 0 {
			poolIDs := make([]uint, 0, len(filtered))
			for _, r := range filtered {
				if r.PoolID != nil && *r.PoolID > 0 {
					poolIDs = append(poolIDs, *r.PoolID)
				}
			}
			poolByID := make(map[uint]models.RemotePool)
			uniquePoolIDs := dedupPositiveUints(poolIDs)
			if len(uniquePoolIDs) > 0 {
				var pools []models.RemotePool
				if err := tx.Session(&gorm.Session{NewDB: true}).
					Select("id, name, family").
					Where("id IN ?", uniquePoolIDs).
					Find(&pools).Error; err != nil {
					return err
				}
				for _, p := range pools {
					poolByID[p.ID] = p
				}
			}
			for _, r := range filtered {
				var poolName, family string
				if r.PoolID != nil {
					if p, ok := poolByID[*r.PoolID]; ok {
						poolName = p.Name
						family = p.Family
					}
				}
				if family == "" {
					family = models.RemoteProviderFamily(r.ProviderKind)
				}
				cells := make([]exportkit.Cell, len(cols))
				for i, col := range cols {
					switch col.Key {
					case "id":
						cells[i] = exportkit.IntCell(safeUintToInt64(r.ID))
					case "pool_id":
						if r.PoolID != nil {
							cells[i] = exportkit.IntCell(safeUintToInt64(*r.PoolID))
						} else {
							cells[i] = exportkit.NullCell()
						}
					case "pool_name":
						cells[i] = exportkit.StringCell(poolName)
					case "family":
						cells[i] = exportkit.StringCell(family)
					case "provider_kind":
						cells[i] = exportkit.StringCell(r.ProviderKind)
					case "masked_address":
						cells[i] = exportkit.StringCell(maskExportEmailAddress(r.Address))
					case "inventory_status":
						cells[i] = exportkit.StringCell(r.InventoryStatus)
					case "access_generation":
						cells[i] = exportkit.IntCell(safeUintToInt64(r.AccessGeneration))
					case "created_at":
						cells[i] = exportkit.TimeCell(r.CreatedAt)
					default:
						cells[i] = exportkit.NullCell()
					}
				}
				if err := onRow(r.ID, cells); err != nil {
					return err
				}
			}
		}
		if len(rows) < exportStreamBatchSize {
			break
		}
	}
	return nil
}

func effectivePlanNameFromView(view quota.MembershipView) string {
	if view.Plan == nil {
		return "Free"
	}
	if name := strings.TrimSpace(view.Plan.Name); name != "" {
		return name
	}
	return view.Plan.Code
}

func streamAdminUsersExport(
	tx *gorm.DB,
	initiator *models.User,
	filter adminUsersFilter,
	acceptedAt time.Time,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(uint, []exportkit.Cell) error,
) error {
	plans, err := quota.LoadMembershipCatalog(tx)
	if err != nil {
		return err
	}
	base := buildAdminUsersQuery(tx, initiator, plans, acceptedAt, filter)
	applyOrder := func(q *gorm.DB) *gorm.DB {
		return applyAdminUsersOrder(q, filter.Sort, filter.Direction)
	}
	scoped, selSet, err := prepareScopedExportQuery(base, "users.id", applyOrder, scope, maxRows)
	if err != nil {
		return err
	}

	needPlanName := slices.ContainsFunc(cols, func(c exportkit.ColumnDef) bool {
		return c.Key == "effective_plan_name"
	})

	for offset := 0; ; offset += exportStreamBatchSize {
		var users []models.User
		if err := applyOrder(scoped.Session(&gorm.Session{})).
			Select("users.id, users.email, users.nickname, users.role, users.is_root, users.enabled, users.plan_id, users.plan_expires_at, users.created_at").
			Offset(offset).
			Limit(exportStreamBatchSize).
			Find(&users).Error; err != nil {
			return err
		}
		if len(users) == 0 {
			break
		}
		filtered := users
		if selSet != nil {
			filtered = make([]models.User, 0, len(users))
			for _, u := range users {
				if _, ok := selSet[u.ID]; ok {
					filtered = append(filtered, u)
				}
			}
		}
		if len(filtered) > 0 {
			var views map[uint]quota.MembershipView
			if needPlanName {
				views, err = plans.ViewsAt(tx, filtered, acceptedAt)
				if err != nil {
					return err
				}
			}
			for _, u := range filtered {
				cells := make([]exportkit.Cell, len(cols))
				for i, col := range cols {
					switch col.Key {
					case "id":
						cells[i] = exportkit.IntCell(safeUintToInt64(u.ID))
					case "email":
						cells[i] = exportkit.StringCell(u.Email)
					case "nickname":
						cells[i] = exportkit.StringCell(u.Nickname)
					case "role":
						cells[i] = exportkit.StringCell(u.Role)
					case "enabled":
						cells[i] = exportkit.BoolCell(u.Enabled)
					case "effective_plan_name":
						cells[i] = exportkit.StringCell(effectivePlanNameFromView(views[u.ID]))
					case "created_at":
						cells[i] = exportkit.TimeCell(u.CreatedAt)
					default:
						cells[i] = exportkit.NullCell()
					}
				}
				if err := onRow(u.ID, cells); err != nil {
					return err
				}
			}
		}
		if len(users) < exportStreamBatchSize {
			break
		}
	}
	return nil
}

func streamAdminAuditLogsExport(
	tx *gorm.DB,
	filter adminAuditLogsFilter,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(uint, []exportkit.Cell) error,
) error {
	base := buildAdminAuditLogsQuery(tx, filter)
	applyOrder := func(q *gorm.DB) *gorm.DB {
		return applyAdminAuditLogsOrder(q, filter.Sort, filter.Direction)
	}
	scoped, selSet, err := prepareScopedExportQuery(base, "audit_logs.id", applyOrder, scope, maxRows)
	if err != nil {
		return err
	}

	for offset := 0; ; offset += exportStreamBatchSize {
		var rows []models.AuditLog
		// 严格不查询 metadata 载荷列。
		if err := applyOrder(scoped.Session(&gorm.Session{})).
			Select("audit_logs.id, audit_logs.actor, audit_logs.action, audit_logs.category, audit_logs.severity, audit_logs.target_type, audit_logs.target, audit_logs.created_at").
			Offset(offset).
			Limit(exportStreamBatchSize).
			Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			break
		}
		filtered := rows
		if selSet != nil {
			filtered = make([]models.AuditLog, 0, len(rows))
			for _, r := range rows {
				if _, ok := selSet[r.ID]; ok {
					filtered = append(filtered, r)
				}
			}
		}
		for _, r := range filtered {
			category := strings.TrimSpace(r.Category)
			if category == "" {
				category = auditCategorySecurity
			}
			cells := make([]exportkit.Cell, len(cols))
			for i, col := range cols {
				switch col.Key {
				case "id":
					cells[i] = exportkit.IntCell(safeUintToInt64(r.ID))
				case "actor":
					cells[i] = exportkit.StringCell(r.Actor)
				case "action":
					cells[i] = exportkit.StringCell(r.Action)
				case "category":
					cells[i] = exportkit.StringCell(category)
				case "severity":
					cells[i] = exportkit.StringCell(r.Severity)
				case "target_type":
					cells[i] = exportkit.StringCell(r.TargetType)
				case "target":
					cells[i] = exportkit.StringCell(r.Target)
				case "created_at":
					cells[i] = exportkit.TimeCell(r.CreatedAt)
				default:
					cells[i] = exportkit.NullCell()
				}
			}
			if err := onRow(r.ID, cells); err != nil {
				return err
			}
		}
		if len(rows) < exportStreamBatchSize {
			break
		}
	}
	return nil
}

func streamAppBatchResultsExport(
	tx *gorm.DB,
	ownerID uint,
	taskID uint,
	filter appBatchTaskItemsQueryFilter,
	acceptedAt time.Time,
	scope exportScopeFilter,
	cols []exportkit.ColumnDef,
	maxRows int,
	onRow func(uint, []exportkit.Cell) error,
) error {
	var task models.BatchTask
	if err := tx.Where("id = ? AND owner_id = ?", taskID, ownerID).First(&task).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return errExportNotFound
		}
		return err
	}

	base := tx.Model(&models.BatchTarget{}).Where("batch_targets.task_id = ?", task.ID)
	if filter.Status != "" {
		base = base.Where("batch_targets.status = ?", filter.Status)
	}
	if filter.Corrected != nil {
		base = base.Where("batch_targets.corrected = ?", *filter.Corrected)
	}
	if filter.RoundID != nil {
		base = base.Where("batch_targets.round_id = ?", *filter.RoundID)
	}
	if filter.Q != "" {
		like := likeContainsLiteral(strings.ToLower(filter.Q))
		cond := "(LOWER(batch_targets.email) LIKE ?" + likeEscapeClause
		args := []any{like}
		if exactID, okID := parseConsolePositiveInt64(filter.Q); okID {
			cond += " OR batch_targets.id = ?"
			args = append(args, exactID)
		}
		cond += ")"
		base = base.Where(cond, args...)
	}

	dirSQL := "ASC"
	if filter.Direction == "desc" {
		dirSQL = "DESC"
	}
	applyOrder := func(q *gorm.DB) *gorm.DB {
		switch filter.Sort {
		case "email":
			return q.Order("LOWER(batch_targets.email) " + dirSQL + ", batch_targets.id " + dirSQL)
		case "status":
			return q.Order("batch_targets.status " + dirSQL + ", batch_targets.id " + dirSQL)
		default:
			return q.Order("batch_targets.id " + dirSQL)
		}
	}

	scoped, selSet, err := prepareScopedExportQuery(base, "batch_targets.id", applyOrder, scope, maxRows)
	if err != nil {
		return err
	}

	for offset := 0; ; offset += exportStreamBatchSize {
		var rows []models.BatchTarget
		if err := applyOrder(scoped.Session(&gorm.Session{})).
			Offset(offset).
			Limit(exportStreamBatchSize).
			Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			break
		}
		filtered := rows
		if selSet != nil {
			filtered = make([]models.BatchTarget, 0, len(rows))
			for _, r := range rows {
				if _, ok := selSet[r.ID]; ok {
					filtered = append(filtered, r)
				}
			}
		}
		if len(filtered) > 0 {
			dtos, err := batchreview.BuildTargetDTOs(tx, ownerID, task, filtered, acceptedAt)
			if err != nil {
				return err
			}
			for _, dto := range dtos {
				cells := make([]exportkit.Cell, len(cols))
				for i, col := range cols {
					switch col.Key {
					case "id":
						cells[i] = exportkit.IntCell(safeUintToInt64(dto.ID))
					case "email":
						cells[i] = exportkit.StringCell(dto.Email)
					case "status":
						cells[i] = exportkit.StringCell(dto.Status)
					case "original_status":
						cells[i] = exportkit.StringCell(dto.OriginalStatus)
					case "problem":
						cells[i] = exportkit.StringCell(dto.Problem)
					case "round_id":
						if dto.RoundID != nil {
							cells[i] = exportkit.IntCell(safeUintToInt64(*dto.RoundID))
						} else {
							cells[i] = exportkit.NullCell()
						}
					case "corrected":
						cells[i] = exportkit.BoolCell(dto.Corrected)
					case "message_available":
						cells[i] = exportkit.BoolCell(dto.MessageAvailable)
					default:
						cells[i] = exportkit.NullCell()
					}
				}
				if err := onRow(dto.ID, cells); err != nil {
					return err
				}
			}
		}
		if len(rows) < exportStreamBatchSize {
			break
		}
	}
	return nil
}

// extractFilterString 从 JSON 解码后的 filters map 中安全提取字符串/标量值；拒绝数组或对象类型。
func extractFilterString(filters map[string]any, key string) (string, error) {
	if len(filters) == 0 {
		return "", nil
	}
	raw, exists := filters[key]
	if !exists || raw == nil {
		return "", nil
	}
	switch v := raw.(type) {
	case string:
		return v, nil
	case json.Number:
		return v.String(), nil
	case bool:
		return strconv.FormatBool(v), nil
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return "", fmt.Errorf("invalid filter %s", key)
		}
		if math.Trunc(v) == v {
			return strconv.FormatInt(int64(v), 10), nil
		}
		return strconv.FormatFloat(v, 'f', -1, 64), nil
	case int:
		return strconv.Itoa(v), nil
	case int64:
		return strconv.FormatInt(v, 10), nil
	case uint:
		return strconv.FormatUint(uint64(v), 10), nil
	case uint64:
		return strconv.FormatUint(v, 10), nil
	default:
		return "", fmt.Errorf("invalid filter %s type", key)
	}
}

func safeUintToInt64(v uint) int64 {
	if u64 := uint64(v); u64 <= math.MaxInt64 {
		return int64(u64)
	}
	return math.MaxInt64
}
