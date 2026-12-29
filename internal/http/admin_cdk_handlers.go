package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/cdk"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const cdkBatchMaxItems = 50

type adminCDKCreateRequest struct {
	Type              string          `json:"type"`
	Payload           json.RawMessage `json:"payload"`
	MaxUses           *int            `json:"max_uses"`
	ExpiresAt         string          `json:"expires_at"`
	Batch             string          `json:"batch"`
	Count             *int            `json:"count"`
	ExpectedBenefitID *uint           `json:"expected_benefit_id"`
}

type adminCDKDTO struct {
	ID          uint       `json:"id"`
	Prefix      string     `json:"prefix"`
	Type        string     `json:"type"`
	Status      string     `json:"status"`
	RedeemCount int        `json:"redeem_count"`
	MaxUses     int        `json:"max_uses"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	Batch       string     `json:"batch,omitempty"`
	IssueSpecID *uint      `json:"issue_spec_id,omitempty"`
	BenefitID   *uint      `json:"benefit_id,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
}

type adminCDKCreatedDTO struct {
	adminCDKDTO
	Code string `json:"code"`
}

func (h *Handler) createAdminCDKs(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	var input adminCDKCreateRequest
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.MaxUses == nil || *input.MaxUses < 1 {
		fail(c, http.StatusBadRequest, "max_uses must be at least 1")
		return
	}
	count := 1
	if input.Count != nil {
		count = *input.Count
	}
	if count < 1 || count > cdkBatchMaxItems {
		fail(c, http.StatusBadRequest, "count must be between 1 and 50")
		return
	}
	expiresAt, err := parseAPIKeyExpiresAt(input.ExpiresAt)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	createdBy := admin.ID
	issuedBatch, _, err := cdk.IssueBatch(h.DB, cdk.BatchIssueSpec{
		Type:              input.Type,
		Payload:           input.Payload,
		MaxUses:           *input.MaxUses,
		Count:             count,
		ExpiresAt:         expiresAt,
		Batch:             input.Batch,
		CreatedBy:         &createdBy,
		ExpectedBenefitID: input.ExpectedBenefitID,
		Now:               h.now(),
	})
	if err != nil {
		if errors.Is(err, cdk.ErrBenefitChanged) {
			failWithCode(c, http.StatusConflict, ErrorCodeVersionConflict, err.Error())
			return
		}
		fail(c, cdkIssueStatus(err), err.Error())
		return
	}
	items := make([]adminCDKCreatedDTO, 0, len(issuedBatch))
	for _, issued := range issuedBatch {
		h.audit("cdk.create", admin.Email, issued.Row.CodePrefix, "")
		items = append(items, adminCDKCreatedDTO{
			adminCDKDTO: adminCDKToDTO(issued.Row),
			Code:        issued.Plain,
		})
	}
	created(c, gin.H{"items": items})
}

func (h *Handler) listAdminCDKs(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 50)
	query := h.DB.Model(&models.CDK{})
	if codeType := strings.ToLower(strings.TrimSpace(c.Query("type"))); codeType != "" {
		query = query.Where("code_type = ?", codeType)
	}
	if status := strings.ToLower(strings.TrimSpace(c.Query("status"))); status != "" {
		query = query.Where("status = ?", status)
	}
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var rows []models.CDK
	if err := query.Order("created_at desc").
		Limit(perPage).
		Offset((page - 1) * perPage).
		Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]adminCDKDTO, 0, len(rows))
	for _, row := range rows {
		items = append(items, adminCDKToDTO(row))
	}
	ok(c, paginatedResponse[adminCDKDTO]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) voidAdminCDK(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "not_found")
		return
	}
	row, err := cdk.Void(h.DB, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "not_found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("cdk.void", admin.Email, row.CodePrefix, "")
	ok(c, adminCDKToDTO(*row))
}

func adminCDKToDTO(row models.CDK) adminCDKDTO {
	return adminCDKDTO{
		ID:          row.ID,
		Prefix:      row.CodePrefix,
		Type:        row.CodeType,
		Status:      row.Status,
		RedeemCount: row.RedeemCount,
		MaxUses:     row.MaxUses,
		ExpiresAt:   row.ExpiresAt,
		Batch:       row.Batch,
		IssueSpecID: row.IssueSpecID,
		BenefitID:   row.BenefitID,
		CreatedAt:   row.CreatedAt,
	}
}

func cdkIssueStatus(err error) int {
	if err == nil {
		return http.StatusCreated
	}
	if errors.Is(err, cdk.ErrBenefitChanged) {
		return http.StatusConflict
	}
	if errors.Is(err, cdk.ErrFreePlanNotAllowed) {
		return http.StatusBadRequest
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "must"),
		strings.Contains(msg, "required"),
		strings.Contains(msg, "invalid"),
		strings.Contains(msg, "unknown"),
		strings.Contains(msg, "not found"):
		return http.StatusBadRequest
	default:
		return http.StatusInternalServerError
	}
}
