package httpapi

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	oauthProviderGitHub  = "github"
	oauthProviderLinuxDo = "linuxdo"
	oauthStateTTL        = 10 * time.Minute
)

var oauthHTTPClient = &http.Client{Timeout: 10 * time.Second}

var (
	errOAuthRegistrationDisabled = errors.New("registration is disabled")
	errOAuthCalendarRestricted   = errors.New("site business calendar restricted")
)

type OAuthUserInfo struct {
	ProviderUID string
	Email       string
	Name        string
	AvatarURL   string
}

type oauthToken struct {
	AccessToken  string
	RefreshToken string
	Expiry       *time.Time
	IDToken      string
}

type oauthProviderMeta struct {
	Provider string
	Name     string
}

type oauthProviderDTO struct {
	Provider        string `json:"provider"`
	Name            string `json:"name"`
	Enabled         bool   `json:"enabled"`
	Configured      bool   `json:"configured"`
	AuthURL         string `json:"auth_url"`
	Version         *int64 `json:"version,omitempty"`
	ClientID        string `json:"client_id,omitempty"`
	ClientSecret    string `json:"client_secret,omitempty"`
	ClientSecretSet *bool  `json:"client_secret_set,omitempty"`
	RedirectURL     string `json:"redirect_url,omitempty"`
}

type oauthStateCookie struct {
	Provider  string `json:"provider"`
	State     string `json:"state"`
	Redirect  string `json:"redirect"`
	Mode      string `json:"mode"`
	UserID    uint   `json:"uid,omitempty"`
	ExpiresAt int64  `json:"exp"`
}

const oauthModeLogin = "login"
const oauthModeBind = "bind"

type oauthHTTPError struct {
	Status int
	Body   string
}

func (e oauthHTTPError) Error() string {
	return fmt.Sprintf("oauth provider returned HTTP %d", e.Status)
}

func oauthProviderMetas() []oauthProviderMeta {
	return []oauthProviderMeta{
		{Provider: oauthProviderGitHub, Name: "GitHub"},
		{Provider: oauthProviderLinuxDo, Name: "Linux.do"},
	}
}

func knownOAuthProvider(provider string) (oauthProviderMeta, bool) {
	provider = strings.ToLower(strings.TrimSpace(provider))
	for _, meta := range oauthProviderMetas() {
		if meta.Provider == provider {
			return meta, true
		}
	}
	return oauthProviderMeta{}, false
}

func (h *Handler) listOAuthProviders(c *gin.Context) {
	providers := make([]oauthProviderDTO, 0, len(oauthProviderMetas()))
	for _, meta := range oauthProviderMetas() {
		cfg, ok, err := h.effectiveOAuthConfig(meta.Provider)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if !ok || !cfg.Enabled || !oauthConfigConfigured(cfg) {
			continue
		}
		providers = append(providers, h.oauthProviderDTO(meta, cfg, false))
	}
	ok(c, providers)
}

func (h *Handler) adminListOAuthProviders(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	providers := make([]oauthProviderDTO, 0, len(oauthProviderMetas()))
	for _, meta := range oauthProviderMetas() {
		cfg, version, okCfg, err := h.effectiveOAuthConfigWithVersion(h.DB, meta.Provider)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if !okCfg {
			continue
		}
		providers = append(providers, h.oauthProviderAdminDTO(meta, cfg, version))
	}
	ok(c, providers)
}

func (h *Handler) adminUpdateOAuthProvider(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	provider := strings.ToLower(strings.TrimSpace(c.Param("provider")))
	meta, known := knownOAuthProvider(provider)
	if !known {
		fail(c, http.StatusNotFound, "oauth provider not found")
		return
	}
	var input struct {
		ExpectedVersion   *int64  `json:"expected_version"`
		ClientID          *string `json:"client_id"`
		ClientSecret      *string `json:"client_secret"`
		ClearClientSecret *bool   `json:"clear_client_secret"`
		RedirectURL       *string `json:"redirect_url"`
		Enabled           *bool   `json:"enabled"`
	}
	if err := decodeStrictJSON(c, &input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	expectedVersion, err := requireNonNegativeExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var resultDTO oauthProviderDTO
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var existing models.OAuthProviderSetting
		findErr := lockForUpdate(tx).First(&existing, "provider = ?", provider).Error
		hasRow := findErr == nil
		if findErr != nil && !errors.Is(findErr, gorm.ErrRecordNotFound) {
			return findErr
		}

		currentCfg := h.defaultEnvOAuthConfig(provider)
		currentVersion := int64(0)
		existingSealedSecret := ""
		if hasRow {
			currentVersion = normalizedPositiveVersion(existing.Revision)
			existingSealedSecret = existing.ClientSecret
			currentCfg = config.OAuthProviderConfig{
				ClientID:     strings.TrimSpace(existing.ClientID),
				ClientSecret: h.openLegacyOrSealedSecret(existing.ClientSecret),
				RedirectURL:  strings.TrimSpace(existing.RedirectURL),
				Enabled:      existing.Enabled,
			}
		} else if currentCfg.ClientSecret != "" {
			// 首次落库若环境变量已提供默认密钥，当本次未清空且未提供新明文时须先密封入库，绝不静默吞错丢密钥。
			clearing := input.ClearClientSecret != nil && *input.ClearClientSecret
			replacing := input.ClientSecret != nil &&
				strings.TrimSpace(*input.ClientSecret) != "" &&
				strings.TrimSpace(*input.ClientSecret) != "***"
			if !clearing && !replacing {
				sealed, sealErr := h.sealSecret(currentCfg.ClientSecret)
				if sealErr != nil {
					return httpStatusError{Status: http.StatusServiceUnavailable, Message: "secret encryption is unavailable"}
				}
				existingSealedSecret = sealed
			}
		}
		if currentCfg.RedirectURL == "" {
			currentCfg.RedirectURL = h.defaultOAuthRedirectURL(provider)
		}

		if currentVersion != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentVersion,
				Latest:         h.oauthProviderAdminDTO(meta, currentCfg, currentVersion),
				Message:        "oauth provider settings changed, reload before saving",
			}
		}

		nextCfg := currentCfg
		if input.ClientID != nil {
			nextCfg.ClientID = strings.TrimSpace(*input.ClientID)
		}
		if input.RedirectURL != nil {
			nextCfg.RedirectURL = strings.TrimSpace(*input.RedirectURL)
		}
		if nextCfg.RedirectURL == "" {
			nextCfg.RedirectURL = h.defaultOAuthRedirectURL(provider)
		}
		if err := validateOAuthRedirectURL(provider, nextCfg.RedirectURL); err != nil {
			return httpStatusError{Status: http.StatusBadRequest, Message: err.Error()}
		}
		if input.Enabled != nil {
			nextCfg.Enabled = *input.Enabled
		}

		// 密钥仅写：留空或 "***" 保持原密钥，显式 clear_client_secret=true 才清空。
		storedSecret, secretChanged, secretStatus, secretErr := h.resolveSecretField(
			existingSealedSecret,
			input.ClientSecret,
			input.ClearClientSecret,
			"client_secret",
		)
		if secretErr != nil {
			return httpStatusError{Status: secretStatus, Message: secretErr.Error()}
		}
		if storedSecret == "" {
			nextCfg.ClientSecret = ""
		} else if secretChanged {
			nextCfg.ClientSecret = h.openLegacyOrSealedSecret(storedSecret)
		}

		if nextCfg.Enabled && !oauthConfigConfigured(nextCfg) {
			return httpStatusError{Status: http.StatusBadRequest, Message: "client_id and client_secret are required before enabling this provider"}
		}

		if !hasRow {
			setting := models.OAuthProviderSetting{
				Provider:     provider,
				ClientID:     nextCfg.ClientID,
				ClientSecret: storedSecret,
				RedirectURL:  nextCfg.RedirectURL,
				Enabled:      nextCfg.Enabled,
				Revision:     1,
			}
			// 使用 ON CONFLICT DO NOTHING 避免 PostgreSQL 并发首插触发 23505 中止事务（25P02），
			// RowsAffected != 1 时可在健康事务内回读胜出方最新基线并返回 409 VERSION_CONFLICT。
			createRes := tx.Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "provider"}},
				DoNothing: true,
			}).Create(&setting)
			if createRes.Error != nil {
				return createRes.Error
			}
			if createRes.RowsAffected != 1 {
				latestCfg, latestVer, _, reloadErr := h.effectiveOAuthConfigWithVersion(tx, provider)
				if reloadErr != nil {
					return reloadErr
				}
				return &settingsVersionConflictError{
					CurrentVersion: latestVer,
					Latest:         h.oauthProviderAdminDTO(meta, latestCfg, latestVer),
					Message:        "oauth provider settings changed, reload before saving",
				}
			}
			resultDTO = h.oauthProviderAdminDTO(meta, nextCfg, 1)
			return nil
		}

		nextRev := currentVersion + 1
		res := tx.Model(&models.OAuthProviderSetting{}).
			Where("provider = ? AND revision = ?", provider, existing.Revision).
			Updates(map[string]any{
				"client_id":     nextCfg.ClientID,
				"client_secret": storedSecret,
				"redirect_url":  nextCfg.RedirectURL,
				"enabled":       nextCfg.Enabled,
				"revision":      nextRev,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			latestCfg, latestVer, _, reloadErr := h.effectiveOAuthConfigWithVersion(tx, provider)
			if reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: latestVer,
				Latest:         h.oauthProviderAdminDTO(meta, latestCfg, latestVer),
				Message:        "oauth provider settings changed, reload before saving",
			}
		}
		resultDTO = h.oauthProviderAdminDTO(meta, nextCfg, nextRev)
		return nil
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	ver := int64(0)
	if resultDTO.Version != nil {
		ver = *resultDTO.Version
	}
	h.audit("oauth_provider.patch", actor(c), provider, fmt.Sprintf("version=%d", ver))
	ok(c, resultDTO)
}

func (h *Handler) oauthRedirect(c *gin.Context) {
	provider := strings.ToLower(strings.TrimSpace(c.Param("provider")))
	cfg, meta, available := h.oauthProviderForLogin(provider)
	if !available {
		fail(c, http.StatusNotFound, "oauth provider not available")
		return
	}
	if err := validateOAuthRedirectURL(provider, cfg.RedirectURL); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	state, err := randomURLToken(32)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	mode := strings.ToLower(strings.TrimSpace(c.Query("mode")))
	if mode == "" {
		mode = oauthModeLogin
	}
	var userID uint
	if mode == oauthModeBind {
		// 旧站未确认或损坏态仅允许已绑定账号登录，严禁新增 OAuth 绑定写操作。
		if calStatus, _, _, _ := h.siteCalendarState(); calStatus != "confirmed" && calStatus != "uninstalled" {
			failCalendarUnavailable(c, calStatus)
			return
		}
		user, ok := h.requireLogin(c)
		if !ok {
			return
		}
		userID = user.ID
	} else if mode != oauthModeLogin {
		fail(c, http.StatusBadRequest, "invalid oauth mode")
		return
	}
	redirect := sanitizeOAuthRedirect(c.Query("redirect"))
	cookieValue, err := h.encodeOAuthStateCookie(oauthStateCookie{
		Provider:  provider,
		State:     state,
		Redirect:  redirect,
		Mode:      mode,
		UserID:    userID,
		ExpiresAt: time.Now().Add(oauthStateTTL).Unix(),
	})
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	setOAuthCookie(c, oauthStateCookieName(provider), cookieValue, oauthStateTTL)
	c.Redirect(http.StatusFound, buildOAuthAuthorizeURL(meta.Provider, cfg, state))
}

func (h *Handler) oauthCallback(c *gin.Context) {
	provider := strings.ToLower(strings.TrimSpace(c.Param("provider")))
	cfg, _, available := h.oauthProviderForLogin(provider)
	if !available {
		fail(c, http.StatusNotFound, "oauth provider not available")
		return
	}
	if errValue := strings.TrimSpace(c.Query("error")); errValue != "" {
		fail(c, http.StatusBadRequest, errValue)
		return
	}
	code := strings.TrimSpace(c.Query("code"))
	state := strings.TrimSpace(c.Query("state"))
	if code == "" || state == "" {
		fail(c, http.StatusBadRequest, "oauth code and state are required")
		return
	}
	stateRecord, valid := h.consumeOAuthState(c, provider)
	if !valid || stateRecord.State != state || stateRecord.Provider != provider {
		fail(c, http.StatusBadRequest, "invalid oauth state")
		return
	}
	token, err := h.exchangeOAuthCode(c.Request.Context(), provider, cfg, code)
	if err != nil {
		fail(c, http.StatusBadGateway, err.Error())
		return
	}
	info, err := h.fetchOAuthUserInfo(c.Request.Context(), provider, token)
	if err != nil {
		fail(c, http.StatusBadGateway, err.Error())
		return
	}

	redirect := sanitizeOAuthRedirect(stateRecord.Redirect)

	if stateRecord.Mode == oauthModeBind {
		if calStatus, _, _, _ := h.siteCalendarState(); calStatus != "confirmed" && calStatus != "uninstalled" {
			failCalendarUnavailable(c, calStatus)
			return
		}
		if stateRecord.UserID == 0 {
			fail(c, http.StatusBadRequest, "invalid bind state")
			return
		}
		user, err := h.bindOAuthIdentity(stateRecord.UserID, provider, info, token)
		if err != nil {
			status := http.StatusBadRequest
			if strings.Contains(strings.ToLower(err.Error()), "already bound") {
				status = http.StatusConflict
			}
			fail(c, status, err.Error())
			return
		}
		h.audit("oauth.bind", user.Email, provider, "")
		redirect = appendOAuthQuery(redirect, "oauth_bound", provider)
		c.Redirect(http.StatusFound, redirect)
		return
	}

	user, isNew, err := h.loginOAuthUser(provider, info, token)
	if err != nil {
		if errors.Is(err, errOAuthCalendarRestricted) {
			calStatus, _, _, _ := h.siteCalendarState()
			failCalendarUnavailable(c, calStatus)
			return
		}
		if errors.Is(err, errOAuthRegistrationDisabled) {
			c.Redirect(http.StatusFound, oauthRegistrationClosedRedirect(provider))
			return
		}
		status := http.StatusBadRequest
		if strings.Contains(strings.ToLower(err.Error()), "disabled") {
			status = http.StatusForbidden
		} else if strings.Contains(strings.ToLower(err.Error()), "unverified local account") {
			status = http.StatusConflict
		}
		fail(c, status, err.Error())
		return
	}
	sessionToken, err := h.Sessions.Create(user.ID, user.Role, 7*24*time.Hour)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	setSessionCookie(c, sessionToken, 7*24*time.Hour)
	if isNew {
		redirect = appendOAuthQuery(redirect, "oauth_register", provider)
	}
	c.Redirect(http.StatusFound, redirect)
}

func (h *Handler) oauthProviderForLogin(provider string) (config.OAuthProviderConfig, oauthProviderMeta, bool) {
	meta, known := knownOAuthProvider(provider)
	if !known {
		return config.OAuthProviderConfig{}, oauthProviderMeta{}, false
	}
	cfg, ok, err := h.effectiveOAuthConfig(provider)
	if err != nil || !ok || !cfg.Enabled || !oauthConfigConfigured(cfg) {
		return config.OAuthProviderConfig{}, oauthProviderMeta{}, false
	}
	return cfg, meta, true
}

func (h *Handler) defaultEnvOAuthConfig(provider string) config.OAuthProviderConfig {
	switch provider {
	case oauthProviderGitHub:
		return h.Config.GitHubOAuth
	case oauthProviderLinuxDo:
		return h.Config.LinuxDoOAuth
	default:
		return config.OAuthProviderConfig{}
	}
}

func (h *Handler) effectiveOAuthConfig(provider string) (config.OAuthProviderConfig, bool, error) {
	cfg, _, okCfg, err := h.effectiveOAuthConfigWithVersion(h.DB, provider)
	return cfg, okCfg, err
}

func (h *Handler) effectiveOAuthConfigWithVersion(tx *gorm.DB, provider string) (config.OAuthProviderConfig, int64, bool, error) {
	provider = strings.ToLower(strings.TrimSpace(provider))
	if _, ok := knownOAuthProvider(provider); !ok {
		return config.OAuthProviderConfig{}, 0, false, nil
	}
	cfg := h.defaultEnvOAuthConfig(provider)
	version := int64(0)
	var setting models.OAuthProviderSetting
	err := tx.First(&setting, "provider = ?", provider).Error
	if err == nil {
		version = normalizedPositiveVersion(setting.Revision)
		cfg = config.OAuthProviderConfig{
			ClientID:     strings.TrimSpace(setting.ClientID),
			ClientSecret: h.openLegacyOrSealedSecret(setting.ClientSecret),
			RedirectURL:  strings.TrimSpace(setting.RedirectURL),
			Enabled:      setting.Enabled,
		}
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return cfg, 0, true, err
	}
	if cfg.RedirectURL == "" {
		cfg.RedirectURL = h.defaultOAuthRedirectURL(provider)
	}
	return cfg, version, true, nil
}

func (h *Handler) defaultOAuthRedirectURL(provider string) string {
	base := strings.TrimRight(strings.TrimSpace(h.Config.PublicBaseURL), "/")
	if base == "" {
		base = "http://localhost:3000"
	}
	return base + "/api/oauth/" + provider + "/callback"
}

func (h *Handler) oauthProviderAdminDTO(meta oauthProviderMeta, cfg config.OAuthProviderConfig, version int64) oauthProviderDTO {
	dto := h.oauthProviderDTO(meta, cfg, true)
	v := version
	hasSecret := strings.TrimSpace(cfg.ClientSecret) != ""
	dto.Version = &v
	dto.ClientSecretSet = &hasSecret
	return dto
}

func (h *Handler) oauthProviderDTO(meta oauthProviderMeta, cfg config.OAuthProviderConfig, admin bool) oauthProviderDTO {
	dto := oauthProviderDTO{
		Provider:   meta.Provider,
		Name:       meta.Name,
		Enabled:    cfg.Enabled,
		Configured: oauthConfigConfigured(cfg),
		AuthURL:    "/api/oauth/" + meta.Provider + "/login",
	}
	if admin {
		dto.ClientID = cfg.ClientID
		dto.RedirectURL = cfg.RedirectURL
		if cfg.ClientSecret != "" {
			dto.ClientSecret = "***"
		}
	}
	return dto
}

func oauthConfigConfigured(cfg config.OAuthProviderConfig) bool {
	return strings.TrimSpace(cfg.ClientID) != "" && strings.TrimSpace(cfg.ClientSecret) != ""
}

func validateOAuthRedirectURL(provider, redirectURL string) error {
	parsed, err := url.Parse(strings.TrimSpace(redirectURL))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return fmt.Errorf("redirect_url must be an absolute http(s) URL")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return fmt.Errorf("redirect_url must use http or https")
	}
	wantPath := "/api/oauth/" + provider + "/callback"
	if strings.TrimRight(parsed.Path, "/") != wantPath {
		return fmt.Errorf("redirect_url path must be %s", wantPath)
	}
	return nil
}

func buildOAuthAuthorizeURL(provider string, cfg config.OAuthProviderConfig, state string) string {
	values := url.Values{}
	values.Set("client_id", cfg.ClientID)
	values.Set("redirect_uri", cfg.RedirectURL)
	values.Set("state", state)
	switch provider {
	case oauthProviderGitHub:
		values.Set("scope", "user:email")
		return "https://github.com/login/oauth/authorize?" + values.Encode()
	case oauthProviderLinuxDo:
		values.Set("response_type", "code")
		values.Set("scope", "read")
		return "https://connect.linux.do/oauth2/authorize?" + values.Encode()
	default:
		return ""
	}
}

func (h *Handler) exchangeOAuthCode(ctx context.Context, provider string, cfg config.OAuthProviderConfig, code string) (oauthToken, error) {
	switch provider {
	case oauthProviderGitHub:
		return exchangeGitHubOAuthCode(ctx, cfg, code)
	case oauthProviderLinuxDo:
		return exchangeLinuxDoOAuthCode(ctx, cfg, code)
	default:
		return oauthToken{}, fmt.Errorf("unsupported oauth provider")
	}
}

func exchangeGitHubOAuthCode(ctx context.Context, cfg config.OAuthProviderConfig, code string) (oauthToken, error) {
	payload, _ := json.Marshal(map[string]string{
		"client_id":     cfg.ClientID,
		"client_secret": cfg.ClientSecret,
		"code":          code,
		"redirect_uri":  cfg.RedirectURL,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://github.com/login/oauth/access_token", bytes.NewReader(payload))
	if err != nil {
		return oauthToken{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	var out struct {
		AccessToken string `json:"access_token"`
		Scope       string `json:"scope"`
		TokenType   string `json:"token_type"`
		Error       string `json:"error"`
		Description string `json:"error_description"`
	}
	if err := doOAuthJSON(req, &out); err != nil {
		return oauthToken{}, err
	}
	if out.Error != "" {
		return oauthToken{}, fmt.Errorf("github oauth error: %s", out.Description)
	}
	if out.AccessToken == "" {
		return oauthToken{}, fmt.Errorf("github oauth did not return an access token")
	}
	return oauthToken{AccessToken: out.AccessToken}, nil
}

func exchangeLinuxDoOAuthCode(ctx context.Context, cfg config.OAuthProviderConfig, code string) (oauthToken, error) {
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("client_id", cfg.ClientID)
	form.Set("client_secret", cfg.ClientSecret)
	form.Set("redirect_uri", cfg.RedirectURL)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://connect.linux.do/oauth2/token", strings.NewReader(form.Encode()))
	if err != nil {
		return oauthToken{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	var out struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
		IDToken      string `json:"id_token"`
		Error        string `json:"error"`
		Description  string `json:"error_description"`
	}
	if err := doOAuthJSON(req, &out); err != nil {
		return oauthToken{}, err
	}
	if out.Error != "" {
		return oauthToken{}, fmt.Errorf("linux.do oauth error: %s", out.Description)
	}
	if out.AccessToken == "" {
		return oauthToken{}, fmt.Errorf("linux.do oauth did not return an access token")
	}
	var expiry *time.Time
	if out.ExpiresIn > 0 {
		t := time.Now().Add(time.Duration(out.ExpiresIn) * time.Second)
		expiry = &t
	}
	return oauthToken{AccessToken: out.AccessToken, RefreshToken: out.RefreshToken, Expiry: expiry, IDToken: out.IDToken}, nil
}

func (h *Handler) fetchOAuthUserInfo(ctx context.Context, provider string, token oauthToken) (OAuthUserInfo, error) {
	switch provider {
	case oauthProviderGitHub:
		return fetchGitHubUserInfo(ctx, token.AccessToken)
	case oauthProviderLinuxDo:
		return fetchLinuxDoUserInfo(ctx, token)
	default:
		return OAuthUserInfo{}, fmt.Errorf("unsupported oauth provider")
	}
}

func fetchGitHubUserInfo(ctx context.Context, accessToken string) (OAuthUserInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/user", nil)
	if err != nil {
		return OAuthUserInfo{}, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/json")
	var out struct {
		ID        int64  `json:"id"`
		Login     string `json:"login"`
		Name      string `json:"name"`
		Email     string `json:"email"`
		AvatarURL string `json:"avatar_url"`
	}
	if err := doOAuthJSON(req, &out); err != nil {
		return OAuthUserInfo{}, err
	}
	email := strings.TrimSpace(out.Email)
	if email == "" {
		email, err = fetchGitHubPrimaryEmail(ctx, accessToken)
		if err != nil {
			return OAuthUserInfo{}, err
		}
	}
	name := strings.TrimSpace(out.Name)
	if name == "" {
		name = strings.TrimSpace(out.Login)
	}
	return OAuthUserInfo{
		ProviderUID: strconv.FormatInt(out.ID, 10),
		Email:       email,
		Name:        name,
		AvatarURL:   sanitizeOAuthAvatarURL(out.AvatarURL),
	}, nil
}

func fetchGitHubPrimaryEmail(ctx context.Context, accessToken string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/user/emails", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/json")
	var emails []struct {
		Email    string `json:"email"`
		Primary  bool   `json:"primary"`
		Verified bool   `json:"verified"`
	}
	if err := doOAuthJSON(req, &emails); err != nil {
		return "", err
	}
	for _, email := range emails {
		if email.Primary && email.Verified && strings.TrimSpace(email.Email) != "" {
			return email.Email, nil
		}
	}
	for _, email := range emails {
		if email.Verified && strings.TrimSpace(email.Email) != "" {
			return email.Email, nil
		}
	}
	return "", fmt.Errorf("github account has no verified email available")
}

func fetchLinuxDoUserInfo(ctx context.Context, token oauthToken) (OAuthUserInfo, error) {
	raw, _, err := getOAuthRaw(ctx, "https://connect.linux.do/api/user", token.AccessToken)
	if err != nil {
		var httpErr oauthHTTPError
		if !errors.As(err, &httpErr) || httpErr.Status != http.StatusNotFound {
			return OAuthUserInfo{}, err
		}
		raw, _, err = getOAuthRaw(ctx, "https://connect.linux.do/oauth2/userinfo", token.AccessToken)
		if err != nil {
			return OAuthUserInfo{}, err
		}
	}
	info, err := decodeLinuxDoUserInfo(raw)
	if err != nil {
		return OAuthUserInfo{}, err
	}
	if strings.TrimSpace(info.ProviderUID) == "" {
		return OAuthUserInfo{}, fmt.Errorf("linux.do userinfo did not return a user id")
	}
	if strings.TrimSpace(info.Email) == "" {
		return OAuthUserInfo{}, fmt.Errorf("linux.do userinfo did not return an email")
	}
	return info, nil
}

func decodeLinuxDoUserInfo(raw []byte) (OAuthUserInfo, error) {
	body := strings.TrimSpace(string(raw))
	if body == "" {
		return OAuthUserInfo{}, fmt.Errorf("linux.do userinfo response is empty")
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return OAuthUserInfo{}, err
	}
	if nested, ok := payload["user"].(map[string]any); ok {
		for key, value := range payload {
			if _, exists := nested[key]; !exists {
				nested[key] = value
			}
		}
		payload = nested
	}
	return linuxDoInfoFromMap(payload), nil
}

func linuxDoInfoFromMap(payload map[string]any) OAuthUserInfo {
	return OAuthUserInfo{
		ProviderUID: firstString(payload, "sub", "id", "user_id"),
		Email:       firstString(payload, "email"),
		Name:        firstString(payload, "name", "username", "login"),
		AvatarURL:   linuxDoAvatarURL(payload),
	}
}

func linuxDoAvatarURL(payload map[string]any) string {
	if avatar := sanitizeOAuthAvatarURL(firstString(payload, "picture", "avatar_url")); avatar != "" {
		return avatar
	}
	template := firstString(payload, "avatar_template")
	if template == "" {
		return ""
	}
	template = strings.ReplaceAll(template, "{size}", "96")
	if strings.HasPrefix(template, "/") {
		template = "https://connect.linux.do" + template
	}
	return sanitizeOAuthAvatarURL(template)
}

func sanitizeOAuthAvatarURL(value string) string {
	return models.SanitizeAvatarURL(value)
}

func firstString(payload map[string]any, keys ...string) string {
	for _, key := range keys {
		value, exists := payload[key]
		if !exists || value == nil {
			continue
		}
		switch typed := value.(type) {
		case string:
			if strings.TrimSpace(typed) != "" {
				return strings.TrimSpace(typed)
			}
		case float64:
			return strconv.FormatInt(int64(typed), 10)
		case json.Number:
			return typed.String()
		default:
			text := strings.TrimSpace(fmt.Sprint(typed))
			if text != "" && text != "<nil>" {
				return text
			}
		}
	}
	return ""
}

func doOAuthJSON(req *http.Request, target any) error {
	raw, contentType, err := doOAuthRequest(req)
	if err != nil {
		return err
	}
	if !strings.Contains(strings.ToLower(contentType), "json") && len(raw) > 0 && raw[0] != '{' && raw[0] != '[' {
		return fmt.Errorf("oauth provider returned non-json response")
	}
	return json.Unmarshal(raw, target)
}

func getOAuthRaw(ctx context.Context, endpoint, accessToken string) ([]byte, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/json")
	return doOAuthRequest(req)
}

func doOAuthRequest(req *http.Request) ([]byte, string, error) {
	resp, err := oauthHTTPClient.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if readErr != nil {
		return nil, "", readErr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, resp.Header.Get("Content-Type"), oauthHTTPError{Status: resp.StatusCode, Body: string(raw)}
	}
	return raw, resp.Header.Get("Content-Type"), nil
}

func (h *Handler) loginOAuthUser(provider string, info OAuthUserInfo, token oauthToken) (*models.User, bool, error) {
	info.ProviderUID = strings.TrimSpace(info.ProviderUID)
	info.Email = strings.ToLower(strings.TrimSpace(info.Email))
	info.Name = strings.TrimSpace(info.Name)
	info.AvatarURL = sanitizeOAuthAvatarURL(info.AvatarURL)
	if info.ProviderUID == "" {
		return nil, false, fmt.Errorf("oauth provider did not return a user id")
	}
	if !strings.Contains(info.Email, "@") {
		return nil, false, fmt.Errorf("oauth provider did not return a verified email")
	}
	isNew := false
	var user models.User
	// 在开启事务前先读取站点业务日历状态，避免 SQLite 单连接池下事务内重入查询 site_calendar 死锁。
	calStatus, _, _, _ := h.siteCalendarState()
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var identity models.OAuthIdentity
		err := tx.Where("provider = ? AND provider_uid = ?", provider, info.ProviderUID).First(&identity).Error
		if err == nil {
			if err := tx.First(&user, "id = ? AND enabled = ?", identity.UserID, true).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return fmt.Errorf("bound user is disabled or no longer exists")
				}
				return err
			}
			if err := updateOAuthUserProfile(tx, &user, info); err != nil {
				return err
			}
			return tx.Model(&identity).Updates(map[string]any{
				"token_expiry": token.Expiry,
			}).Error
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		// 站点业务时区未确认/未安装/损坏受限态下，仅允许已存在的绑定身份登录，严禁新建绑定或自动注册新用户。
		if calStatus != "confirmed" {
			return errOAuthCalendarRestricted
		}
		err = tx.Where("email = ?", info.Email).First(&user).Error
		if err == nil {
			if !user.Enabled {
				return fmt.Errorf("matched user is disabled")
			}
			if !user.EmailVerified {
				return fmt.Errorf("email already belongs to an unverified local account; complete email verification, sign in to the original account, or use account recovery before linking OAuth")
			}
			if err := updateOAuthUserProfile(tx, &user, info); err != nil {
				return err
			}
		} else if errors.Is(err, gorm.ErrRecordNotFound) {
			settings, err := appdb.EnsureLoginSettings(tx)
			if err != nil {
				return err
			}
			if !settings.RegistrationOpen {
				return errOAuthRegistrationDisabled
			}
			password, err := randomURLToken(32)
			if err != nil {
				return err
			}
			hash, err := auth.HashSecret(password)
			if err != nil {
				return err
			}
			user = models.User{
				Email:         info.Email,
				Nickname:      oauthNickname(info.Name, info.Email),
				AvatarURL:     info.AvatarURL,
				PasswordHash:  hash,
				EmailVerified: true,
				Role:          models.UserRoleUser,
				Enabled:       true,
				DailyLimit:    1000,
				TotalLimit:    0,
			}
			if err := markNewUserOnboardingRequired(tx, &user); err != nil {
				return err
			}
			if err := tx.Create(&user).Error; err != nil {
				return err
			}
			isNew = true
		} else {
			return err
		}
		identity = models.OAuthIdentity{
			UserID:      user.ID,
			Provider:    provider,
			ProviderUID: info.ProviderUID,
			TokenExpiry: token.Expiry,
		}
		return tx.Create(&identity).Error
	})
	if err != nil {
		return nil, false, err
	}
	h.audit("oauth.login", user.Email, provider, "")
	return &user, isNew, nil
}

func (h *Handler) bindOAuthIdentity(userID uint, provider string, info OAuthUserInfo, token oauthToken) (*models.User, error) {
	info.ProviderUID = strings.TrimSpace(info.ProviderUID)
	info.Email = strings.ToLower(strings.TrimSpace(info.Email))
	info.Name = strings.TrimSpace(info.Name)
	info.AvatarURL = sanitizeOAuthAvatarURL(info.AvatarURL)
	if info.ProviderUID == "" {
		return nil, fmt.Errorf("oauth provider did not return a user id")
	}
	if !strings.Contains(info.Email, "@") {
		return nil, fmt.Errorf("oauth provider did not return a verified email")
	}
	var user models.User
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		var existing models.OAuthIdentity
		if err := tx.Where("user_id = ? AND provider = ?", userID, provider).First(&existing).Error; err == nil {
			return fmt.Errorf("already bound to this account")
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := tx.Where("provider = ? AND provider_uid = ?", provider, info.ProviderUID).First(&existing).Error; err == nil {
			if existing.UserID == userID {
				return fmt.Errorf("already bound to this account")
			}
			return fmt.Errorf("this %s account is already bound to another user", provider)
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := tx.First(&user, "id = ? AND enabled = ?", userID, true).Error; err != nil {
			return fmt.Errorf("user not found or disabled")
		}
		if err := updateOAuthUserProfile(tx, &user, info); err != nil {
			return err
		}
		identity := models.OAuthIdentity{
			UserID:      userID,
			Provider:    provider,
			ProviderUID: info.ProviderUID,
			TokenExpiry: token.Expiry,
		}
		return tx.Create(&identity).Error
	}); err != nil {
		return nil, err
	}
	return &user, nil
}

func appendOAuthQuery(redirect, key, value string) string {
	sep := "?"
	if strings.Contains(redirect, "?") {
		sep = "&"
	}
	return redirect + sep + url.QueryEscape(key) + "=" + url.QueryEscape(value)
}

func oauthRegistrationClosedRedirect(provider string) string {
	redirect := appendOAuthQuery("/#/login", "oauth_error", "registration_closed")
	return appendOAuthQuery(redirect, "oauth_provider", provider)
}

func updateOAuthUserProfile(tx *gorm.DB, user *models.User, info OAuthUserInfo) error {
	updates := map[string]any{"email_verified": true}
	user.EmailVerified = true
	if strings.TrimSpace(user.Nickname) == "" {
		if nickname := oauthNickname(info.Name, info.Email); nickname != "" {
			updates["nickname"] = nickname
			user.Nickname = nickname
		}
	}
	if avatarURL := sanitizeOAuthAvatarURL(info.AvatarURL); avatarURL != "" && avatarURL != user.AvatarURL {
		updates["avatar_url"] = avatarURL
		user.AvatarURL = avatarURL
	}
	return tx.Model(user).Updates(updates).Error
}

func (h *Handler) encodeOAuthStateCookie(record oauthStateCookie) (string, error) {
	raw, err := json.Marshal(record)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	signature := signOAuthPayload(h.oauthHMACKey(), payload)
	return payload + "." + signature, nil
}

func (h *Handler) decodeOAuthStateCookie(value string) (oauthStateCookie, bool) {
	payload, signature, found := strings.Cut(value, ".")
	if !found || payload == "" || signature == "" {
		return oauthStateCookie{}, false
	}
	if !hmac.Equal([]byte(signature), []byte(signOAuthPayload(h.oauthHMACKey(), payload))) {
		return oauthStateCookie{}, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return oauthStateCookie{}, false
	}
	var record oauthStateCookie
	if err := json.Unmarshal(raw, &record); err != nil {
		return oauthStateCookie{}, false
	}
	if record.ExpiresAt < time.Now().Unix() {
		return oauthStateCookie{}, false
	}
	return record, true
}

func (h *Handler) oauthHMACKey() []byte {
	if len(h.Sessions.Secret) > 0 {
		return h.Sessions.Secret
	}
	return []byte("oauth-state:" + h.Config.SessionSecret)
}

func signOAuthPayload(key []byte, payload string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (h *Handler) consumeOAuthState(c *gin.Context, provider string) (oauthStateCookie, bool) {
	name := oauthStateCookieName(provider)
	value, err := c.Cookie(name)
	setOAuthCookie(c, name, "", -time.Hour)
	if err != nil || value == "" {
		return oauthStateCookie{}, false
	}
	return h.decodeOAuthStateCookie(value)
}

func oauthStateCookieName(provider string) string {
	return "jovemail_oauth_state_" + provider
}

func setOAuthCookie(c *gin.Context, name, value string, ttl time.Duration) {
	maxAge := int(ttl.Seconds())
	if ttl < 0 {
		maxAge = -1
	}
	isSecure := c.Request.TLS != nil || strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https")
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(name, value, maxAge, "/", "", isSecure, true)
}

func sanitizeOAuthRedirect(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "/"
	}
	if strings.HasPrefix(value, "#") {
		return "/" + value
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.IsAbs() || parsed.Host != "" || !strings.HasPrefix(value, "/") || strings.HasPrefix(value, "//") {
		return "/"
	}
	return value
}

type oauthIdentityDTO struct {
	Provider string `json:"provider"`
	Name     string `json:"name"`
	BoundAt  string `json:"bound_at"`
}

func (h *Handler) listUserOAuthIdentities(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var identities []models.OAuthIdentity
	if err := h.DB.Where("user_id = ?", user.ID).Find(&identities).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	metas := oauthProviderMetas()
	nameByProvider := make(map[string]string, len(metas))
	for _, meta := range metas {
		nameByProvider[meta.Provider] = meta.Name
	}
	result := make([]oauthIdentityDTO, 0, len(identities))
	for _, idt := range identities {
		name := nameByProvider[idt.Provider]
		if name == "" {
			name = idt.Provider
		}
		result = append(result, oauthIdentityDTO{
			Provider: idt.Provider,
			Name:     name,
			BoundAt:  idt.CreatedAt.Format(time.RFC3339),
		})
	}
	ok(c, result)
}

func (h *Handler) unbindUserOAuthIdentity(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	provider := strings.ToLower(strings.TrimSpace(c.Param("provider")))
	if _, known := knownOAuthProvider(provider); !known {
		fail(c, http.StatusNotFound, "oauth provider not found")
		return
	}
	var identity models.OAuthIdentity
	if err := h.DB.Where("user_id = ? AND provider = ?", user.ID, provider).First(&identity).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "no bound identity for this provider")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if err := h.DB.Where("user_id = ? AND provider = ?", user.ID, provider).Delete(&models.OAuthIdentity{}).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("oauth.unbind", user.Email, provider, "")
	ok(c, gin.H{"provider": provider, "unbound": true})
}

func randomURLToken(size int) (string, error) {
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}
