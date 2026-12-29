package httpapi

import (
	"log/slog"
	"net/http"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
)

const apiKeyContext = "api_key"
const internalErrorMessage = "internal server error"

// quotaExhaustedCode 是结构化 429 信封的机器可读错误码。
const quotaExhaustedCode = "QUOTA_EXHAUSTED"

// quotaUpgradeURL 是达限后的升级出路（前端定价页 hash 路由）。
const quotaUpgradeURL = "#/pricing"

type quotaInfo struct {
	Name  string `json:"name"`
	Used  int64  `json:"used"`
	Limit int64  `json:"limit"`
}

type quotaUpgrade struct {
	URL string `json:"url"`
}

type envelope struct {
	Success bool              `json:"success"`
	Data    any               `json:"data"`
	Error   any               `json:"error"`
	Usage   map[string]string `json:"usage,omitempty"`
	// 结构化 429 附加字段：仅配额超限时出现；error 仍为字符串以兼容既有客户端。
	Code    string        `json:"code,omitempty"`
	Quota   *quotaInfo    `json:"quota,omitempty"`
	ResetAt *time.Time    `json:"reset_at,omitempty"`
	Upgrade *quotaUpgrade `json:"upgrade,omitempty"`
}

func ok(c *gin.Context, data any) {
	writeJSON(c, http.StatusOK, data)
}

func publicOK(c *gin.Context, data any) {
	writeJSON(c, http.StatusOK, data)
}

func webOK(c *gin.Context, data any) {
	writeJSON(c, http.StatusOK, data)
}

func respond(c *gin.Context, publicData, webData any) {
	if currentAPIKey(c) != nil {
		publicOK(c, publicData)
		return
	}
	webOK(c, webData)
}

func writeJSON(c *gin.Context, status int, data any) {
	// 先结算再生成 usage，失败响应不预加本次用量。
	if w, ok := c.Writer.(*meteredWriter); ok && !w.finish(status >= 200 && status < 300) {
		return
	}
	c.JSON(status, envelope{
		Success: true,
		Data:    data,
		Error:   nil,
		Usage:   usage(c),
	})
}

func created(c *gin.Context, data any) {
	writeJSON(c, http.StatusCreated, data)
}

func fail(c *gin.Context, status int, message string) {
	if status >= http.StatusInternalServerError {
		logInternalHTTPError(c, status, message)
		message = publicServerErrorMessage(status)
	}
	c.JSON(status, envelope{
		Success: false,
		Data:    nil,
		Error:   message,
		Usage:   usage(c),
	})
}

func failWithCode(c *gin.Context, status int, code, message string) {
	failWithCodeData(c, status, code, message, nil)
}

func failWithCodeData(c *gin.Context, status int, code, message string, data any) {
	if status >= http.StatusInternalServerError {
		logInternalHTTPError(c, status, message)
		message = publicServerErrorMessage(status)
		data = nil
	}
	c.JSON(status, envelope{
		Success: false,
		Data:    data,
		Error:   message,
		Code:    code,
		Usage:   usage(c),
	})
}

func publicServerErrorMessage(status int) string {
	if message := http.StatusText(status); message != "" {
		return message
	}
	return internalErrorMessage
}

// quotaExhaustedMessage 返回维度对应的人类可读文案；既有文案保持不变，
// 结构化信息由 code/quota/reset_at/upgrade 字段承载。
func quotaExhaustedMessage(dim quota.Dimension) string {
	switch dim {
	case quota.DimAPICallDaily:
		return "user daily quota exceeded"
	case quota.DimAPICallTotal:
		return "user total quota exceeded"
	case quota.DimAPICallMonthly:
		return "user monthly quota exceeded"
	case quota.DimStorageBytes:
		return "存储空间已用完"
	case quota.DimMailboxesTotal:
		return "邮箱总数已达上限"
	case quota.DimDomainMailboxDaily:
		return "今日域名开箱额度已用完"
	case quota.DimDomainRPS:
		return "域名邮箱请求过快"
	case quota.DimAdvancedLeaseTotal:
		return "本站高级租约已满"
	case quota.DimAdvancedLeaseDaily:
		return "今日本站高级租约额度已用完"
	case quota.DimAdvancedRPS:
		return "本站高级请求过快"
	default:
		return "quota exceeded"
	}
}

// failQuota 输出结构化 429 信封：error 文案 + code + quota{name,used,limit}
// + reset_at + upgrade 出路，供前端做升级引导与倒计时。
func failQuota(c *gin.Context, exhausted *quota.ErrQuotaExhausted) {
	if exhausted == nil {
		exhausted = &quota.ErrQuotaExhausted{}
	}
	var resetAt *time.Time
	if !exhausted.ResetAt.IsZero() {
		value := exhausted.ResetAt
		resetAt = &value
	}
	c.JSON(http.StatusTooManyRequests, envelope{
		Success: false,
		Data:    nil,
		Error:   quotaExhaustedMessage(exhausted.Dimension),
		Usage:   usage(c),
		Code:    quotaExhaustedCode,
		Quota: &quotaInfo{
			Name:  string(exhausted.Dimension),
			Used:  exhausted.Used,
			Limit: exhausted.Limit,
		},
		ResetAt: resetAt,
		Upgrade: &quotaUpgrade{URL: quotaUpgradeURL},
	})
}

func logInternalHTTPError(c *gin.Context, status int, message string) {
	method := ""
	path := ""
	if c != nil && c.Request != nil {
		method = c.Request.Method
		if c.Request.URL != nil {
			path = c.Request.URL.RequestURI()
		}
	}
	slog.Error("http 5xx response redacted", "status", status, "method", method, "path", path, "error", message, "request_id", requestID(c))
}

func usage(c *gin.Context) map[string]string {
	value, exists := c.Get(apiKeyContext)
	if !exists {
		return nil
	}
	key, _ := value.(*models.APIKey)
	cal, now := siteCalendarFromContext(c)
	values := auth.UsageForWithCalendar(key, cal, now)
	if len(values) == 0 {
		return nil
	}
	return values
}
