package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	autoAuthDefaultConcurrency = 5
	autoAuthMaxConcurrency     = 20
	autoAuthMaxItems           = models.RemoteBatchMaxItems // 50
)

// autoAuthItemOutcome distinguishes success / failure / not-claimed (skipped/stop).
type autoAuthItemOutcome int

const (
	autoAuthItemSkipped autoAuthItemOutcome = iota
	autoAuthItemSucceeded
	autoAuthItemFailed
)

type createRemoteAutoAuthJobRequest struct {
	Items       []remoteAutoAuthItemInput `json:"items"`
	Concurrency int                       `json:"concurrency"`
}

type remoteAutoAuthItemInput struct {
	Email           string `json:"email"`
	MailboxPassword string `json:"mailbox_password"`
	// Password is accepted as a legacy alias of mailbox_password (not documented).
	Password string `json:"password"`
	ClientID string `json:"client_id"`
	ProxyURL string `json:"proxy_url"`
}

// remoteAutoAuthItemDTO never includes password / cipher / proxy password.
type remoteAutoAuthItemDTO struct {
	ID                 uint   `json:"id"`
	JobID              uint   `json:"job_id"`
	OwnerID            uint   `json:"owner_id"`
	Email              string `json:"email"`
	ClientID           string `json:"client_id,omitempty"`
	Status             string `json:"status"`
	PublicError        string `json:"public_error,omitempty"`
	RemoteConnectionID *uint  `json:"remote_connection_id,omitempty"`
	ProxyURLSet        bool   `json:"proxy_url_set"`
	CreatedAt          any    `json:"created_at"`
	UpdatedAt          any    `json:"updated_at"`
}

type remoteAutoAuthJobDTO struct {
	ID            uint                    `json:"id"`
	OwnerID       uint                    `json:"owner_id"`
	Family        string                  `json:"family"`
	Status        string                  `json:"status"`
	Total         int                     `json:"total"`
	Succeeded     int                     `json:"succeeded"`
	Failed        int                     `json:"failed"`
	Concurrency   int                     `json:"concurrency"`
	StopRequested bool                    `json:"stop_requested"`
	StartedAt     any                     `json:"started_at,omitempty"`
	FinishedAt    any                     `json:"finished_at,omitempty"`
	CreatedAt     any                     `json:"created_at"`
	UpdatedAt     any                     `json:"updated_at"`
	Items         []remoteAutoAuthItemDTO `json:"items,omitempty"`
}

func (h *Handler) defaultMicrosoftOAuthClientID() string {
	id := strings.TrimSpace(h.Config.MicrosoftOAuthClientID)
	if id == "" {
		return config.DefaultMicrosoftOAuthClientID
	}
	return id
}

func (h *Handler) defaultMicrosoftOAuthRedirectURI() string {
	uri := strings.TrimSpace(h.Config.MicrosoftOAuthRedirectURI)
	if uri == "" {
		return config.DefaultMicrosoftOAuthRedirectURI
	}
	return uri
}

func toRemoteAutoAuthItemDTO(row models.RemoteAutoAuthItem) remoteAutoAuthItemDTO {
	return remoteAutoAuthItemDTO{
		ID:                 row.ID,
		JobID:              row.JobID,
		OwnerID:            row.OwnerID,
		Email:              row.Email,
		ClientID:           row.ClientID,
		Status:             row.Status,
		PublicError:        row.PublicError,
		RemoteConnectionID: row.RemoteConnectionID,
		ProxyURLSet:        strings.TrimSpace(row.ProxyURLCipher) != "",
		CreatedAt:          row.CreatedAt,
		UpdatedAt:          row.UpdatedAt,
	}
}

func toRemoteAutoAuthJobDTO(job models.RemoteAutoAuthJob, items []models.RemoteAutoAuthItem) remoteAutoAuthJobDTO {
	dto := remoteAutoAuthJobDTO{
		ID:            job.ID,
		OwnerID:       job.OwnerID,
		Family:        job.Family,
		Status:        job.Status,
		Total:         job.Total,
		Succeeded:     job.Succeeded,
		Failed:        job.Failed,
		Concurrency:   job.Concurrency,
		StopRequested: job.StopRequested,
		StartedAt:     job.StartedAt,
		FinishedAt:    job.FinishedAt,
		CreatedAt:     job.CreatedAt,
		UpdatedAt:     job.UpdatedAt,
	}
	if len(items) > 0 {
		dto.Items = make([]remoteAutoAuthItemDTO, 0, len(items))
		for _, item := range items {
			dto.Items = append(dto.Items, toRemoteAutoAuthItemDTO(item))
		}
	}
	return dto
}

func requireOutlookFamilyQuery(c *gin.Context) (string, bool) {
	family, ok := requireRemoteFamilyQuery(c)
	if !ok {
		return "", false
	}
	if family != models.RemoteFamilyOutlook {
		fail(c, http.StatusBadRequest, "family must be outlook for auto-auth jobs")
		return "", false
	}
	return family, true
}

func (h *Handler) loadOwnedAutoAuthJob(ownerID, jobID uint, family string) (*models.RemoteAutoAuthJob, error) {
	var job models.RemoteAutoAuthJob
	err := h.DB.Where("id = ? AND owner_id = ? AND family = ?", jobID, ownerID, family).First(&job).Error
	if err != nil {
		return nil, err
	}
	return &job, nil
}

func parseAutoAuthJobID(c *gin.Context) (uint, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "auto-auth job not found")
		return 0, false
	}
	return uint(id), true
}

// createRemoteAutoAuthJob enqueues Outlook password→refresh_token extraction (session only).
func (h *Handler) createRemoteAutoAuthJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireOutlookFamilyQuery(c)
	if !okFamily {
		return
	}
	if !h.requireRemoteFamilyBindEnabled(c, family) {
		return
	}
	var req createRemoteAutoAuthJobRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid request body")
		return
	}
	if len(req.Items) == 0 {
		fail(c, http.StatusBadRequest, "items required")
		return
	}
	if len(req.Items) > autoAuthMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("items exceed max batch size of %d", autoAuthMaxItems))
		return
	}
	concurrency := req.Concurrency
	if concurrency <= 0 {
		concurrency = autoAuthDefaultConcurrency
	}
	if concurrency > autoAuthMaxConcurrency {
		concurrency = autoAuthMaxConcurrency
	}

	defaultClientID := h.defaultMicrosoftOAuthClientID()
	now := time.Now()
	job := models.RemoteAutoAuthJob{
		OwnerID:     user.ID,
		Family:      family,
		Status:      "running",
		Total:       len(req.Items),
		Concurrency: concurrency,
		StartedAt:   &now,
	}

	items := make([]models.RemoteAutoAuthItem, 0, len(req.Items))
	seenEmail := make(map[string]struct{}, len(req.Items))
	for _, in := range req.Items {
		email := strings.ToLower(strings.TrimSpace(in.Email))
		password := strings.TrimSpace(in.MailboxPassword)
		if password == "" {
			password = strings.TrimSpace(in.Password)
		}
		clientID := strings.TrimSpace(in.ClientID)
		if clientID == "" {
			clientID = defaultClientID
		}
		if email == "" || password == "" {
			fail(c, http.StatusBadRequest, "each item requires email and mailbox_password")
			return
		}
		if _, dup := seenEmail[email]; dup {
			fail(c, http.StatusBadRequest, "duplicate email in batch")
			return
		}
		seenEmail[email] = struct{}{}
		passCipher, err := h.sealSecret(password)
		if err != nil {
			fail(c, http.StatusInternalServerError, "failed to seal credentials")
			return
		}
		proxyCipher, err := h.sealProxyURL(in.ProxyURL)
		if err != nil {
			fail(c, http.StatusBadRequest, "invalid proxy_url")
			return
		}
		items = append(items, models.RemoteAutoAuthItem{
			OwnerID:        user.ID,
			Email:          email,
			PasswordCipher: passCipher,
			ClientID:       clientID,
			ProxyURLCipher: proxyCipher,
			Status:         "pending",
		})
	}

	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&job).Error; err != nil {
			return err
		}
		for i := range items {
			items[i].JobID = job.ID
		}
		if err := tx.Create(&items).Error; err != nil {
			return err
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, "failed to create auto-auth job")
		return
	}

	h.audit("remote.auto_auth", actor(c), family, fmt.Sprintf("job_id=%d total=%d", job.ID, job.Total))
	go h.runRemoteAutoAuthJob(job.ID, user.ID, concurrency)

	// Reload without cipher fields for response (json:"-" already strips; clear for safety).
	var storedItems []models.RemoteAutoAuthItem
	_ = h.DB.Where("job_id = ?", job.ID).Order("id asc").Find(&storedItems).Error
	created(c, toRemoteAutoAuthJobDTO(job, storedItems))
}

func (h *Handler) listRemoteAutoAuthJobs(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireOutlookFamilyQuery(c)
	if !okFamily {
		return
	}
	limit := parseLimit(c.Query("limit"), 20, 100)
	var jobs []models.RemoteAutoAuthJob
	if err := h.DB.Where("owner_id = ? AND family = ?", user.ID, family).
		Order("id desc").
		Limit(limit).
		Find(&jobs).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to list auto-auth jobs")
		return
	}
	out := make([]remoteAutoAuthJobDTO, 0, len(jobs))
	for _, job := range jobs {
		out = append(out, toRemoteAutoAuthJobDTO(job, nil))
	}
	ok(c, out)
}

func (h *Handler) getRemoteAutoAuthJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireOutlookFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseAutoAuthJobID(c)
	if !okID {
		return
	}
	job, err := h.loadOwnedAutoAuthJob(user.ID, id, family)
	if err != nil {
		fail(c, http.StatusNotFound, "auto-auth job not found")
		return
	}
	var items []models.RemoteAutoAuthItem
	_ = h.DB.Where("job_id = ? AND owner_id = ?", job.ID, user.ID).Order("id asc").Find(&items).Error
	ok(c, toRemoteAutoAuthJobDTO(*job, items))
}

func (h *Handler) stopRemoteAutoAuthJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireOutlookFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseAutoAuthJobID(c)
	if !okID {
		return
	}
	res := h.DB.Model(&models.RemoteAutoAuthJob{}).
		Where("id = ? AND owner_id = ? AND family = ? AND status = ?", id, user.ID, family, "running").
		Updates(map[string]any{"stop_requested": true})
	if res.Error != nil {
		fail(c, http.StatusInternalServerError, "failed to stop auto-auth job")
		return
	}
	if res.RowsAffected == 0 {
		fail(c, http.StatusNotFound, "running auto-auth job not found")
		return
	}
	ok(c, gin.H{"ok": true, "stop_requested": true})
}

func (h *Handler) runRemoteAutoAuthJob(jobID, ownerID uint, concurrency int) {
	if concurrency <= 0 {
		concurrency = autoAuthDefaultConcurrency
	}
	var items []models.RemoteAutoAuthItem
	if err := h.DB.Where("job_id = ? AND owner_id = ? AND status = ?", jobID, ownerID, "pending").
		Order("id asc").Find(&items).Error; err != nil {
		_ = h.DB.Model(&models.RemoteAutoAuthJob{}).Where("id = ?", jobID).Updates(map[string]any{
			"status":      "failed",
			"finished_at": time.Now(),
		}).Error
		return
	}

	sem := make(chan struct{}, concurrency)
	var wait sync.WaitGroup
	var succeeded, failed int64

	for _, item := range items {
		var job models.RemoteAutoAuthJob
		if err := h.DB.First(&job, "id = ? AND owner_id = ?", jobID, ownerID).Error; err == nil && job.StopRequested {
			// Mark remaining pending as skipped and drop sealed secrets from queue rows.
			_ = h.DB.Model(&models.RemoteAutoAuthItem{}).
				Where("job_id = ? AND status = ?", jobID, "pending").
				Updates(map[string]any{
					"status":           "skipped",
					"public_error":     "job stopped",
					"password_cipher":  "",
					"proxy_url_cipher": "",
				}).Error
			break
		}
		wait.Add(1)
		sem <- struct{}{}
		go func(itemID uint) {
			defer wait.Done()
			defer func() { <-sem }()
			outcome := h.processRemoteAutoAuthItem(context.Background(), jobID, ownerID, itemID)
			switch outcome {
			case autoAuthItemSucceeded:
				atomic.AddInt64(&succeeded, 1)
			case autoAuthItemFailed:
				atomic.AddInt64(&failed, 1)
			}
			_ = h.DB.Model(&models.RemoteAutoAuthJob{}).Where("id = ?", jobID).Updates(map[string]any{
				"succeeded": atomic.LoadInt64(&succeeded),
				"failed":    atomic.LoadInt64(&failed),
			}).Error
		}(item.ID)
	}
	wait.Wait()

	finished := time.Now()
	succN := atomic.LoadInt64(&succeeded)
	failN := atomic.LoadInt64(&failed)
	status := "completed"
	var job models.RemoteAutoAuthJob
	if err := h.DB.First(&job, "id = ?", jobID).Error; err == nil && job.StopRequested {
		status = "stopped"
	} else if succN == 0 && failN > 0 {
		status = "failed"
	}
	_ = h.DB.Model(&models.RemoteAutoAuthJob{}).Where("id = ?", jobID).Updates(map[string]any{
		"status":      status,
		"succeeded":   succN,
		"failed":      failN,
		"finished_at": finished,
	}).Error
}

func (h *Handler) processRemoteAutoAuthItem(ctx context.Context, jobID, ownerID, itemID uint) (outcome autoAuthItemOutcome) {
	// Claim item.
	res := h.DB.Model(&models.RemoteAutoAuthItem{}).
		Where("id = ? AND job_id = ? AND owner_id = ? AND status = ?", itemID, jobID, ownerID, "pending").
		Updates(map[string]any{"status": "running"})
	if res.Error != nil || res.RowsAffected == 0 {
		return autoAuthItemSkipped
	}

	// Always clear sealed secrets on terminal failure/panic so queue rows never retain ciphers.
	defer func() {
		if rec := recover(); rec != nil {
			_ = h.DB.Model(&models.RemoteAutoAuthItem{}).Where("id = ?", itemID).Updates(map[string]any{
				"status":           "failed",
				"public_error":     "auto-auth failed",
				"password_cipher":  "",
				"proxy_url_cipher": "",
			}).Error
			outcome = autoAuthItemFailed
		}
	}()

	var item models.RemoteAutoAuthItem
	if err := h.DB.First(&item, "id = ?", itemID).Error; err != nil {
		_ = h.DB.Model(&models.RemoteAutoAuthItem{}).Where("id = ?", itemID).Updates(map[string]any{
			"status":           "failed",
			"public_error":     "auto-auth failed",
			"password_cipher":  "",
			"proxy_url_cipher": "",
		}).Error
		return autoAuthItemFailed
	}

	failItem := func(err error) autoAuthItemOutcome {
		public := remotesync.PublicAutoAuthMessage(err)
		remotesync.LogAutoAuthError("auto_auth", jobID, itemID, item.Email, err)
		_ = h.DB.Model(&models.RemoteAutoAuthItem{}).Where("id = ?", itemID).Updates(map[string]any{
			"status":           "failed",
			"public_error":     public,
			"password_cipher":  "",
			"proxy_url_cipher": "",
		}).Error
		return autoAuthItemFailed
	}

	password := h.openSecret(item.PasswordCipher)
	if password == "" {
		// Sealed-password open failure is operational, not "wrong mailbox password".
		return failItem(remotesync.NewAutoAuthError("internal", "secret unavailable"))
	}
	proxyTemplate := ""
	if strings.TrimSpace(item.ProxyURLCipher) != "" {
		proxyTemplate = h.openSecret(item.ProxyURLCipher)
		// Fail closed: configured proxy must be usable; never silently direct-connect.
		if strings.TrimSpace(proxyTemplate) == "" {
			return failItem(remotesync.NewAutoAuthError("network", "proxy secret unavailable"))
		}
	}
	proxyURL, err := remotesync.ExpandProxyURL(proxyTemplate, item.Email)
	if err != nil {
		return failItem(err)
	}

	clientID := strings.TrimSpace(item.ClientID)
	if clientID == "" {
		clientID = h.defaultMicrosoftOAuthClientID()
	}
	redirectURI := h.defaultMicrosoftOAuthRedirectURI()
	opts := remotesync.ExtractGraphOptions{
		ClientID:    clientID,
		RedirectURI: redirectURI,
		Scope:       remotesync.DefaultGraphScope,
		ProxyURL:    proxyURL,
	}

	var result remotesync.ExtractGraphTokenResult
	if h.autoAuthExtractHook != nil {
		result, err = h.autoAuthExtractHook(ctx, item.Email, password, opts)
	} else {
		result, err = remotesync.ExtractGraphRefreshToken(ctx, item.Email, password, opts)
	}
	// Drop password from stack ASAP (best-effort; Go GC).
	password = ""
	if err != nil {
		return failItem(err)
	}
	refreshToken := strings.TrimSpace(result.RefreshToken)
	if refreshToken == "" {
		return failItem(remotesync.ClassifyAutoAuthError(fmt.Errorf("empty refresh token")))
	}
	if result.ClientID != "" {
		clientID = result.ClientID
	}

	// Validate refresh token before persisting (skippable in unit tests).
	if !h.autoAuthSkipRefreshTest {
		httpClient, clientErr := remotesync.HTTPClientForProxy(proxyURL, 30*time.Second)
		if clientErr != nil {
			return failItem(clientErr)
		}
		graph := &remotesync.GraphClient{HTTPClient: httpClient}
		if _, refreshErr := graph.RefreshAccessToken(ctx, clientID, refreshToken, remotesync.DefaultGraphScope); refreshErr != nil {
			public, _ := remotesync.ClassifyRemoteError(refreshErr)
			if public == "" {
				public = "refresh token validation failed"
			}
			return failItem(remotesync.ClassifyAutoAuthError(fmt.Errorf("%s", public)))
		}
	}

	connID, upsertErr := h.upsertAutoAuthConnection(ownerID, item.Email, clientID, refreshToken, item.ProxyURLCipher)
	if upsertErr != nil {
		return failItem(upsertErr)
	}
	_ = h.DB.Model(&models.RemoteAutoAuthItem{}).Where("id = ?", itemID).Updates(map[string]any{
		"status":               "succeeded",
		"public_error":         "",
		"remote_connection_id": connID,
		"password_cipher":      "",
		"proxy_url_cipher":     "",
		"client_id":            clientID,
	}).Error
	return autoAuthItemSucceeded
}

// upsertAutoAuthConnection seals refresh and creates/updates microsoft_graph connection.
// Mailbox password is intentionally NOT stored on the connection.
// Empty proxyURLCipher must not wipe an existing connection's proxy.
// Never rewrite a non-Graph connection or pool inventory that already owns the same address.
func (h *Handler) upsertAutoAuthConnection(ownerID uint, email, clientID, refreshToken, proxyURLCipher string) (uint, error) {
	email = strings.ToLower(strings.TrimSpace(email))
	secretCipher, err := h.sealSecret(refreshToken)
	if err != nil {
		return 0, fmt.Errorf("failed to seal refresh token")
	}
	var existing models.RemoteConnection
	err = h.DB.Where("owner_id = ? AND address = ?", ownerID, email).First(&existing).Error
	if err == nil {
		if existing.IsPoolAccess() {
			return 0, remotesync.NewAutoAuthError(
				"conflict",
				"a pool inventory connection already uses this address",
			)
		}
		if existing.ProviderKind != "microsoft_graph" {
			return 0, remotesync.NewAutoAuthError(
				"conflict",
				"a non-Graph remote connection already uses this address",
			)
		}
		// Update Graph credentials; keep group/tags/note. Only set proxy when item supplied one.
		updates := map[string]any{
			"provider_kind": "microsoft_graph",
			"secret_cipher": secretCipher,
			"secret_kind":   "oauth_refresh",
			"client_id":     clientID,
			"status":        "initial",
			"last_error":    "",
			"scopes_json":   remotesync.DefaultGraphScope,
		}
		if strings.TrimSpace(proxyURLCipher) != "" {
			updates["proxy_url_cipher"] = proxyURLCipher
		}
		if err := h.DB.Model(&existing).Updates(updates).Error; err != nil {
			return 0, err
		}
		return existing.ID, nil
	}
	if err != gorm.ErrRecordNotFound {
		return 0, err
	}
	// 数量维度执法：仅新建自绑定连接受限（更新/号池路径不受影响）。
	// 后台队列无法回 429，超限以公开 auto-auth 错误失败该条目。
	exhausted, quotaErr := h.remoteConnectionQuotaExhausted(ownerID)
	if quotaErr != nil {
		return 0, quotaErr
	}
	if exhausted {
		return 0, remotesync.NewAutoAuthError("quota", "remote connection limit reached")
	}
	row := models.RemoteConnection{
		OwnerID:        ownerID,
		ProviderKind:   "microsoft_graph",
		Address:        email,
		AccessMode:     models.RemoteAccessModeSelfBound,
		Status:         "initial",
		SecretCipher:   secretCipher,
		SecretKind:     "oauth_refresh",
		ClientID:       clientID,
		ScopesJSON:     remotesync.DefaultGraphScope,
		ProxyURLCipher: proxyURLCipher,
	}
	if err := h.DB.Create(&row).Error; err != nil {
		return 0, err
	}
	return row.ID, nil
}
