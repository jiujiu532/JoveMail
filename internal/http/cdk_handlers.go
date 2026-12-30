package httpapi

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/cdk"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const cdkRedemptionQueryMaxRunes = 120

type cdkRedeemRequest struct {
	Code string `json:"code"`
}

type cdkRedemptionDTO struct {
	ID         uint   `json:"id"`
	CodePrefix string `json:"code_prefix"`
	CodeType   string `json:"code_type"`
	CreatedAt  string `json:"created_at"`
}

// cdkRedemptionSummaryDTO 统计当前用户全部兑换记录汇总（不受 q/type 筛选影响）。
type cdkRedemptionSummaryDTO struct {
	Total        int64 `json:"total"`
	BalanceCount int64 `json:"balance_count"`
	PlanCount    int64 `json:"plan_count"`
}

type cdkRedemptionListResponse struct {
	paginatedResponse[cdkRedemptionDTO]
	Summary cdkRedemptionSummaryDTO `json:"summary"`
}

func (h *Handler) redeemCDK(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input cdkRedeemRequest
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	code := strings.TrimSpace(input.Code)
	if code == "" {
		fail(c, http.StatusBadRequest, "code is required")
		return
	}
	row, err := cdk.RedeemAt(h.dbWithCalendar(), user.ID, code, h.now())
	if err != nil {
		failCDKRedeem(c, err)
		return
	}
	h.audit("cdk.redeem", user.Email, row.CodePrefix, "")
	ok(c, cdkRedemptionToDTO(*row))
}

func (h *Handler) listCDKRedemptions(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	page := parsePage(c.Query("page"))
	perPage, err := parseStrictPerPage(c.Query("per_page"), 20, consoleMaxPerPage)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	createdFrom, createdBefore, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), personalTimeRangeDatasetSpec)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	codeType := strings.ToLower(strings.TrimSpace(c.Query("type")))
	switch codeType {
	case "", "all", models.CDKTypeBalance, models.CDKTypePlan:
	default:
		fail(c, http.StatusBadRequest, "invalid type")
		return
	}

	search := strings.TrimSpace(c.Query("q"))
	if runes := []rune(search); len(runes) > cdkRedemptionQueryMaxRunes {
		search = string(runes[:cdkRedemptionQueryMaxRunes])
	}

	summary, err := h.cdkRedemptionSummaryForUser(user.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	query := h.DB.Model(&models.CDKRedemption{}).Where("user_id = ?", user.ID)
	if codeType != "" && codeType != "all" {
		query = query.Where("code_type = ?", codeType)
	}
	if search != "" {
		query = query.Where("LOWER(code_prefix) LIKE ?"+likeEscapeClause, likeContainsLiteral(strings.ToLower(search)))
	}
	query = applyConsoleTimeRange(query, "created_at", createdFrom, createdBefore)

	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var rows []models.CDKRedemption
	if err := query.Order("created_at desc, id desc").
		Limit(perPage).
		Offset((page - 1) * perPage).
		Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]cdkRedemptionDTO, 0, len(rows))
	for _, row := range rows {
		items = append(items, cdkRedemptionToDTO(row))
	}
	ok(c, cdkRedemptionListResponse{
		paginatedResponse: paginatedResponse[cdkRedemptionDTO]{
			Items:      items,
			Page:       page,
			PerPage:    perPage,
			Total:      total,
			TotalPages: totalPages,
		},
		Summary: summary,
	})
}

func (h *Handler) cdkRedemptionSummaryForUser(userID uint) (cdkRedemptionSummaryDTO, error) {
	var summary cdkRedemptionSummaryDTO
	err := h.DB.Model(&models.CDKRedemption{}).
		Where("user_id = ?", userID).
		Select(
			"COUNT(*) AS total, "+
				"COALESCE(SUM(CASE WHEN code_type = ? THEN 1 ELSE 0 END), 0) AS balance_count, "+
				"COALESCE(SUM(CASE WHEN code_type = ? THEN 1 ELSE 0 END), 0) AS plan_count",
			models.CDKTypeBalance, models.CDKTypePlan,
		).
		Scan(&summary).Error
	if err != nil {
		return cdkRedemptionSummaryDTO{}, err
	}
	return summary, nil
}

func cdkRedemptionToDTO(row models.CDKRedemption) cdkRedemptionDTO {
	return cdkRedemptionDTO{
		ID:         row.ID,
		CodePrefix: row.CodePrefix,
		CodeType:   row.CodeType,
		CreatedAt:  row.CreatedAt.UTC().Format(time.RFC3339),
	}
}

func failCDKRedeem(c *gin.Context, err error) {
	switch {
	case errors.Is(err, cdk.ErrAlreadyRedeemed):
		fail(c, http.StatusConflict, cdk.ErrAlreadyRedeemed.Error())
	case errors.Is(err, cdk.ErrFullyRedeemed):
		fail(c, http.StatusConflict, cdk.ErrFullyRedeemed.Error())
	case errors.Is(err, cdk.ErrInvalid):
		fail(c, http.StatusBadRequest, cdk.ErrInvalid.Error())
	default:
		fail(c, http.StatusInternalServerError, err.Error())
	}
}
