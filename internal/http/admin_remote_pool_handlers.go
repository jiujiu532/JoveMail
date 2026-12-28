package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/remotepool"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type adminRemotePoolDTO struct {
	ID        uint      `json:"id"`
	Family    string    `json:"family"`
	Name      string    `json:"name"`
	Enabled   bool      `json:"enabled"`
	Note      string    `json:"note,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

type adminRemoteInventoryItem struct {
	ID               uint       `json:"id"`
	PoolID           uint       `json:"pool_id"`
	Family           string     `json:"family"`
	ProviderKind     string     `json:"provider_kind"`
	Address          string     `json:"address"`
	DisplayName      string     `json:"display_name"`
	Status           string     `json:"status"`
	InventoryStatus  string     `json:"inventory_status"`
	AccessMode       string     `json:"access_mode"`
	AccessGeneration uint       `json:"access_generation"`
	ReadRevision     string     `json:"read_revision,omitempty"`
	HasSecret        bool       `json:"has_secret"`
	LastSyncAt       *time.Time `json:"last_sync_at,omitempty"`
	LastError        string     `json:"last_error,omitempty"`
	AssigneeUserID   *uint      `json:"assignee_user_id,omitempty"`
	AssignmentID     *uint      `json:"assignment_id,omitempty"`
	AssignmentStatus string     `json:"assignment_status,omitempty"`
	AssignedAt       *time.Time `json:"assigned_at,omitempty"`
	ExpiresAt        *time.Time `json:"expires_at,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
	UpdatedAt        time.Time  `json:"updated_at"`
}

type adminRemotePoolCreateRequest struct {
	Family  string `json:"family"`
	Name    string `json:"name"`
	Note    string `json:"note"`
	Enabled *bool  `json:"enabled"`
}

type adminRemoteInventoryImportRequest struct {
	PoolID       uint   `json:"pool_id"`
	ProviderKind string `json:"provider_kind"`
	Address      string `json:"address"`
	DisplayName  string `json:"display_name"`
	Note         string `json:"note"`
	Secret       string `json:"secret"`
	SecretKind   string `json:"secret_kind"`
	Scopes       string `json:"scopes"`
	ClientID     string `json:"client_id"`
	Resource     string `json:"resource"`
}

type adminRemoteInventoryAssignRequest struct {
	UserID uint `json:"user_id"`
}

type adminRemoteInventoryEndLeaseRequest struct {
	AccessGeneration uint   `json:"access_generation"`
	Reason           string `json:"reason"`
}

func toAdminRemotePoolDTO(row models.RemotePool) adminRemotePoolDTO {
	return adminRemotePoolDTO{
		ID:        row.ID,
		Family:    row.Family,
		Name:      row.Name,
		Enabled:   row.Enabled,
		Note:      row.Note,
		CreatedAt: row.CreatedAt,
		UpdatedAt: row.UpdatedAt,
	}
}

func toAdminRemoteInventoryItem(row models.RemoteConnection, assignment *models.RemotePoolAssignment) adminRemoteInventoryItem {
	item := adminRemoteInventoryItem{
		ID:               row.ID,
		ProviderKind:     row.ProviderKind,
		Address:          row.Address,
		DisplayName:      row.DisplayName,
		Status:           row.Status,
		InventoryStatus:  row.InventoryStatus,
		AccessMode:       row.NormalizedAccessMode(),
		AccessGeneration: row.AccessGeneration,
		ReadRevision:     remotepool.ReadRevision(row),
		HasSecret:        strings.TrimSpace(row.SecretCipher) != "",
		LastSyncAt:       row.LastSyncAt,
		LastError:        remotesync.PublicErrorTextOf(row.LastError),
		CreatedAt:        row.CreatedAt,
		UpdatedAt:        row.UpdatedAt,
	}
	if row.PoolID != nil {
		item.PoolID = *row.PoolID
	}
	if row.Pool != nil && row.Pool.Family != "" {
		item.Family = row.Pool.Family
	} else {
		item.Family = models.RemoteProviderFamily(row.ProviderKind)
	}
	if assignment != nil {
		userID := assignment.UserID
		assignmentID := assignment.ID
		assignedAt := assignment.AssignedAt
		item.AssigneeUserID = &userID
		item.AssignmentID = &assignmentID
		item.AssignmentStatus = assignment.Status
		item.AssignedAt = &assignedAt
		item.ExpiresAt = assignment.ExpiresAt
	}
	return item
}

func (h *Handler) poolService() *remotepool.Service {
	return remotepool.NewService(h.DB)
}

func (h *Handler) listAdminRemotePools(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	query := h.DB.Model(&models.RemotePool{})
	if family := strings.TrimSpace(c.Query("family")); family != "" {
		if !models.IsRemoteFamily(family) {
			fail(c, http.StatusBadRequest, "unknown remote family")
			return
		}
		query = query.Where("family = ?", family)
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var rows []models.RemotePool
	if err := query.Order("id desc").Offset((page - 1) * perPage).Limit(perPage).Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	items := make([]adminRemotePoolDTO, 0, len(rows))
	for _, row := range rows {
		items = append(items, toAdminRemotePoolDTO(row))
	}
	ok(c, paginatedResponse[adminRemotePoolDTO]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) createAdminRemotePool(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	var req adminRemotePoolCreateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	family := strings.TrimSpace(req.Family)
	if !models.IsRemoteFamily(family) {
		fail(c, http.StatusBadRequest, "family is required")
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		fail(c, http.StatusBadRequest, "name is required")
		return
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	row := models.RemotePool{
		Family:  family,
		Name:    name,
		Enabled: enabled,
		Note:    models.ClampRemoteNote(req.Note),
	}
	if err := h.DB.Create(&row).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	h.audit("remote_pool.create", actor(c), fmt.Sprintf("%d", row.ID), family)
	created(c, toAdminRemotePoolDTO(row))
}

func (h *Handler) listAdminRemoteInventory(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	query := h.DB.Model(&models.RemoteConnection{}).
		Where("access_mode = ?", models.RemoteAccessModePool).
		Preload("Pool")
	if poolIDRaw := strings.TrimSpace(c.Query("pool_id")); poolIDRaw != "" {
		poolID, err := auth.ParseUintID(poolIDRaw)
		if err != nil {
			fail(c, http.StatusBadRequest, "invalid pool_id")
			return
		}
		query = query.Where("pool_id = ?", poolID)
	}
	if family := strings.TrimSpace(c.Query("family")); family != "" {
		if !models.IsRemoteFamily(family) {
			fail(c, http.StatusBadRequest, "unknown remote family")
			return
		}
		kinds := models.ProviderKindsForFamily(family)
		if len(kinds) == 0 {
			fail(c, http.StatusBadRequest, "unknown remote family")
			return
		}
		query = query.Where("provider_kind IN ?", kinds)
	}
	if status := strings.TrimSpace(c.Query("inventory_status")); status != "" {
		query = query.Where("inventory_status = ?", status)
	}
	if userIDRaw := strings.TrimSpace(c.Query("user_id")); userIDRaw != "" {
		userID, err := auth.ParseUintID(userIDRaw)
		if err != nil {
			fail(c, http.StatusBadRequest, "invalid user_id")
			return
		}
		query = query.Where("id IN (?)", models.ScopeActivePoolAssignments(h.DB, time.Now()).Select("remote_connection_id").Where("user_id = ?", userID))
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var rows []models.RemoteConnection
	if err := query.Order("id desc").Offset((page - 1) * perPage).Limit(perPage).Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	assignments := loadActiveAssignmentsByConnection(h.DB, rows)
	items := make([]adminRemoteInventoryItem, 0, len(rows))
	for _, row := range rows {
		items = append(items, toAdminRemoteInventoryItem(row, assignments[row.ID]))
	}
	ok(c, paginatedResponse[adminRemoteInventoryItem]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) importAdminRemoteInventory(c *gin.Context) {
	admin, okSession := h.requireAdminSession(c)
	if !okSession {
		return
	}
	var req adminRemoteInventoryImportRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if req.PoolID == 0 {
		fail(c, http.StatusBadRequest, "pool_id is required")
		return
	}
	var pool models.RemotePool
	if err := h.DB.First(&pool, "id = ?", req.PoolID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "not_found")
			return
		}
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	kind := strings.TrimSpace(req.ProviderKind)
	address := strings.ToLower(strings.TrimSpace(req.Address))
	secretValue := strings.TrimSpace(req.Secret)
	if kind == "" || address == "" || secretValue == "" {
		fail(c, http.StatusBadRequest, "provider_kind, address and secret are required")
		return
	}
	if !models.IsRemoteProviderKind(kind) {
		fail(c, http.StatusBadRequest, "unsupported provider_kind")
		return
	}
	if models.RemoteProviderFamily(kind) != pool.Family {
		fail(c, http.StatusBadRequest, "provider_kind does not belong to pool family")
		return
	}
	clientID := strings.TrimSpace(req.ClientID)
	if kind == "microsoft_graph" || kind == "microsoft_imap" {
		if clientID == "" {
			clientID = h.defaultMicrosoftOAuthClientID()
		}
	}
	secretKind := strings.TrimSpace(req.SecretKind)
	if secretKind == "" {
		if kind == "microsoft_graph" || kind == "microsoft_imap" {
			secretKind = "oauth_refresh" //nolint:gosec // G101: 凭据类型枚举值，非硬编码密钥
		} else {
			secretKind = "app_password"
		}
	}
	secretCipher, err := h.sealSecret(secretValue)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to seal credentials")
		return
	}
	// 跨 pool 软校验：同地址已进入任何号池库存则拒绝，避免双份拉取同一 provider 邮箱。
	// 本 admin 自己的行仍落到下方 unique 冲突 → 400 的既有语义。
	var crossPool int64
	if err := h.DB.Model(&models.RemoteConnection{}).
		Where("access_mode = ? AND address = ? AND owner_id <> ?", models.RemoteAccessModePool, address, admin.ID).
		Count(&crossPool).Error; err != nil {
		fail(c, http.StatusInternalServerError, "internal server error")
		return
	}
	if crossPool > 0 {
		fail(c, http.StatusConflict, "address already imported in another pool")
		return
	}
	poolID := pool.ID
	row := models.RemoteConnection{
		OwnerID:          admin.ID,
		AccessMode:       models.RemoteAccessModePool,
		PoolID:           &poolID,
		InventoryStatus:  models.RemotePoolInventoryAvailable,
		ProviderKind:     kind,
		Address:          address,
		DisplayName:      strings.TrimSpace(req.DisplayName),
		Note:             models.ClampRemoteNote(req.Note),
		Status:           "initial",
		SecretCipher:     secretCipher,
		SecretKind:       secretKind,
		ScopesJSON:       strings.TrimSpace(req.Scopes),
		ClientID:         clientID,
		Resource:         strings.TrimSpace(req.Resource),
		AccessGeneration: 0,
	}
	if err := h.DB.Create(&row).Error; err != nil {
		if isUniqueViolation(err) {
			fail(c, http.StatusBadRequest, "connection address already exists")
			return
		}
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	row.Pool = &pool
	h.audit("remote_inventory.import", actor(c), fmt.Sprintf("%d", row.ID), pool.Family)
	created(c, toAdminRemoteInventoryItem(row, nil))
}

func (h *Handler) assignAdminRemoteInventory(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	conn, okConn := h.loadAdminPoolConnection(c)
	if !okConn {
		return
	}
	var req adminRemoteInventoryAssignRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if req.UserID == 0 {
		fail(c, http.StatusBadRequest, "user_id is required")
		return
	}
	var user models.User
	if err := h.DB.First(&user, "id = ? AND enabled = ?", req.UserID, true).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "user not found")
			return
		}
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return
	}
	if conn.PoolID == nil {
		fail(c, http.StatusNotFound, "not_found")
		return
	}
	_, families, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to load lease settings")
		return
	}
	lease := poolLeaseDuration(families, models.RemoteProviderFamily(conn.ProviderKind))
	if lease <= 0 {
		fail(c, http.StatusConflict, "fixed lease duration is not configured")
		return
	}
	assignment, err := h.poolService().Assign(*conn.PoolID, conn.ID, user.ID, lease)
	if err != nil {
		failAdminPoolError(c, err)
		return
	}
	h.audit("remote_inventory.assign", actor(c), fmt.Sprintf("%d", conn.ID), fmt.Sprintf("user_id=%d assignment_id=%d", user.ID, assignment.ID))
	ok(c, toAdminRemoteInventoryItem(*reloadAdminPoolConnection(h.DB, conn.ID), assignment))
}

func (h *Handler) returnAdminRemoteInventory(c *gin.Context) {
	h.endAdminRemoteInventoryLease(c, models.RemoteAssignmentStatusReturned)
}

func (h *Handler) revokeAdminRemoteInventory(c *gin.Context) {
	h.endAdminRemoteInventoryLease(c, models.RemoteAssignmentStatusRevoked)
}

func (h *Handler) endAdminRemoteInventoryLease(c *gin.Context, status string) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	conn, okConn := h.loadAdminPoolConnection(c)
	if !okConn {
		return
	}
	var req adminRemoteInventoryEndLeaseRequest
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil || decoder.Decode(new(any)) != io.EOF || req.AccessGeneration == 0 {
		fail(c, http.StatusBadRequest, "a positive access_generation is required")
		return
	}
	assignmentID, err := h.poolService().EndLease(conn.ID, req.AccessGeneration, status, req.Reason)
	if err != nil {
		failAdminPoolError(c, err)
		return
	}
	event := "remote_inventory.return"
	if status == models.RemoteAssignmentStatusRevoked {
		event = "remote_inventory.revoke"
	}
	h.audit(event, actor(c), fmt.Sprintf("%d", conn.ID), fmt.Sprintf("assignment_id=%d", assignmentID))
	ok(c, toAdminRemoteInventoryItem(*reloadAdminPoolConnection(h.DB, conn.ID), nil))
}

func (h *Handler) releaseAdminRemoteInventory(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	conn, okConn := h.loadAdminPoolConnection(c)
	if !okConn {
		return
	}
	// 普通放行与核实中断分开。原恢复请求重放时，绝不能顺便放行刚隔离的库存。
	var request struct {
		Generation       *uint           `json:"access_generation"`
		ReadRevision     json.RawMessage `json:"read_revision"`
		ConfirmedStopped json.RawMessage `json:"confirmed_stopped"`
	}
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil || decoder.Decode(new(any)) != io.EOF || request.Generation == nil {
		fail(c, http.StatusBadRequest, "a non-negative access_generation is required")
		return
	}
	generation := *request.Generation
	// 只要出现恢复字段（即使为 null 或 false），就不能按普通放行处理。
	if request.ReadRevision != nil || request.ConfirmedStopped != nil {
		var revision string
		if generation == 0 || string(request.ConfirmedStopped) != "true" || json.Unmarshal(request.ReadRevision, &revision) != nil || revision == "" {
			fail(c, http.StatusBadRequest, "confirm stopped read and specify its revision and generation")
			return
		}
		if err := h.poolService().RecoverInterruptedRead(conn.ID, generation, revision); err != nil {
			failAdminPoolError(c, err)
			return
		}
		h.audit("remote_inventory.recover_read", actor(c), fmt.Sprintf("%d", conn.ID), fmt.Sprintf("generation=%d", generation))
		row := reloadAdminPoolConnection(h.DB, conn.ID)
		active := loadActiveAssignmentsByConnection(h.DB, []models.RemoteConnection{*row})
		ok(c, toAdminRemoteInventoryItem(*row, active[row.ID]))
		return
	}
	if err := h.poolService().ReleaseQuarantine(conn.ID, generation); err != nil {
		failAdminPoolError(c, err)
		return
	}
	h.audit("remote_inventory.release", actor(c), fmt.Sprintf("%d", conn.ID), fmt.Sprintf("generation=%d", generation))
	ok(c, toAdminRemoteInventoryItem(*reloadAdminPoolConnection(h.DB, conn.ID), nil))
}

func (h *Handler) loadAdminPoolConnection(c *gin.Context) (*models.RemoteConnection, bool) {
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return nil, false
	}
	var conn models.RemoteConnection
	if err := h.DB.Preload("Pool").First(&conn, "id = ? AND access_mode = ?", id, models.RemoteAccessModePool).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "not_found")
			return nil, false
		}
		fail(c, http.StatusInternalServerError, "failed to process remote inventory")
		return nil, false
	}
	return &conn, true
}

func reloadAdminPoolConnection(db *gorm.DB, id uint) *models.RemoteConnection {
	var conn models.RemoteConnection
	if err := db.Preload("Pool").First(&conn, id).Error; err != nil {
		return &models.RemoteConnection{ID: id, AccessMode: models.RemoteAccessModePool}
	}
	return &conn
}

func loadActiveAssignmentsByConnection(db *gorm.DB, rows []models.RemoteConnection) map[uint]*models.RemotePoolAssignment {
	out := make(map[uint]*models.RemotePoolAssignment, len(rows))
	if len(rows) == 0 {
		return out
	}
	ids := make([]uint, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.ID)
	}
	var assignments []models.RemotePoolAssignment
	if err := models.ScopeActivePoolAssignments(db, time.Now()).Where("remote_connection_id IN ?", ids).
		Find(&assignments).Error; err != nil {
		return out
	}
	for i := range assignments {
		item := assignments[i]
		out[item.RemoteConnectionID] = &item
	}
	return out
}

func failAdminPoolError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, gorm.ErrRecordNotFound), errors.Is(err, remotepool.ErrAssignmentNotFound):
		fail(c, http.StatusNotFound, "not_found")
	case errors.Is(err, remotepool.ErrInvalidAssignment):
		fail(c, http.StatusBadRequest, "invalid pool assignment")
	case errors.Is(err, remotepool.ErrGenerationChanged):
		fail(c, http.StatusConflict, "lease generation changed")
	case errors.Is(err, remotepool.ErrPoolUnavailable):
		fail(c, http.StatusConflict, "pool is unavailable")
	case errors.Is(err, remotepool.ErrConnectionBusy):
		fail(c, http.StatusConflict, "connection is already assigned")
	case errors.Is(err, remotepool.ErrQuarantineNotClean):
		fail(c, http.StatusConflict, "quarantine cannot be released until leftover messages, attachments, and live claims are cleaned")
	default:
		slog.Error("admin pool operation failed", "error", remotesync.PublicErrorMessage(err), "request_id", requestID(c))
		fail(c, http.StatusInternalServerError, "internal server error")
	}
}
