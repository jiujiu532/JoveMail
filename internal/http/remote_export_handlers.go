package httpapi

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

const remoteExportTokenTTL = auth.DefaultExportTokenTTL

type remoteExportVerifyRequest struct {
	LoginPassword string `json:"login_password"`
}

type remoteExportSelectedRequest struct {
	IDs         []uint `json:"ids"`
	VerifyToken string `json:"verify_token"`
}

func (h *Handler) exportTokenStore() *auth.ExportTokenStore {
	if h != nil && h.ExportTokens != nil {
		return h.ExportTokens
	}
	// Lazy process-local store for single-node deployments / tests without wiring.
	if h == nil {
		return auth.NewExportTokenStore()
	}
	if h.ExportTokens == nil {
		h.ExportTokens = auth.NewExportTokenStore()
	}
	return h.ExportTokens
}

// verifyRemoteExportPassword re-checks the login password and issues a one-time
// export token (TTL 5m) bound to the current session user.
func (h *Handler) verifyRemoteExportPassword(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req remoteExportVerifyRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if strings.TrimSpace(req.LoginPassword) == "" {
		fail(c, http.StatusUnauthorized, "need_verify")
		return
	}
	// Reload hash from DB so a stale session user object cannot bypass a recent password change.
	var fresh models.User
	if err := h.DB.Select("id", "password_hash", "enabled").Where("id = ?", user.ID).First(&fresh).Error; err != nil {
		fail(c, http.StatusUnauthorized, "need_verify")
		return
	}
	if !fresh.Enabled || !auth.VerifySecret(fresh.PasswordHash, req.LoginPassword) {
		fail(c, http.StatusUnauthorized, "need_verify")
		return
	}
	token, expiresAt, err := h.exportTokenStore().Issue(user.ID, remoteExportTokenTTL)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to issue export token")
		return
	}
	ok(c, gin.H{
		"verify_token": token,
		"expires_in":   int(remoteExportTokenTTL.Seconds()),
		"expires_at":   expiresAt.UTC().Format(time.RFC3339),
	})
}

// exportSelectedRemoteConnections decrypts owned remote connection credentials
// into a text/plain attachment after consuming a one-time verify token.
// Line format: email----password----client_id----refresh_token
func (h *Handler) exportSelectedRemoteConnections(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	var req remoteExportSelectedRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if strings.TrimSpace(req.VerifyToken) == "" {
		fail(c, http.StatusUnauthorized, "need_verify")
		return
	}
	if len(req.IDs) == 0 {
		fail(c, http.StatusBadRequest, "ids required")
		return
	}
	if len(req.IDs) > models.RemoteBulkMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("ids exceed max bulk size of %d", models.RemoteBulkMaxItems))
		return
	}

	// 先校验可导出集合，成功后再 Consume，避免空集合/DB 失败白烧一次性 token。
	ids := uniqueUints(req.IDs, 0)
	if len(ids) == 0 {
		fail(c, http.StatusBadRequest, "ids required")
		return
	}
	kinds := models.ProviderKindsForFamily(family)
	var rows []models.RemoteConnection
	if err := h.DB.Where(
		"owner_id = ? AND provider_kind IN ? AND id IN ? AND (access_mode IS NULL OR access_mode = '' OR access_mode = ?)",
		user.ID,
		kinds,
		ids,
		models.RemoteAccessModeSelfBound,
	).
		Order("id asc").
		Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to load connections")
		return
	}
	if len(rows) == 0 {
		fail(c, http.StatusBadRequest, "no exportable connections")
		return
	}

	// Preserve request order for stable operator workflows.
	byID := make(map[uint]models.RemoteConnection, len(rows))
	for _, row := range rows {
		byID[row.ID] = row
	}
	lines := make([]string, 0, len(rows))
	exportedIDs := make([]uint, 0, len(rows))
	for _, id := range ids {
		row, ok := byID[id]
		if !ok {
			continue
		}
		lines = append(lines, formatRemoteCredentialExportLine(row, h.openSecret(row.SecretCipher)))
		exportedIDs = append(exportedIDs, row.ID)
	}
	if len(lines) == 0 {
		fail(c, http.StatusBadRequest, "no exportable connections")
		return
	}

	if !h.exportTokenStore().Consume(strings.TrimSpace(req.VerifyToken), user.ID) {
		fail(c, http.StatusUnauthorized, "need_verify")
		return
	}

	// Audit: who / when / count only — never password or token material.
	h.audit("remote.export", actor(c), family, fmt.Sprintf("count=%d", len(exportedIDs)))

	body := strings.Join(lines, "\n") + "\n"
	filename := "remote_connections_" + time.Now().UTC().Format("20060102_150405") + ".txt"
	setContentDispositionAttachment(c, filename)
	c.Data(http.StatusOK, "text/plain; charset=utf-8", []byte(body))
}

// formatRemoteCredentialExportLine builds one export row.
// password 段：app_password / imap_password 时为解密 secret；oauth 为空。
// refresh_token 段：oauth_refresh 时为解密 secret；否则为空。
// 不编造假密码。
func formatRemoteCredentialExportLine(row models.RemoteConnection, openedSecret string) string {
	email := strings.ToLower(strings.TrimSpace(row.Address))
	password := ""
	refresh := ""
	openedSecret = strings.TrimSpace(openedSecret)
	switch strings.TrimSpace(row.SecretKind) {
	case "app_password", "imap_password":
		password = openedSecret
	case "oauth_refresh":
		refresh = openedSecret
	}
	clientID := strings.TrimSpace(row.ClientID)
	return email + "----" + password + "----" + clientID + "----" + refresh
}
