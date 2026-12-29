package httpapi

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/observability"
	"jovemail/internal/ratelimit"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"golang.org/x/time/rate"
)

const userContext = "user"
const apiKeyUserContext = "api_key_user" //nolint:gosec // G101: Gin 上下文键名常量，非凭据
const noIndexRobotsTag = "noindex, nofollow, noarchive"
const requestIDContext = "request_id"
const requestIDHeader = "X-Request-ID"

func (h *Handler) requestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := strings.TrimSpace(c.GetHeader(requestIDHeader))
		if id == "" || len(id) > 128 {
			id = uuid.NewString()
		}
		c.Set(requestIDContext, id)
		c.Header(requestIDHeader, id)
		c.Next()
	}
}

func (h *Handler) httpMetrics() gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		observability.ObserveHTTPRequest(c.Request.Method, rateLimitRoute(c), c.Writer.Status(), time.Since(start))
	}
}

func requestID(c *gin.Context) string {
	if c == nil {
		return ""
	}
	value, _ := c.Get(requestIDContext)
	id, _ := value.(string)
	return id
}

func (h *Handler) loadSession() gin.HandlerFunc {
	return func(c *gin.Context) {
		cookie, err := c.Cookie("jovemail_session")
		if err != nil || cookie == "" {
			c.Next()
			return
		}
		claims, err := h.Sessions.Verify(cookie)
		if err != nil {
			slog.Warn("session verify failed", "error", err)
			clearSessionCookie(c)
			c.Next()
			return
		}
		var user models.User
		if err := h.DB.First(&user, "id = ? AND enabled = ?", claims.UserID, true).Error; err == nil {
			c.Set(userContext, &user)
		} else {
			clearSessionCookie(c)
		}
		c.Next()
	}
}

func (h *Handler) optionalAPIKey() gin.HandlerFunc {
	return func(c *gin.Context) {
		// 未匹配路由或非 API Key 授权平面一律忽略 X-API-Key，交给后续路由与鉴权处理，不消耗调用额度。
		fullPath := c.FullPath()
		if fullPath == "" {
			c.Next()
			return
		}
		contract, declared := lookupRouteContract(c.Request.Method, fullPath)
		if !declared || (contract.Auth != AuthModeSessionOrAPIKey && contract.Auth != AuthModeBatchTaskKey) {
			c.Next()
			return
		}
		plain := strings.TrimSpace(c.GetHeader("X-API-Key"))
		if plain == "" && h.Config.AllowAPIKeyQueryParam {
			plain = strings.TrimSpace(c.Query("api_key"))
			if plain != "" {
				c.Header("X-API-Key-Warning", "query-string-detected")
			}
		}
		if plain == "" {
			c.Next()
			return
		}
		if !h.authenticateAPIKeyRequest(c, plain) {
			c.Abort()
			return
		}
		h.meteredRequest(c)
	}
}

func (h *Handler) allowAPIKeyAuthAttempt(c *gin.Context) bool {
	limiter := h.ensureRateLimiter()
	route := rateLimitRoute(c)
	ip := c.ClientIP()
	if !limiter.Allow("api-key-auth:global:"+route, rate.Limit(50), 200) {
		return false
	}
	return limiter.Allow("api-key-auth:ip:"+ip+":"+route, rate.Limit(5), 20)
}

func (h *Handler) logAPIKeyAuthFailure(c *gin.Context, plain string, err error) {
	slog.Warn(
		"api key auth failed",
		"fingerprint", apiKeyAttemptFingerprint(plain),
		"ip", c.ClientIP(),
		"path", c.Request.URL.Path,
		"reason", err.Error(),
		"request_id", requestID(c),
	)
}

func (h *Handler) authenticateAPIKeyRequest(c *gin.Context, plain string) bool {
	if !h.allowAPIKeyAuthAttempt(c) {
		fail(c, http.StatusTooManyRequests, "rate limit exceeded")
		return false
	}
	key, err := h.apiKeyService().Authenticate(plain)
	if err != nil {
		h.logAPIKeyAuthFailure(c, plain, err)
		status := http.StatusUnauthorized
		if errors.Is(err, auth.ErrAPIKeyDisabled) || errors.Is(err, auth.ErrAPIKeyExpired) {
			status = http.StatusForbidden
		}
		fail(c, status, err.Error())
		return false
	}
	if !allowedKeyOperation(c, key) {
		fail(c, http.StatusForbidden, "operation not delegated to this api key")
		return false
	}
	if key.OwnerID != nil {
		var owner models.User
		if err := h.DB.First(&owner, "id = ? AND enabled = ?", *key.OwnerID, true).Error; err != nil {
			fail(c, http.StatusForbidden, "api key owner disabled or not found")
			return false
		}
		c.Set(apiKeyUserContext, &owner)
	}
	c.Set(apiKeyContext, key)
	return true
}

func apiKeyAttemptFingerprint(plain string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(plain)))
	return hex.EncodeToString(sum[:])[:16]
}

func (h *Handler) securityHeaders() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("X-Frame-Options", "DENY")
		c.Header("X-XSS-Protection", "0")
		c.Header("Referrer-Policy", "strict-origin-when-cross-origin")
		c.Header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		c.Header("Content-Security-Policy", "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; frame-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; connect-src 'self' https://cloudflareinsights.com")
		if h.shouldNoIndexRequest(c.Request.URL) {
			c.Header("X-Robots-Tag", noIndexRobotsTag)
		}
		c.Next()
	}
}

func (h *Handler) shouldNoIndexRequest(requestURL *url.URL) bool {
	if requestURL != nil && hasSensitiveIndexingQuery(requestURL.Query()) {
		return true
	}
	pathValue := ""
	if requestURL != nil {
		pathValue = requestURL.Path
	}
	return shouldNoIndexPath(pathValue, h.publicIndexingMode())
}

func (h *Handler) publicIndexingMode() string {
	if h == nil {
		return config.PublicIndexingLanding
	}
	return config.NormalizePublicIndexing(h.Config.PublicIndexing)
}

func hasSensitiveIndexingQuery(values url.Values) bool {
	if values == nil {
		return false
	}
	for key := range values {
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "key", "api_key":
			return true
		}
	}
	return false
}

func shouldNoIndexPath(pathValue, publicIndexing string) bool {
	pathValue = canonicalIndexingPath(pathValue)
	if isCrawlerResourcePath(pathValue) {
		return false
	}
	switch config.NormalizePublicIndexing(publicIndexing) {
	case config.PublicIndexingNone:
		return true
	case config.PublicIndexingDocs:
		return !isDocsIndexingPath(pathValue)
	default:
		return !isPublicMarketingPath(pathValue)
	}
}

func canonicalIndexingPath(pathValue string) string {
	pathValue = strings.ToLower(strings.TrimSpace(pathValue))
	pathValue = strings.TrimRight(pathValue, "/")
	if pathValue == "" {
		return "/"
	}
	return pathValue
}

func isCrawlerResourcePath(pathValue string) bool {
	switch pathValue {
	case "/robots.txt", "/sitemap.xml", "/brand-logo.svg", "/favicon.ico", "/assets":
		return true
	default:
		return strings.HasPrefix(pathValue, "/assets/")
	}
}

func isPublicMarketingPath(pathValue string) bool {
	switch pathValue {
	case "/", "/pricing", "/docs", "/faq", "/blog", "/stats":
		return true
	default:
		return strings.HasPrefix(pathValue, "/blog/")
	}
}

func isDocsIndexingPath(pathValue string) bool {
	if isPublicMarketingPath(pathValue) {
		return true
	}
	switch pathValue {
	case "/api/health", "/api/version", "/api/docs.md", "/api/openapi.json", "/api/openapi.yaml", "/api/skill.md":
		return true
	default:
		return false
	}
}

func (h *Handler) cors() gin.HandlerFunc {
	return func(c *gin.Context) {
		if h.Config.AllowedOrigin != "" {
			c.Header("Access-Control-Allow-Origin", h.Config.AllowedOrigin)
			c.Header("Access-Control-Allow-Credentials", "true")
			c.Header("Vary", "Origin")
			c.Header("Access-Control-Allow-Headers", h.corsAllowedHeaders())
			c.Header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			if c.Request.Method == http.MethodOptions {
				c.AbortWithStatus(http.StatusNoContent)
				return
			}
		}
		c.Next()
	}
}

func (h *Handler) corsAllowedHeaders() string {
	return "Content-Type, X-API-Key, " + ConsoleContractHeader
}

func (h *Handler) requireSameOriginSessionWrite() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !isUnsafeMethod(c.Request.Method) || currentUser(c) == nil || currentAPIKey(c) != nil {
			c.Next()
			return
		}
		if h.requestHasSameOrigin(c) {
			c.Next()
			return
		}
		fail(c, http.StatusForbidden, "same-origin request required")
		c.Abort()
	}
}

func isUnsafeMethod(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

func (h *Handler) requestHasSameOrigin(c *gin.Context) bool {
	if origin := strings.TrimSpace(c.GetHeader("Origin")); origin != "" {
		return h.sameOriginAllowed(c, origin)
	}
	if referer := strings.TrimSpace(c.GetHeader("Referer")); referer != "" {
		return h.sameOriginAllowed(c, referer)
	}
	return strings.EqualFold(strings.TrimSpace(c.GetHeader("Sec-Fetch-Site")), "same-origin")
}

func (h *Handler) sameOriginAllowed(c *gin.Context, raw string) bool {
	candidate, err := url.Parse(raw)
	if err != nil || candidate.Scheme == "" || candidate.Host == "" {
		return false
	}
	if base := strings.TrimSpace(h.Config.PublicBaseURL); base != "" {
		if publicURL, err := url.Parse(base); err == nil && publicURL.Scheme != "" && publicURL.Host != "" && sameOrigin(candidate, publicURL) {
			return true
		}
	}
	return sameRequestOrigin(candidate, requestOrigin(c))
}

func sameOrigin(a, b *url.URL) bool {
	return strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

func sameRequestOrigin(candidate *url.URL, requestURL *url.URL) bool {
	return requestURL != nil && sameOrigin(candidate, requestURL)
}

func requestOrigin(c *gin.Context) *url.URL {
	scheme := "http"
	if c.Request.TLS != nil || strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	host := strings.TrimSpace(c.Request.Host)
	if host == "" {
		return nil
	}
	return &url.URL{Scheme: scheme, Host: host}
}

func (h *Handler) perAPIRateLimit(limit rate.Limit, burst int) gin.HandlerFunc {
	return func(c *gin.Context) {
		identifier := h.rateLimitSubject(c)
		if identifier == "" {
			c.Next()
			return
		}
		if !h.ensureRateLimiter().Allow("api:"+identifier+":"+rateLimitRoute(c), limit, burst) {
			fail(c, http.StatusTooManyRequests, "rate limit exceeded")
			c.Abort()
			return
		}
		c.Next()
	}
}

func (h *Handler) perIPRateLimit(limit rate.Limit, burst int) gin.HandlerFunc {
	return func(c *gin.Context) {
		identifier := "ip:" + c.ClientIP()
		if !h.ensureRateLimiter().Allow(identifier+":"+rateLimitRoute(c), limit, burst) {
			fail(c, http.StatusTooManyRequests, "rate limit exceeded")
			c.Abort()
			return
		}
		c.Next()
	}
}

func (h *Handler) ensureRateLimiter() *ratelimit.Limiter {
	h.rateLimiterOnce.Do(func() {
		if h.RateLimiter == nil {
			h.RateLimiter = ratelimit.New()
		}
	})
	return h.RateLimiter
}

func (h *Handler) rateLimitSubject(c *gin.Context) string {
	if key := currentAPIKey(c); key != nil {
		return fmt.Sprintf("key:%d", key.ID)
	}
	if user := currentUser(c); user != nil {
		return fmt.Sprintf("user:%d", user.ID)
	}
	return "ip:" + c.ClientIP()
}

func rateLimitRoute(c *gin.Context) string {
	if path := c.FullPath(); path != "" {
		return c.Request.Method + ":" + path
	}
	return c.Request.Method + ":" + c.Request.URL.Path
}

func (h *Handler) requireAdmin(c *gin.Context) bool {
	_, ok := h.requireAdminSession(c)
	return ok
}

func (h *Handler) requireSameOriginSessionRead(c *gin.Context) bool {
	if h.requestHasSameOrigin(c) {
		return true
	}
	fail(c, http.StatusForbidden, "same-origin request required")
	return false
}

func (h *Handler) requireAdminSession(c *gin.Context) (*models.User, bool) {
	user := currentUser(c)
	if currentAPIKey(c) == nil && canManageRoute(user, c.Request.Method, c.FullPath()) {
		return user, true
	}
	apiRouteNotFound(c)
	return nil, false
}

func (h *Handler) requireAdminSessionMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if _, ok := h.requireAdminSession(c); !ok {
			c.Abort()
			return
		}
		c.Next()
	}
}

func (h *Handler) requireLogin(c *gin.Context) (*models.User, bool) {
	user := currentUser(c)
	if user == nil {
		fail(c, http.StatusUnauthorized, "login required")
		return nil, false
	}
	return user, true
}

func currentUser(c *gin.Context) *models.User {
	value, exists := c.Get(userContext)
	if !exists {
		return nil
	}
	user, _ := value.(*models.User)
	return user
}

func currentAPIKey(c *gin.Context) *models.APIKey {
	value, exists := c.Get(apiKeyContext)
	if !exists {
		return nil
	}
	key, _ := value.(*models.APIKey)
	return key
}

func currentAPIKeyUser(c *gin.Context) *models.User {
	value, exists := c.Get(apiKeyUserContext)
	if !exists {
		return nil
	}
	user, _ := value.(*models.User)
	return user
}
