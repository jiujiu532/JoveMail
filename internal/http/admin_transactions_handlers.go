package httpapi

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// adminMoneyLedgerPredicate 与 000029 部分索引条件字面完全一致，确保 PostgreSQL 规划器命中部分索引。
const adminMoneyLedgerPredicate = "credit_ledgers.reason <> 'order_paid' AND credit_ledgers.delta_cents <> 0"

type adminTransactionsQueryFilter struct {
	Flow          string
	Reason        string
	Query         string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
}

type adminTransactionsSummaryDTO struct {
	Total        int64 `json:"total"`
	InflowCents  int64 `json:"inflow_cents"`
	OutflowCents int64 `json:"outflow_cents"`
	NetCents     int64 `json:"net_cents"`
	InflowCount  int64 `json:"inflow_count"`
	OutflowCount int64 `json:"outflow_count"`
}

type adminTransactionItemDTO struct {
	ID              uint      `json:"id"`
	CreatedAt       time.Time `json:"created_at"`
	UserID          uint      `json:"user_id"`
	UserEmail       string    `json:"user_email"`
	Reason          string    `json:"reason"`
	DeltaCents      int64     `json:"delta_cents"`
	DeltaCalls      int64     `json:"delta_calls"`
	RefID           string    `json:"ref_id"`
	OrderID         *uint     `json:"order_id,omitempty"`
	OrderNo         string    `json:"order_no,omitempty"`
	OperationID     *uint     `json:"operation_id,omitempty"`
	OperationStatus string    `json:"operation_status,omitempty"`
	ActorID         *uint     `json:"actor_id,omitempty"`
	ActorEmail      string    `json:"actor_email,omitempty"`
	Note            string    `json:"note,omitempty"`
	CanVerify       bool      `json:"can_verify"`
}

type adminTransactionOperationDTO struct {
	ID            uint      `json:"id"`
	UserID        uint      `json:"user_id"`
	Kind          string    `json:"kind"`
	Ref           string    `json:"ref"`
	Cents         int64     `json:"cents"`
	Calls         int64     `json:"calls"`
	Mode          string    `json:"mode,omitempty"`
	Partial       bool      `json:"partial"`
	Status        string    `json:"status"`
	RefundedCents int64     `json:"refunded_cents"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

type adminTransactionSettlementDTO struct {
	ID               uint      `json:"id"`
	OperationID      uint      `json:"operation_id"`
	UserID           uint      `json:"user_id"`
	OriginalLedgerID uint      `json:"original_ledger_id"`
	DueCents         int64     `json:"due_cents"`
	RefundCents      int64     `json:"refund_cents"`
	RefundLedgerID   *uint     `json:"refund_ledger_id,omitempty"`
	ActorID          *uint     `json:"actor_id,omitempty"`
	ActorKind        string    `json:"actor_kind"`
	ActorEmail       string    `json:"actor_email,omitempty"`
	Reason           string    `json:"reason"`
	SettledAt        time.Time `json:"settled_at"`
}

type adminTransactionLinkedOrderDTO struct {
	ID          uint   `json:"id"`
	OrderNo     string `json:"order_no"`
	Kind        string `json:"kind"`
	Status      string `json:"status"`
	Provider    string `json:"provider"`
	AmountCents int64  `json:"amount_cents"`
}

type adminTransactionDetailDTO struct {
	Transaction adminTransactionItemDTO         `json:"transaction"`
	Operation   *adminTransactionOperationDTO   `json:"operation,omitempty"`
	Settlement  *adminTransactionSettlementDTO  `json:"settlement,omitempty"`
	LinkedOrder *adminTransactionLinkedOrderDTO `json:"linked_order,omitempty"`
	CanVerify   bool                            `json:"can_verify"`
}

func parseAdminTransactionsQuery(c *gin.Context) (page, perPage int, filter adminTransactionsQueryFilter, err error) {
	page, err = parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminTransactionsQueryFilter{}, err
	}
	perPage, err = parseConsolePerPage(c.Query("per_page"), adminTransactionsDatasetSpec)
	if err != nil {
		return 0, 0, adminTransactionsQueryFilter{}, err
	}
	flow, err := parseConsoleEnumFilter("flow", c.Query("flow"), adminTransactionsDatasetSpec)
	if err != nil {
		return 0, 0, adminTransactionsQueryFilter{}, err
	}
	reason, err := parseConsoleEnumFilter("reason", c.Query("reason"), adminTransactionsDatasetSpec)
	if err != nil {
		return 0, 0, adminTransactionsQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return 0, 0, adminTransactionsQueryFilter{}, err
	}
	createdFrom, createdBefore, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), adminTransactionsDatasetSpec)
	if err != nil {
		return 0, 0, adminTransactionsQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), adminTransactionsDatasetSpec)
	if err != nil {
		return 0, 0, adminTransactionsQueryFilter{}, err
	}
	return page, perPage, adminTransactionsQueryFilter{
		Flow:          flow,
		Reason:        reason,
		Query:         q,
		CreatedFrom:   createdFrom,
		CreatedBefore: createdBefore,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

// buildAdminTransactionsQuery 构造全站资金流水事实查询：
// 严格限定有效货币钱包变动（排除 order_paid 履约凭据与零金额纯次数流水），使用 EXISTS 关联避免丢账与金额放大。
func buildAdminTransactionsQuery(tx *gorm.DB, filter adminTransactionsQueryFilter) *gorm.DB {
	query := tx.Model(&models.CreditLedger{}).Where(adminMoneyLedgerPredicate)
	switch filter.Flow {
	case "in":
		query = query.Where("credit_ledgers.delta_cents > 0")
	case "out":
		query = query.Where("credit_ledgers.delta_cents < 0")
	}
	if filter.Reason != "" {
		query = query.Where("credit_ledgers.reason = ?", filter.Reason)
	}
	query = applyConsoleTimeRange(query, "credit_ledgers.created_at", filter.CreatedFrom, filter.CreatedBefore)
	if filter.Query != "" {
		pattern := likeContainsLiteral(strings.ToLower(filter.Query))
		cond := "LOWER(credit_ledgers.ref_id) LIKE ?" + likeEscapeClause +
			" OR EXISTS (SELECT 1 FROM users WHERE users.id = credit_ledgers.user_id AND LOWER(users.email) LIKE ?" + likeEscapeClause + ")" +
			" OR EXISTS (SELECT 1 FROM orders WHERE credit_ledgers.order_id > 0 AND orders.id = credit_ledgers.order_id AND LOWER(orders.order_no) LIKE ?" + likeEscapeClause + ")"
		args := []any{pattern, pattern, pattern}
		if num, ok := parseConsolePositiveInt64(filter.Query); ok {
			cond += " OR credit_ledgers.id = ? OR credit_ledgers.user_id = ? OR credit_ledgers.operation_id = ?"
			args = append(args, num, num, num)
		}
		query = query.Where("("+cond+")", args...)
	}
	return query
}

func applyAdminTransactionsOrder(query *gorm.DB, sortKey, direction string) *gorm.DB {
	dirSQL := "DESC"
	if direction == "asc" {
		dirSQL = "ASC"
	}
	switch sortKey {
	case "delta_cents":
		return query.Order("credit_ledgers.delta_cents " + dirSQL + ", credit_ledgers.id " + dirSQL)
	case "reason":
		return query.Order("credit_ledgers.reason " + dirSQL + ", credit_ledgers.id " + dirSQL)
	case "id":
		return query.Order("credit_ledgers.id " + dirSQL)
	default:
		timeExpr := consoleTimestampOrderExpr(query, "credit_ledgers.created_at")
		return query.Order(timeExpr + " " + dirSQL + ", credit_ledgers.id " + dirSQL)
	}
}

// isDeliveryCandidateForVerify 检查单条资金流水与其关联的钱包操作是否满足核实交付前置条件（不含唯一原扣款计数）。
func isDeliveryCandidateForVerify(ledger models.CreditLedger, op models.WalletOperation, opFound bool) bool {
	return opFound &&
		ledger.Reason == "delivery" &&
		ledger.DeltaCents < 0 &&
		ledger.OperationID > 0 &&
		op.ID == ledger.OperationID &&
		op.UserID == ledger.UserID &&
		op.Kind == "delivery" &&
		op.Status == "pending" &&
		op.Cents == ledger.DeltaCents &&
		op.Ref == ledger.RefID &&
		op.RefundedCents == 0
}

func batchEmailsByUserIDsTx(tx *gorm.DB, ids []uint) (map[uint]string, error) {
	unique := dedupPositiveUints(ids)
	out := make(map[uint]string, len(unique))
	if len(unique) == 0 {
		return out, nil
	}
	var users []models.User
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Select("id", "email").
		Where("id IN ?", unique).
		Find(&users).Error; err != nil {
		return nil, err
	}
	for _, u := range users {
		out[u.ID] = u.Email
	}
	return out, nil
}

func batchOrderNosByIDsTx(tx *gorm.DB, ids []uint) (map[uint]string, error) {
	unique := dedupPositiveUints(ids)
	out := make(map[uint]string, len(unique))
	if len(unique) == 0 {
		return out, nil
	}
	var orders []models.Order
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Select("id", "order_no").
		Where("id IN ?", unique).
		Find(&orders).Error; err != nil {
		return nil, err
	}
	for _, o := range orders {
		out[o.ID] = o.OrderNo
	}
	return out, nil
}

func batchWalletOperationsByIDsTx(tx *gorm.DB, ids []uint) (map[uint]models.WalletOperation, error) {
	unique := dedupPositiveUints(ids)
	out := make(map[uint]models.WalletOperation, len(unique))
	if len(unique) == 0 {
		return out, nil
	}
	var ops []models.WalletOperation
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Where("id IN ?", unique).
		Find(&ops).Error; err != nil {
		return nil, err
	}
	for _, op := range ops {
		out[op.ID] = op
	}
	return out, nil
}

// resolveCanVerifyMapTx 在只读快照内批量判定哪些待核实扣款操作同时满足：
// 1. 恰好存在 1 条与操作参数完全一致的原始 delivery 扣款流水；
// 2. 尚无 wallet_delivery_settlements 结算凭据。
func resolveCanVerifyMapTx(tx *gorm.DB, candidates map[uint]models.WalletOperation) (map[uint]bool, error) {
	out := make(map[uint]bool, len(candidates))
	if len(candidates) == 0 {
		return out, nil
	}
	opIDs := make([]uint, 0, len(candidates))
	for id := range candidates {
		opIDs = append(opIDs, id)
	}

	var deliveryRows []struct {
		OperationID uint
		UserID      uint
		RefID       string
		DeltaCents  int64
	}
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Model(&models.CreditLedger{}).
		Select("operation_id, user_id, ref_id, delta_cents").
		Where("operation_id IN ? AND reason = ?", opIDs, "delivery").
		Find(&deliveryRows).Error; err != nil {
		return nil, err
	}
	totalCount := make(map[uint]int, len(candidates))
	matchCount := make(map[uint]int, len(candidates))
	for _, row := range deliveryRows {
		op, exists := candidates[row.OperationID]
		if !exists {
			continue
		}
		totalCount[row.OperationID]++
		if row.UserID == op.UserID && row.RefID == op.Ref && row.DeltaCents == op.Cents {
			matchCount[row.OperationID]++
		}
	}

	settled := make(map[uint]bool, len(candidates))
	var settledIDs []uint
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Model(&models.WalletDeliverySettlement{}).
		Where("operation_id IN ?", opIDs).
		Pluck("operation_id", &settledIDs).Error; err != nil {
		return nil, err
	}
	for _, id := range settledIDs {
		settled[id] = true
	}

	for id := range candidates {
		out[id] = totalCount[id] == 1 && matchCount[id] == 1 && !settled[id]
	}
	return out, nil
}

func dedupPositiveUints(ids []uint) []uint {
	if len(ids) == 0 {
		return nil
	}
	seen := make(map[uint]struct{}, len(ids))
	out := make([]uint, 0, len(ids))
	for _, id := range ids {
		if id == 0 {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

// GET /api/admin/transactions — 全站资金流水只读查询、全集汇总与严格服务端 can_verify 判定。
func (h *Handler) adminListTransactions(c *gin.Context) {
	admin, okAdmin := h.requireAdminSession(c)
	if !okAdmin {
		return
	}
	page, perPage, filter, err := parseAdminTransactionsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	isRoot := admin.IsSiteRoot()

	var (
		total      int64
		totalPages int
		summary    adminTransactionsSummaryDTO
		items      []adminTransactionItemDTO
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := buildAdminTransactionsQuery(tx, filter)

		var agg struct {
			Total        int64
			InflowCents  int64
			OutflowCents int64
			InflowCount  int64
			OutflowCount int64
		}
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, " +
					"COALESCE(SUM(CASE WHEN credit_ledgers.delta_cents > 0 THEN credit_ledgers.delta_cents ELSE 0 END), 0) AS inflow_cents, " +
					"COALESCE(SUM(CASE WHEN credit_ledgers.delta_cents < 0 THEN -credit_ledgers.delta_cents ELSE 0 END), 0) AS outflow_cents, " +
					"COALESCE(SUM(CASE WHEN credit_ledgers.delta_cents > 0 THEN 1 ELSE 0 END), 0) AS inflow_count, " +
					"COALESCE(SUM(CASE WHEN credit_ledgers.delta_cents < 0 THEN 1 ELSE 0 END), 0) AS outflow_count",
			).
			Scan(&agg).Error; err != nil {
			return err
		}
		total = agg.Total
		summary = adminTransactionsSummaryDTO{
			Total:        agg.Total,
			InflowCents:  agg.InflowCents,
			OutflowCents: agg.OutflowCents,
			NetCents:     agg.InflowCents - agg.OutflowCents,
			InflowCount:  agg.InflowCount,
			OutflowCount: agg.OutflowCount,
		}
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			items = []adminTransactionItemDTO{}
			return nil
		}

		var rows []models.CreditLedger
		if err := applyAdminTransactionsOrder(base.Session(&gorm.Session{}), filter.Sort, filter.Direction).
			Offset((page - 1) * perPage).
			Limit(perPage).
			Find(&rows).Error; err != nil {
			return err
		}

		userIDs := make([]uint, 0, len(rows)*2)
		orderIDs := make([]uint, 0, len(rows))
		opIDs := make([]uint, 0, len(rows))
		for _, r := range rows {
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

		verifyCandidates := make(map[uint]models.WalletOperation)
		if isRoot {
			for _, r := range rows {
				if _, userExists := emailByID[r.UserID]; !userExists {
					continue
				}
				op, found := opByID[r.OperationID]
				if isDeliveryCandidateForVerify(r, op, found) {
					verifyCandidates[op.ID] = op
				}
			}
		}
		canVerifyByOpID, err := resolveCanVerifyMapTx(tx, verifyCandidates)
		if err != nil {
			return err
		}

		items = make([]adminTransactionItemDTO, 0, len(rows))
		for _, r := range rows {
			op, opFound := opByID[r.OperationID]
			opStatus := ""
			if opFound {
				opStatus = op.Status
			}
			_, userExists := emailByID[r.UserID]
			canVerify := isRoot && userExists && isDeliveryCandidateForVerify(r, op, opFound) && canVerifyByOpID[r.OperationID]
			items = append(items, adminTransactionItemDTO{
				ID:              r.ID,
				CreatedAt:       r.CreatedAt,
				UserID:          r.UserID,
				UserEmail:       emailByID[r.UserID],
				Reason:          r.Reason,
				DeltaCents:      r.DeltaCents,
				DeltaCalls:      r.DeltaCalls,
				RefID:           r.RefID,
				OrderID:         uintPtrOrNil(r.OrderID),
				OrderNo:         orderNoByID[r.OrderID],
				OperationID:     uintPtrOrNil(r.OperationID),
				OperationStatus: opStatus,
				ActorID:         uintPtrOrNil(r.ActorID),
				ActorEmail:      emailByID[r.ActorID],
				Note:            r.Note,
				CanVerify:       canVerify,
			})
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, gin.H{
		"items":       items,
		"page":        page,
		"per_page":    perPage,
		"total":       total,
		"total_pages": totalPages,
		"summary":     summary,
	})
}

// GET /api/admin/transactions/:id — 单笔资金流水只读详情（排除 order_paid 与零金额纯次数行）。
func (h *Handler) adminGetTransaction(c *gin.Context) {
	admin, okAdmin := h.requireAdminSession(c)
	if !okAdmin {
		return
	}
	id, err := strconv.ParseUint(strings.TrimSpace(c.Param("id")), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	isRoot := admin.IsSiteRoot()

	var detail adminTransactionDetailDTO
	err = withReadView(h.DB, func(tx *gorm.DB) error {
		var row models.CreditLedger
		if err := tx.Session(&gorm.Session{NewDB: true}).
			Where("credit_ledgers.id = ? AND "+adminMoneyLedgerPredicate, id).
			First(&row).Error; err != nil {
			return err
		}

		userIDs := []uint{row.UserID}
		if row.ActorID > 0 {
			userIDs = append(userIDs, row.ActorID)
		}

		var (
			opDTO         *adminTransactionOperationDTO
			opModel       models.WalletOperation
			opFound       bool
			settlementDTO *adminTransactionSettlementDTO
			linkedOrder   *adminTransactionLinkedOrderDTO
		)

		if row.OperationID > 0 {
			opRes := tx.Session(&gorm.Session{NewDB: true}).Where("id = ?", row.OperationID).Limit(1).Find(&opModel)
			if opRes.Error != nil {
				return opRes.Error
			}
			if opRes.RowsAffected > 0 {
				opFound = true
				opDTO = &adminTransactionOperationDTO{
					ID:            opModel.ID,
					UserID:        opModel.UserID,
					Kind:          opModel.Kind,
					Ref:           opModel.Ref,
					Cents:         opModel.Cents,
					Calls:         opModel.Calls,
					Mode:          opModel.Mode,
					Partial:       opModel.Mode == "partial",
					Status:        opModel.Status,
					RefundedCents: opModel.RefundedCents,
					CreatedAt:     opModel.CreatedAt,
					UpdatedAt:     opModel.UpdatedAt,
				}
			}

			var ev models.WalletDeliverySettlement
			evRes := tx.Session(&gorm.Session{NewDB: true}).Where("operation_id = ?", row.OperationID).Limit(1).Find(&ev)
			if evRes.Error != nil {
				return evRes.Error
			}
			if evRes.RowsAffected > 0 {
				if ev.ActorID != nil && *ev.ActorID > 0 {
					userIDs = append(userIDs, *ev.ActorID)
				}
				settlementDTO = &adminTransactionSettlementDTO{
					ID:               ev.ID,
					OperationID:      ev.OperationID,
					UserID:           ev.UserID,
					OriginalLedgerID: ev.OriginalLedgerID,
					DueCents:         ev.DueCents,
					RefundCents:      ev.RefundCents,
					RefundLedgerID:   ev.RefundLedgerID,
					ActorID:          ev.ActorID,
					ActorKind:        ev.ActorKind,
					Reason:           ev.Reason,
					SettledAt:        ev.SettledAt,
				}
			}
		}

		orderNo := ""
		if row.OrderID > 0 {
			var ord models.Order
			ordRes := tx.Session(&gorm.Session{NewDB: true}).
				Select("id", "order_no", "kind", "status", "provider", "amount_cents").
				Where("id = ?", row.OrderID).
				Limit(1).
				Find(&ord)
			if ordRes.Error != nil {
				return ordRes.Error
			}
			if ordRes.RowsAffected > 0 {
				orderNo = ord.OrderNo
				linkedOrder = &adminTransactionLinkedOrderDTO{
					ID:          ord.ID,
					OrderNo:     ord.OrderNo,
					Kind:        ord.Kind,
					Status:      ord.Status,
					Provider:    ord.Provider,
					AmountCents: ord.AmountCents,
				}
			}
		}

		emailByID, err := batchEmailsByUserIDsTx(tx, userIDs)
		if err != nil {
			return err
		}
		if settlementDTO != nil && settlementDTO.ActorID != nil {
			settlementDTO.ActorEmail = emailByID[*settlementDTO.ActorID]
		}

		canVerify := false
		_, userExists := emailByID[row.UserID]
		if isRoot && userExists && isDeliveryCandidateForVerify(row, opModel, opFound) {
			verifyMap, err := resolveCanVerifyMapTx(tx, map[uint]models.WalletOperation{opModel.ID: opModel})
			if err != nil {
				return err
			}
			canVerify = verifyMap[opModel.ID]
		}

		opStatus := ""
		if opFound {
			opStatus = opModel.Status
		}
		detail = adminTransactionDetailDTO{
			Transaction: adminTransactionItemDTO{
				ID:              row.ID,
				CreatedAt:       row.CreatedAt,
				UserID:          row.UserID,
				UserEmail:       emailByID[row.UserID],
				Reason:          row.Reason,
				DeltaCents:      row.DeltaCents,
				DeltaCalls:      row.DeltaCalls,
				RefID:           row.RefID,
				OrderID:         uintPtrOrNil(row.OrderID),
				OrderNo:         orderNo,
				OperationID:     uintPtrOrNil(row.OperationID),
				OperationStatus: opStatus,
				ActorID:         uintPtrOrNil(row.ActorID),
				ActorEmail:      emailByID[row.ActorID],
				Note:            row.Note,
				CanVerify:       canVerify,
			},
			Operation:   opDTO,
			Settlement:  settlementDTO,
			LinkedOrder: linkedOrder,
			CanVerify:   canVerify,
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "transaction not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, detail)
}
