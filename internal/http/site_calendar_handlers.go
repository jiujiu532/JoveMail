package httpapi

import (
	"errors"
	"log/slog"
	"net/http"
	"time"

	"jovemail/internal/auth"
	appdb "jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	// ErrorCodeSiteCalendarUnconfirmed 表示旧站升级后尚未确认站点业务时区，已阻断全部业务写入/统计/计费。
	ErrorCodeSiteCalendarUnconfirmed = "SITE_CALENDAR_UNCONFIRMED"
	// ErrorCodeSiteCalendarInvalid 表示库中站点业务时区损坏或规则不可用。
	ErrorCodeSiteCalendarInvalid = "SITE_CALENDAR_INVALID"

	siteCalendarContextKey = "site_calendar"
	siteNowContextKey      = "site_now"
)

// cachedSiteCalendar 将不可变的站点业务日历与其持久化元数据合并缓存，
// 命中后零重复查库。
type cachedSiteCalendar struct {
	cal *localday.Calendar
	row *models.SiteCalendar
}

// SetCalendar 并发安全地将已确认的不可变站点业务日历注入 Handler（测试或预激活启动使用）。
func (h *Handler) SetCalendar(cal *localday.Calendar) {
	h.SetCalendarWithRecord(cal, nil)
}

// SetCalendarWithRecord 并发安全地注入已确认的站点业务日历及其持久化记录。
func (h *Handler) SetCalendarWithRecord(cal *localday.Calendar, row *models.SiteCalendar) {
	if h == nil {
		return
	}
	if cal == nil {
		h.siteCalendar.Store(nil)
		return
	}
	var cloned *models.SiteCalendar
	if row != nil {
		copyRow := *row
		cloned = &copyRow
	}
	h.siteCalendar.Store(&cachedSiteCalendar{cal: cal, row: cloned})
}

// now 返回当前时刻（测试可经 h.Clock 注入可控 FixedClock）。
func (h *Handler) now() time.Time {
	if h != nil && h.Clock != nil {
		return h.Clock.Now()
	}
	return time.Now()
}

// dbWithCalendar 返回附带当前已确认站点业务日历上下文的 *gorm.DB，
// 供 billing / quota / cdk / webhook 事务零重复查库读取站点日历。
func (h *Handler) dbWithCalendar() *gorm.DB {
	if h == nil || h.DB == nil {
		return nil
	}
	return appdb.WithCalendar(h.DB, h.calendar())
}

// apiKeyService 返回绑定了当前已确认站点日历与可控时钟的 APIKeyService 副本（并发安全）。
func (h *Handler) apiKeyService() auth.APIKeyService {
	svc := h.APIKeys
	if svc.DB == nil {
		svc.DB = h.DB
	}
	if cal := h.calendar(); cal != nil {
		svc.Calendar = cal
	}
	if h.Clock != nil {
		svc.Clock = h.Clock
	}
	return svc
}

// siteCalendarState 查询当前站点业务日历状态：
//   - "confirmed"：已加载、校验合法 IANA 时区且已完成后台日历服务激活；
//   - "uninstalled"：空站尚未安装（尚无用户且无 site_calendar）；
//   - "needs_confirmation"：旧站升级态（已有用户但尚无 site_calendar，或激活尚未成功，须阻断业务接口）；
//   - "invalid"：库中 site_calendar 记录损坏或规则不可解析（必须 fail-closed）。
func (h *Handler) siteCalendarState() (string, *localday.Calendar, *models.SiteCalendar, error) {
	return h.siteCalendarStateWithActivation(true)
}

func (h *Handler) siteCalendarStateWithActivation(allowLazyActivate bool) (string, *localday.Calendar, *models.SiteCalendar, error) {
	if h == nil || h.DB == nil {
		if h != nil {
			if cached := h.siteCalendar.Load(); cached != nil && cached.cal != nil {
				return "confirmed", cached.cal, cached.row, nil
			}
		}
		return "uninstalled", nil, nil, nil
	}
	if cached := h.siteCalendar.Load(); cached != nil && cached.cal != nil {
		return "confirmed", cached.cal, cached.row, nil
	}
	cal, row, err := appdb.LoadSiteCalendar(h.DB)
	if err == nil {
		// 若通过离线 CLI 等旁路在运行中写入了 site_calendar，必须先确保 OnCalendarConfirmed 成功激活
		// SMTP/后台日历服务与回填后再放行 HTTP，防止 HTTP 解锁但后台作业停摆的脑裂态。
		if h.OnCalendarConfirmed != nil {
			if !allowLazyActivate {
				return "needs_confirmation", nil, row, nil
			}
			if actErr := h.activateConfirmedCalendar(cal, row); actErr != nil {
				slog.Warn("site business calendar activation pending retry", "business_timezone", cal.Name(), "error", actErr)
				return "needs_confirmation", nil, row, actErr
			}
			return "confirmed", cal, row, nil
		}
		h.SetCalendarWithRecord(cal, row)
		return "confirmed", cal, row, nil
	}
	if errors.Is(err, appdb.ErrSiteCalendarInvalid) {
		return "invalid", nil, row, err
	}
	if errors.Is(err, appdb.ErrSiteCalendarNotConfigured) {
		if h.isInstalled() {
			return "needs_confirmation", nil, nil, err
		}
		return "uninstalled", nil, nil, err
	}
	return "invalid", nil, nil, err
}

// calendar 返回当前 Handler 使用的不可变站点业务日历。
// 生产业务路径已由 requireConfirmedSiteCalendar 中间件阻断未确认/损坏状态；
// 仅在未安装态或无 DB 路由测试中回退到 SystemLocal。
func (h *Handler) calendar() *localday.Calendar {
	if h == nil {
		return localday.SystemLocal()
	}
	return h.calendarWithDB(h.DB)
}

// calendarWithDB 在已有事务上下文（tx）内安全读取站点业务日历，避免 SQLite 单连接池重入死锁。
func (h *Handler) calendarWithDB(db *gorm.DB) *localday.Calendar {
	if h == nil {
		return localday.SystemLocal()
	}
	if cached := h.siteCalendar.Load(); cached != nil && cached.cal != nil {
		return cached.cal
	}
	if db != nil {
		if cal, row, err := appdb.LoadSiteCalendar(db); err == nil && cal != nil {
			if h.OnCalendarConfirmed == nil {
				h.SetCalendarWithRecord(cal, row)
			}
			return cal
		}
	}
	return localday.SystemLocal()
}

// activateConfirmedCalendar 在安装或旧站一次性确认落库后串行执行后置激活：
// 必须先等待 OnCalendarConfirmed（或 RunCalendarBackfills）彻底成功，再原子发布缓存并开放 HTTP；
// 若激活瞬时失败，绝不提前解锁 HTTP，允许安全重试。
func (h *Handler) activateConfirmedCalendar(cal *localday.Calendar, row *models.SiteCalendar) error {
	if cal == nil {
		return appdb.ErrSiteCalendarNotConfigured
	}
	h.calendarActivatingMu.Lock()
	defer h.calendarActivatingMu.Unlock()

	if cached := h.siteCalendar.Load(); cached != nil && cached.cal != nil {
		return nil
	}
	if h.OnCalendarConfirmed != nil {
		if err := h.OnCalendarConfirmed(cal); err != nil {
			return err
		}
	} else if h.DB != nil {
		if err := appdb.RunCalendarBackfills(h.DB, cal, h.now()); err != nil {
			return err
		}
	}
	h.SetCalendarWithRecord(cal, row)
	h.invalidatePublicStatsCache()
	return nil
}

func (h *Handler) invalidatePublicStatsCache() {
	h.publicStatsMu.Lock()
	h.publicStatsCached = nil
	h.publicStatsCachedAt = time.Time{}
	h.publicStatsMu.Unlock()
}

// failCalendarUnavailable 针对站点业务日历未确认/损坏受限态返回安全公开诊断文案（不暴露底层路径或 SQL），
// 并以 warn 级别记录，避免预期受限拦截刷屏 5xx error 告警。
func failCalendarUnavailable(c *gin.Context, status string) {
	code := ErrorCodeSiteCalendarUnconfirmed
	message := "site business timezone must be confirmed by the site owner before continuing"
	if status == "invalid" {
		code = ErrorCodeSiteCalendarInvalid
		message = "site business calendar is invalid or unreadable; restore valid timezone rules"
	}
	slog.Warn("site business calendar guard blocked request",
		"status", http.StatusServiceUnavailable,
		"code", code,
		"method", c.Request.Method,
		"path", c.Request.URL.Path,
		"request_id", requestID(c),
	)
	c.JSON(http.StatusServiceUnavailable, envelope{
		Success: false,
		Data:    nil,
		Error:   message,
		Code:    code,
		Usage:   usage(c),
	})
}

// requireConfirmedSiteCalendar 在旧站升级未知时区（needs_confirmation）或时区损坏（invalid）时，
// 阻断全部业务写入/配额/计费/统计 API 并返回 503 SITE_CALENDAR_UNCONFIRMED / SITE_CALENDAR_INVALID，
// 仅放行健康检查、版本、登录/登出、GET /api/auth/me、GET /api/install/status 及 Root 专属一次性确认端点。
func (h *Handler) requireConfirmedSiteCalendar() gin.HandlerFunc {
	return func(c *gin.Context) {
		if h.DB == nil {
			c.Next()
			return
		}
		path := c.FullPath()
		rawPath := c.Request.URL.Path
		if len(rawPath) < 5 || rawPath[:5] != "/api/" {
			c.Next()
			return
		}
		// 未匹配到已注册路由的请求直接交由 NoRoute 返回 404，不误报 503。
		if path == "" {
			c.Next()
			return
		}

		// 已确认且已激活态走原子指针快路径，避免每次请求重复查库。
		if cached := h.siteCalendar.Load(); cached != nil && cached.cal != nil {
			c.Set(siteCalendarContextKey, cached.cal)
			c.Set(siteNowContextKey, h.now())
			c.Next()
			return
		}

		normalized := normalizeRoutePath(path)
		allowLazyActivate := c.Request.Method != http.MethodPost || normalized != "/api/admin/site-calendar/confirm"
		status, cal, _, _ := h.siteCalendarStateWithActivation(allowLazyActivate)
		if cal != nil {
			c.Set(siteCalendarContextKey, cal)
		}
		c.Set(siteNowContextKey, h.now())

		if status == "confirmed" || status == "uninstalled" {
			c.Next()
			return
		}

		if isSiteCalendarGuardExempt(c.Request.Method, normalized, status) {
			c.Next()
			return
		}

		// 管理面路由保持权限隐匿语义：匿名/普通用户/无权管理员访问仍返回 404，不泄露后台路由。
		if contract, declared := lookupRouteContract(c.Request.Method, normalized); declared && contract.Surface == SurfaceConsoleAdmin {
			if !canManageRoute(currentUser(c), c.Request.Method, normalized) {
				apiRouteNotFound(c)
				c.Abort()
				return
			}
		}

		failCalendarUnavailable(c, status)
		c.Abort()
	}
}

func isSiteCalendarGuardExempt(method, normalizedPath, status string) bool {
	switch method + " " + normalizedPath {
	case http.MethodGet + " /api/health",
		http.MethodGet + " /api/version",
		http.MethodGet + " /api/install/status",
		http.MethodGet + " /api/auth/login-settings",
		http.MethodGet + " /api/oauth/providers",
		http.MethodGet + " /api/brand-icon",
		http.MethodPost + " /api/auth/login",
		http.MethodPost + " /api/auth/logout",
		http.MethodPost + " /api/auth/passkeys/login/start",
		http.MethodPost + " /api/auth/passkeys/login/finish",
		http.MethodGet + " /api/oauth/{provider}/login",
		http.MethodGet + " /api/oauth/{provider}/callback",
		http.MethodGet + " /api/auth/me":
		return true
	case http.MethodPost + " /api/admin/site-calendar/confirm":
		return status == "needs_confirmation"
	default:
		return false
	}
}

// confirmAdminSiteCalendar 是旧站升级后仅限 Root 调用的一次性站点业务时区确认入口。
// 已确认时一律返回 409，绝不提供在线修改已确认时区的后门。
func (h *Handler) confirmAdminSiteCalendar(c *gin.Context) {
	admin, okAdmin := h.requireAdminSession(c)
	if !okAdmin {
		return
	}
	if !admin.IsSiteRoot() {
		apiRouteNotFound(c)
		return
	}
	var input struct {
		BusinessTimezone string `json:"business_timezone"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if _, err := localday.ParseTimezone(input.BusinessTimezone); err != nil {
		fail(c, http.StatusBadRequest, "valid canonical IANA business_timezone is required (for example Asia/Shanghai or UTC)")
		return
	}

	installMu.Lock()
	defer installMu.Unlock()

	status, _, existingRow, _ := h.siteCalendarStateWithActivation(false)
	switch status {
	case "confirmed":
		fail(c, http.StatusConflict, "site business timezone is already confirmed and cannot be modified")
		return
	case "uninstalled":
		fail(c, http.StatusConflict, "site is not installed yet")
		return
	case "invalid":
		fail(c, http.StatusConflict, "site business calendar record is invalid; repair via CLI or backup restore")
		return
	}

	// 若库中已有同值记录但先前激活瞬时失败，支持同值幂等重试激活；试图改写为不同时区一律 409 拒绝。
	if existingRow != nil {
		if existingRow.TimezoneName != input.BusinessTimezone {
			fail(c, http.StatusConflict, "site business timezone is already confirmed and cannot be modified")
			return
		}
		existingCal, err := localday.ParseTimezone(existingRow.TimezoneName)
		if err != nil {
			fail(c, http.StatusConflict, "site business calendar record is invalid; repair via CLI or backup restore")
			return
		}
		if err := h.activateConfirmedCalendar(existingCal, existingRow); err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		ok(c, gin.H{
			"calendar_status":   "confirmed",
			"business_timezone": existingCal.Name(),
			"source":            existingRow.Source,
			"confirmed_at":      existingRow.ConfirmedAt.UTC(),
			"rules_build":       existingRow.RulesBuild,
		})
		return
	}

	adminID := admin.ID
	now := h.now()
	cal, row, err := appdb.ConfirmSiteCalendar(h.DB, input.BusinessTimezone, &adminID, models.SiteCalendarSourceUpgradeConfirm, now)
	if err != nil {
		if errors.Is(err, appdb.ErrSiteCalendarAlreadyConfirmed) {
			fail(c, http.StatusConflict, "site business timezone is already confirmed and cannot be modified")
			return
		}
		if errors.Is(err, localday.ErrInvalidTimezone) {
			fail(c, http.StatusBadRequest, "valid canonical IANA business_timezone is required")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if err := h.activateConfirmedCalendar(cal, row); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("site_calendar.confirm", actor(c), cal.Name(), "source="+row.Source)
	ok(c, gin.H{
		"calendar_status":   "confirmed",
		"business_timezone": cal.Name(),
		"source":            row.Source,
		"confirmed_at":      row.ConfirmedAt.UTC(),
		"rules_build":       row.RulesBuild,
	})
}

func siteCalendarFromContext(c *gin.Context) (*localday.Calendar, time.Time) {
	var cal *localday.Calendar
	var now time.Time
	if c != nil {
		if raw, exists := c.Get(siteCalendarContextKey); exists {
			cal, _ = raw.(*localday.Calendar)
		}
		if raw, exists := c.Get(siteNowContextKey); exists {
			now, _ = raw.(time.Time)
		}
	}
	if cal == nil {
		cal = localday.SystemLocal()
	}
	if now.IsZero() {
		now = time.Now()
	}
	return cal, now
}
