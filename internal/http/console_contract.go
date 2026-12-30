package httpapi

import (
	"net/http"
	"strings"

	"jovemail/internal/apispec"

	"github.com/gin-gonic/gin"
)

const (
	// ConsoleContractHeader 是控制台内部请求携带的版本握手头。
	ConsoleContractHeader = apispec.ConsoleContractHeader
	// ConsoleContractVersion 是当前服务端要求的控制台配套契约版本。
	ConsoleContractVersion = apispec.ConsoleContractVersion
	// ErrorCodeClientVersionMismatch 是错版或缺头时的标准机器可读错误码。
	ErrorCodeClientVersionMismatch = apispec.ErrorCodeClientVersionMismatch
	// ErrorCodeVersionConflict 是授权或配置并发修订冲突时的标准错误码。
	ErrorCodeVersionConflict = apispec.ErrorCodeVersionConflict
	// ErrorCodeEpayInFlightOrders 表示存在未完成或处于回调补偿期内的易支付订单，禁止修改易支付配置。
	ErrorCodeEpayInFlightOrders = apispec.ErrorCodeEpayInFlightOrders
	// ErrorCodeIdempotencyConflict 表示相同幂等意图号携带了不同的请求参数指纹。
	ErrorCodeIdempotencyConflict = apispec.ErrorCodeIdempotencyConflict
	// ErrorCodePreviewExpired 表示跨页刷新预览令牌已过期，需重新预览确认。
	ErrorCodePreviewExpired = "PREVIEW_EXPIRED"
	// ErrorCodeTargetScopeChanged 表示确认期间目标集合成员已变化（含同数换人），需重新预览确认。
	ErrorCodeTargetScopeChanged = "TARGET_SCOPE_CHANGED"
	// ErrorCodeExportEmptyResult 表示当前筛选或选择下零匹配，拒绝受理导出且不扩大范围。
	ErrorCodeExportEmptyResult = "EXPORT_EMPTY_RESULT"
	// ErrorCodeExportScopeChanged 表示所选导出目标不在当前页或已变化，拒绝受理。
	ErrorCodeExportScopeChanged = "EXPORT_SCOPE_CHANGED"
	// ErrorCodeExportScopeRevoked 表示导出目标或父对象授权已失效，整份拒绝。
	ErrorCodeExportScopeRevoked = "EXPORT_SCOPE_REVOKED"
	// ErrorCodeExportFileExpired 表示导出成品已过期，不可下载且不复活。
	ErrorCodeExportFileExpired = "EXPORT_FILE_EXPIRED"
	// ErrorCodeExportNotReady 表示导出尚未发布完成，暂不可下载。
	ErrorCodeExportNotReady = "EXPORT_NOT_READY"
)

const consoleContractMismatchMessage = "client version mismatch, please refresh the page"

func matchesConsoleContract(c *gin.Context) bool {
	return strings.TrimSpace(c.GetHeader(ConsoleContractHeader)) == ConsoleContractVersion
}

func failConsoleContractMismatch(c *gin.Context) {
	failWithCode(c, http.StatusConflict, ErrorCodeClientVersionMismatch, consoleContractMismatchMessage)
}

// requireConsoleContract 为控制台内部写请求及已登录会话的共享写请求提供版本握手保护：
//   - 绝不拦截公开元数据、公开分享、外部回调、匿名登录/注册/安装入口、登出以及任意 API Key 请求；
//   - 对管理与个人内部写端点，先按既有规则完成权限隐匿(404)/登录校验(401)，
//     再于任何业务副作用前校验 X-Console-Contract，缺头或错版一律返回 409 CLIENT_VERSION_MISMATCH；
//   - 对已登录会话访问共享写端点，同样强制校验 X-Console-Contract（封堵旧控制台缺头绕过），
//     而未登录或携带有效 API Key 的公开调用不受影响。
func (h *Handler) requireConsoleContract() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !isUnsafeMethod(c.Request.Method) {
			c.Next()
			return
		}
		fullPath := c.FullPath()
		if fullPath == "" || !strings.HasPrefix(fullPath, "/api/") {
			c.Next()
			return
		}
		// API Key 自动化与任务 Key 请求永不附加控制台版本门槛。
		if currentAPIKey(c) != nil {
			c.Next()
			return
		}
		contract, declared := lookupRouteContract(c.Request.Method, fullPath)
		if !declared {
			// 未声明的管理/DNS 写路径先隐匿 404，绝不早于管理门禁暴露 409。
			if strings.HasPrefix(fullPath, "/api/admin/") || strings.HasPrefix(fullPath, "/api/dns-") {
				apiRouteNotFound(c)
				c.Abort()
				return
			}
			// 其余未声明写路径按 fail-closed 保护已登录会话。
			if currentUser(c) != nil && !matchesConsoleContract(c) {
				failConsoleContractMismatch(c)
				c.Abort()
				return
			}
			c.Next()
			return
		}
		if !contract.RequireConsoleContract {
			c.Next()
			return
		}

		user := currentUser(c)
		switch contract.Surface {
		case SurfaceConsoleAdmin:
			if !canManageRoute(user, c.Request.Method, fullPath) {
				apiRouteNotFound(c)
				c.Abort()
				return
			}
		case SurfaceConsoleSession:
			if user == nil {
				fail(c, http.StatusUnauthorized, "login required")
				c.Abort()
				return
			}
		case SurfaceSharedConsolePublic:
			if user == nil {
				c.Next()
				return
			}
		}

		if !matchesConsoleContract(c) {
			failConsoleContractMismatch(c)
			c.Abort()
			return
		}
		c.Next()
	}
}
