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

type cdkRedeemRequest struct {
	Code string `json:"code"`
}

type cdkRedemptionDTO struct {
	ID         uint   `json:"id"`
	CodePrefix string `json:"code_prefix"`
	CodeType   string `json:"code_type"`
	CreatedAt  string `json:"created_at"`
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
	row, err := cdk.Redeem(h.DB, user.ID, code)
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
	perPage := parseLimit(c.Query("per_page"), 20, 50)
	query := h.DB.Model(&models.CDKRedemption{}).Where("user_id = ?", user.ID)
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
	if err := query.Order("created_at desc").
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
	ok(c, paginatedResponse[cdkRedemptionDTO]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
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
