package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/apispec"
	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/config"
	"jovemail/internal/events"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/ratelimit"

	"github.com/gin-gonic/gin"
)

// expectedAdminRouteScopes 是独立于 routeContracts 的管理/DNS/version-check 路由权限基准表（共 114 条：
// 104 /api/admin/* + 9 /api/dns-* + 1 GET /api/version/check）。
// 用于打破 routeContracts 自证循环，确保每次路由权限改动均须显式对齐。
var expectedAdminRouteScopes = map[routeContractKey]string{
	// Root 专属版本更新检查（1 条）
	{method: http.MethodGet, path: "/api/version/check"}: "root",

	// DNS 服务商管理（9 条）
	{method: http.MethodGet, path: "/api/dns-providers"}:                   models.AdminDNS,
	{method: http.MethodGet, path: "/api/dns-providers/{id}"}:              models.AdminDNS,
	{method: http.MethodPost, path: "/api/dns-providers"}:                  models.AdminDNS,
	{method: http.MethodPost, path: "/api/dns-providers/{id}/validate"}:    models.AdminDNS,
	{method: http.MethodGet, path: "/api/dns-providers/{id}/zones"}:        models.AdminDNS,
	{method: http.MethodGet, path: "/api/dns-providers/{id}/records"}:      models.AdminDNS,
	{method: http.MethodPost, path: "/api/dns-providers/{id}/change-sets"}: models.AdminDNS,
	{method: http.MethodPost, path: "/api/dns-change-sets/{id}/apply"}:     models.AdminDNS,
	{method: http.MethodGet, path: "/api/dns-change-sets"}:                 models.AdminDNS,

	// Overview（3 条）
	{method: http.MethodGet, path: "/api/admin/stats"}:            models.AdminOverview,
	{method: http.MethodGet, path: "/api/admin/stats/timeseries"}: models.AdminOverview,
	{method: http.MethodGet, path: "/api/admin/quota-alerts"}:     models.AdminOverview,

	// Users（12 条：2 users + 10 root）
	{method: http.MethodGet, path: "/api/admin/users"}:                                               models.AdminUsers,
	{method: http.MethodPost, path: "/api/admin/users"}:                                              "root",
	{method: http.MethodGet, path: "/api/admin/users/{id}/api-keys"}:                                 "root",
	{method: http.MethodPost, path: "/api/admin/users/{id}/api-keys/{key_id}/reveal"}:                "root",
	{method: http.MethodPatch, path: "/api/admin/users/{id}"}:                                        models.AdminUsers,
	{method: http.MethodPut, path: "/api/admin/users/{id}/authorization"}:                            "root",
	{method: http.MethodGet, path: "/api/admin/users/{id}/entitlements"}:                             "root",
	{method: http.MethodPost, path: "/api/admin/users/{id}/manual-grants/preview"}:                   "root",
	{method: http.MethodPost, path: "/api/admin/users/{id}/manual-grants"}:                           "root",
	{method: http.MethodPost, path: "/api/admin/users/{id}/manual-grants/{grant_id}/revoke-preview"}: "root",
	{method: http.MethodPost, path: "/api/admin/users/{id}/manual-grants/{grant_id}/revoke"}:         "root",
	{method: http.MethodDelete, path: "/api/admin/users/{id}"}:                                       "root",

	// Domains & Site Domains & Domain Check（11 条：10 domains + 1 root）
	{method: http.MethodGet, path: "/api/admin/domain-health"}:           models.AdminDomains,
	{method: http.MethodPost, path: "/api/admin/domains/{id}/check-mx"}:  models.AdminDomains,
	{method: http.MethodPatch, path: "/api/admin/domains/{id}"}:          models.AdminDomains,
	{method: http.MethodDelete, path: "/api/admin/domains/{id}"}:         "root",
	{method: http.MethodGet, path: "/api/admin/domain-check-settings"}:   models.AdminDomains,
	{method: http.MethodPatch, path: "/api/admin/domain-check-settings"}: models.AdminDomains,
	{method: http.MethodPost, path: "/api/admin/domain-check-runs"}:      models.AdminDomains,
	{method: http.MethodGet, path: "/api/admin/domain-check-runs"}:       models.AdminDomains,
	{method: http.MethodGet, path: "/api/admin/domain-check-runs/{id}"}:  models.AdminDomains,
	{method: http.MethodGet, path: "/api/admin/site-domains"}:            models.AdminDomains,
	{method: http.MethodPost, path: "/api/admin/site-domains/{id}/kick"}: models.AdminDomains,

	// OAuth / Registration / Security / Quota Settings / Site Calendar / Workers（11 条 root）
	{method: http.MethodGet, path: "/api/admin/oauth/providers"}:                   "root",
	{method: http.MethodPatch, path: "/api/admin/oauth/providers/{provider}"}:      "root",
	{method: http.MethodGet, path: "/api/admin/registration-settings"}:             "root",
	{method: http.MethodPatch, path: "/api/admin/registration-settings"}:           "root",
	{method: http.MethodPost, path: "/api/admin/registration-settings/test-email"}: "root",
	{method: http.MethodGet, path: "/api/admin/login-security"}:                    "root",
	{method: http.MethodPatch, path: "/api/admin/login-security"}:                  "root",
	{method: http.MethodGet, path: "/api/admin/quota-settings"}:                    "root",
	{method: http.MethodPatch, path: "/api/admin/quota-settings"}:                  "root",
	{method: http.MethodPost, path: "/api/admin/site-calendar/confirm"}:            "root",
	{method: http.MethodGet, path: "/api/admin/workers/status"}:                    "root",

	// Supply（4 条：含管理读与白名单配置历史）
	{method: http.MethodGet, path: "/api/admin/mail-planes"}:                   models.AdminSupply,
	{method: http.MethodPatch, path: "/api/admin/mail-planes"}:                 models.AdminSupply,
	{method: http.MethodGet, path: "/api/admin/mail-planes/history"}:           models.AdminSupply,
	{method: http.MethodGet, path: "/api/admin/mail-planes/history/{version}"}: models.AdminSupply,

	// Plans（6 条：含单套餐详情与白名单配置历史）
	{method: http.MethodGet, path: "/api/admin/plans"}:                        models.AdminPlans,
	{method: http.MethodPost, path: "/api/admin/plans"}:                       models.AdminPlans,
	{method: http.MethodGet, path: "/api/admin/plans/{id}"}:                   models.AdminPlans,
	{method: http.MethodPatch, path: "/api/admin/plans/{id}"}:                 models.AdminPlans,
	{method: http.MethodGet, path: "/api/admin/plans/{id}/history"}:           models.AdminPlans,
	{method: http.MethodGet, path: "/api/admin/plans/{id}/history/{version}"}: models.AdminPlans,

	// Orders / Transactions / Billing Rules / Payment Settings / Wallet（12 条：4 orders + 2 transactions + 6 root）
	{method: http.MethodGet, path: "/api/admin/orders"}:                         models.AdminOrders,
	{method: http.MethodGet, path: "/api/admin/orders/{id}"}:                    models.AdminOrders,
	{method: http.MethodPost, path: "/api/admin/orders/{id}/manual-approve"}:    models.AdminOrders,
	{method: http.MethodPost, path: "/api/admin/orders/{id}/manual-reject"}:     models.AdminOrders,
	{method: http.MethodGet, path: "/api/admin/transactions"}:                   models.AdminTransactions,
	{method: http.MethodGet, path: "/api/admin/transactions/{id}"}:              models.AdminTransactions,
	{method: http.MethodGet, path: "/api/admin/billing-rules"}:                  "root",
	{method: http.MethodPatch, path: "/api/admin/billing-rules"}:                "root",
	{method: http.MethodGet, path: "/api/admin/payment-settings"}:               "root",
	{method: http.MethodPatch, path: "/api/admin/payment-settings"}:             "root",
	{method: http.MethodPost, path: "/api/admin/orders/{id}/compensate"}:        "root",
	{method: http.MethodPost, path: "/api/admin/wallet-operations/{id}/settle"}: "root",

	// Shares（4 条）
	{method: http.MethodGet, path: "/api/admin/share-links"}:                  models.AdminShares,
	{method: http.MethodPost, path: "/api/admin/share-links/{id}/revoke"}:     models.AdminShares,
	{method: http.MethodDelete, path: "/api/admin/share-links/{id}"}:          models.AdminShares,
	{method: http.MethodGet, path: "/api/admin/share-links/{id}/access-logs"}: models.AdminShares,

	// Webhooks（4 条）
	{method: http.MethodGet, path: "/api/admin/webhooks"}:                 models.AdminWebhooks,
	{method: http.MethodPost, path: "/api/admin/webhooks/{id}/disable"}:   models.AdminWebhooks,
	{method: http.MethodDelete, path: "/api/admin/webhooks/{id}"}:         models.AdminWebhooks,
	{method: http.MethodGet, path: "/api/admin/webhooks/{id}/deliveries"}: models.AdminWebhooks,

	// Audit（1 条）
	{method: http.MethodGet, path: "/api/admin/audit-logs"}: models.AdminAudit,

	// Announcements（3 条）
	{method: http.MethodGet, path: "/api/admin/announcements"}:         models.AdminAnnouncements,
	{method: http.MethodPost, path: "/api/admin/announcements"}:        models.AdminAnnouncements,
	{method: http.MethodDelete, path: "/api/admin/announcements/{id}"}: models.AdminAnnouncements,

	// Inventory（10 条）
	{method: http.MethodGet, path: "/api/admin/remote-pools"}:                                   models.AdminInventory,
	{method: http.MethodPost, path: "/api/admin/remote-pools"}:                                  models.AdminInventory,
	{method: http.MethodGet, path: "/api/admin/remote-inventory"}:                               models.AdminInventory,
	{method: http.MethodPost, path: "/api/admin/remote-inventory"}:                              models.AdminInventory,
	{method: http.MethodPost, path: "/api/admin/remote-inventory/{id}/assign"}:                  models.AdminInventory,
	{method: http.MethodPost, path: "/api/admin/remote-inventory/{id}/return"}:                  models.AdminInventory,
	{method: http.MethodPost, path: "/api/admin/remote-inventory/{id}/revoke"}:                  models.AdminInventory,
	{method: http.MethodPost, path: "/api/admin/remote-inventory/{id}/release"}:                 models.AdminInventory,
	{method: http.MethodGet, path: "/api/admin/remote-inventory/{id}/messages"}:                 models.AdminInventory,
	{method: http.MethodDelete, path: "/api/admin/remote-inventory/{id}/messages/{message_id}"}: models.AdminInventory,

	// Codes（4 条）
	{method: http.MethodGet, path: "/api/admin/cdks/plan-options"}: models.AdminCodes,
	{method: http.MethodPost, path: "/api/admin/cdks"}:             models.AdminCodes,
	{method: http.MethodGet, path: "/api/admin/cdks"}:              models.AdminCodes,
	{method: http.MethodPost, path: "/api/admin/cdks/{id}/void"}:   models.AdminCodes,

	// Feedback（4 条）
	{method: http.MethodGet, path: "/api/admin/feedback/tickets"}:               models.AdminFeedback,
	{method: http.MethodGet, path: "/api/admin/feedback/tickets/{id}"}:          models.AdminFeedback,
	{method: http.MethodPost, path: "/api/admin/feedback/tickets/{id}/replies"}: models.AdminFeedback,
	{method: http.MethodPost, path: "/api/admin/feedback/tickets/{id}/close"}:   models.AdminFeedback,

	// Donations（8 条：含白名单配置历史、单人及批量去重解封预览与执行）
	{method: http.MethodGet, path: "/api/admin/donate-rewards/settings"}:                   models.AdminDonations,
	{method: http.MethodPut, path: "/api/admin/donate-rewards/settings"}:                   models.AdminDonations,
	{method: http.MethodGet, path: "/api/admin/donate-rewards/settings/history"}:           models.AdminDonations,
	{method: http.MethodGet, path: "/api/admin/donate-rewards/settings/history/{version}"}: models.AdminDonations,
	{method: http.MethodGet, path: "/api/admin/donate-rewards/ledgers"}:                    models.AdminDonations,
	{method: http.MethodPost, path: "/api/admin/donate-rewards/users/{id}/unblock"}:        models.AdminDonations,
	{method: http.MethodPost, path: "/api/admin/donate-rewards/unblock-preview"}:           models.AdminDonations,
	{method: http.MethodPost, path: "/api/admin/donate-rewards/unblock"}:                   models.AdminDonations,

	// 管理端多业务入口：任务中心 A02（3 条 any_business）
	{method: http.MethodGet, path: "/api/admin/tasks"}:        "any_business",
	{method: http.MethodGet, path: "/api/admin/tasks/{ref}"}:  "any_business",
	{method: http.MethodGet, path: "/api/admin/tasks/stream"}: "any_business",

	// 管理端快照导出（4 条 exports，要求同时持有至少一项业务管理权限）
	{method: http.MethodPost, path: "/api/admin/exports"}:                    models.AdminExports,
	{method: http.MethodGet, path: "/api/admin/exports"}:                     models.AdminExports,
	{method: http.MethodGet, path: "/api/admin/exports/{exportId}"}:          models.AdminExports,
	{method: http.MethodGet, path: "/api/admin/exports/{exportId}/download"}: models.AdminExports,
}

// TestRouteRegistryMatchesGinBidirectionally 校验声明式 routeContracts、Gin 实注册 /api/* 路由
// 以及独立基准表 expectedAdminRouteScopes 三方双向零遗漏、零孤项、零重复，并全量校验 canManageRoute。
func TestRouteRegistryMatchesGinBidirectionally(t *testing.T) {
	router := NewRouter(&Handler{
		Config: config.Config{
			FrontendDist: t.TempDir(),
		},
	})

	ginRoutes := map[routeContractKey]bool{}
	for _, route := range router.Routes() {
		normalized := normalizeRoutePath(route.Path)
		if !strings.HasPrefix(normalized, "/api/") {
			continue
		}
		key := routeContractKey{method: route.Method, path: normalized}
		if ginRoutes[key] {
			t.Fatalf("duplicate Gin route registered: %s %s", key.method, key.path)
		}
		ginRoutes[key] = true
	}

	declared := map[routeContractKey]RouteContract{}
	actualAdminScopes := map[routeContractKey]string{}
	var adminPrefixCount, dnsPrefixCount, versionCheckCount int
	var modulePermCount, rootOnlyCount, anyBusinessCount int

	for _, entry := range allRouteContracts() {
		key := routeContractKey{method: entry.Method, path: normalizeRoutePath(entry.Path)}
		if _, dup := declared[key]; dup {
			t.Fatalf("duplicate routeContract entry: %s %s", key.method, key.path)
		}
		declared[key] = entry
		if !ginRoutes[key] {
			t.Fatalf("orphan routeContract not registered in Gin: %s %s", key.method, key.path)
		}

		if entry.Surface == SurfaceConsoleAdmin {
			scopeModes := 0
			if entry.AdminRootOnly {
				scopeModes++
			}
			if entry.AdminAnyBusinessPerm {
				scopeModes++
			}
			if entry.AdminPermission != "" {
				scopeModes++
			}
			if scopeModes != 1 {
				t.Fatalf("admin route %s %s must set exactly one of AdminRootOnly/AdminAnyBusinessPerm/AdminPermission", entry.Method, entry.Path)
			}
			if entry.AdminPermission != "" && !models.ValidAdminPermission(entry.AdminPermission) {
				t.Fatalf("admin route %s %s has invalid permission %q", entry.Method, entry.Path, entry.AdminPermission)
			}
			switch {
			case entry.AdminRootOnly:
				rootOnlyCount++
				actualAdminScopes[key] = "root"
			case entry.AdminAnyBusinessPerm:
				anyBusinessCount++
				actualAdminScopes[key] = "any_business"
			default:
				modulePermCount++
				actualAdminScopes[key] = entry.AdminPermission
			}
			switch {
			case strings.HasPrefix(key.path, "/api/admin/"):
				adminPrefixCount++
			case strings.HasPrefix(key.path, "/api/dns-"):
				dnsPrefixCount++
			case key.method == http.MethodGet && key.path == "/api/version/check":
				versionCheckCount++
			default:
				t.Fatalf("unexpected SurfaceConsoleAdmin path: %s %s", key.method, key.path)
			}
		} else if entry.AdminRootOnly || entry.AdminAnyBusinessPerm || entry.AdminPermission != "" {
			t.Fatalf("non-admin route %s %s must not carry admin access flags", entry.Method, entry.Path)
		}
	}

	var missing []string
	for key := range ginRoutes {
		if _, ok := declared[key]; !ok {
			missing = append(missing, key.method+" "+key.path)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("Gin /api/* routes missing from routeContracts:\n%s", strings.Join(missing, "\n"))
	}

	// 核对 104 个 /api/admin/* + 9 个 /api/dns-* = 113 组，另加 GET /api/version/check = 114 条。
	if adminPrefixCount != 104 || dnsPrefixCount != 9 || versionCheckCount != 1 {
		t.Fatalf("admin route counts = admin:%d dns:%d version_check:%d, want 104/9/1", adminPrefixCount, dnsPrefixCount, versionCheckCount)
	}
	if modulePermCount != 82 || rootOnlyCount != 29 || anyBusinessCount != 3 {
		t.Fatalf("admin scope counts = module:%d root:%d any_business:%d, want 82/29/3", modulePermCount, rootOnlyCount, anyBusinessCount)
	}
	if len(expectedAdminRouteScopes) != 114 {
		t.Fatalf("expectedAdminRouteScopes len = %d, want 114", len(expectedAdminRouteScopes))
	}

	// 独立基准表 expectedAdminRouteScopes ↔ routeContracts 双向一致性核对（打破自证循环）。
	for key, wantScope := range expectedAdminRouteScopes {
		gotScope, ok := actualAdminScopes[key]
		if !ok {
			t.Fatalf("expectedAdminRouteScopes route missing from routeContracts: %s %s (want %s)", key.method, key.path, wantScope)
		}
		if gotScope != wantScope {
			t.Fatalf("routeContracts scope drift for %s %s: got %q, want %q", key.method, key.path, gotScope, wantScope)
		}
	}
	for key, gotScope := range actualAdminScopes {
		if _, ok := expectedAdminRouteScopes[key]; !ok {
			t.Fatalf("undeclared admin route in expectedAdminRouteScopes baseline: %s %s (%s)", key.method, key.path, gotScope)
		}
	}

	// 以独立基准表驱动全量 114 条管理/DNS/version-check 路由的 canManageRoute 矩阵核查。
	root := &models.User{ID: 1, Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	ordinary := &models.User{ID: 2, Role: models.UserRoleUser, Enabled: true}
	disabledRoot := &models.User{ID: 3, Role: models.UserRoleAdmin, IsRoot: true, Enabled: false}
	exportsOnly := &models.User{ID: 4, Role: models.UserRoleAdmin, Enabled: true, AdminPermissions: models.AdminPermissions{models.AdminExports}}
	allNonRoot := &models.User{ID: 5, Role: models.UserRoleAdmin, Enabled: true, AdminPermissions: models.AllAdminPermissions()}

	for key, entry := range declared {
		if entry.Surface != SurfaceConsoleAdmin {
			// 非管理路由即使对 Root 也必须被 canManageRoute 拒绝。
			if canManageRoute(root, key.method, key.path) {
				t.Fatalf("non-admin route %s %s allowed by canManageRoute for Root", key.method, key.path)
			}
		}
	}

	for key, wantScope := range expectedAdminRouteScopes {
		if !canManageRoute(root, key.method, key.path) {
			t.Fatalf("Root denied baseline admin route %s %s", key.method, key.path)
		}
		if canManageRoute(nil, key.method, key.path) || canManageRoute(ordinary, key.method, key.path) ||
			canManageRoute(disabledRoot, key.method, key.path) || canManageRoute(exportsOnly, key.method, key.path) {
			t.Fatalf("unauthorized principal allowed on %s %s", key.method, key.path)
		}
		if wantScope == "root" {
			if canManageRoute(allNonRoot, key.method, key.path) {
				t.Fatalf("non-root admin with all module permissions allowed on Root-only route %s %s", key.method, key.path)
			}
			continue
		}
		if wantScope == "any_business" {
			for _, perm := range models.AllAdminPermissions() {
				single := &models.User{ID: 6, Role: models.UserRoleAdmin, Enabled: true, AdminPermissions: models.AdminPermissions{perm}}
				allowed := canManageRoute(single, key.method, key.path)
				wantAllowed := models.IsBusinessAdminPermission(perm)
				if allowed != wantAllowed {
					t.Fatalf("any_business route %s %s for perm %q: got %v, want %v", key.method, key.path, perm, allowed, wantAllowed)
				}
			}
			continue
		}
		exactPerms := models.AdminPermissions{wantScope}
		if wantScope == models.AdminExports {
			// exports 属于附属权限，不能单独构成管理员身份，必须配至少一项业务权限。
			exactPerms = models.AdminPermissions{models.AdminExports, models.AdminOverview}
		}
		exact := &models.User{ID: 6, Role: models.UserRoleAdmin, Enabled: true, AdminPermissions: exactPerms}
		if !canManageRoute(exact, key.method, key.path) {
			t.Fatalf("admin with %q denied on %s %s", wantScope, key.method, key.path)
		}
		var others models.AdminPermissions
		for _, p := range models.AllAdminPermissions() {
			if p != wantScope {
				others = append(others, p)
			}
		}
		withoutTarget := &models.User{ID: 7, Role: models.UserRoleAdmin, Enabled: true, AdminPermissions: others}
		if canManageRoute(withoutTarget, key.method, key.path) {
			t.Fatalf("admin lacking %q allowed on %s %s", wantScope, key.method, key.path)
		}
	}
}

// TestAllAdminRoutesReturn404ForUnauthorizedHTTPRequests 经由真实 NewRouter 全量探测全部 114 条管理/DNS/version-check 路由，
// 验证匿名、普通用户、以及仅有 exports 权限的管理员访问时一律返回 404（绝不暴露 200/400/409/500）。
func TestAllAdminRoutesReturn404ForUnauthorizedHTTPRequests(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	ordinary := createShareTestUser(t, db, "probe-ordinary@example.test")
	exportsOnly := createShareTestUser(t, db, "probe-exports-only@example.test")
	if err := db.Model(&exportsOnly).Updates(map[string]any{
		"role":              models.UserRoleAdmin,
		"admin_permissions": `["exports"]`,
	}).Error; err != nil {
		t.Fatal(err)
	}

	h := &Handler{
		Config:   config.Config{DevMode: false, SessionSecret: "test-session", FrontendDist: t.TempDir()},
		DB:       db,
		APIKeys:  auth.APIKeyService{DB: db},
		Sessions: auth.NewSessionService("test-session", db),
	}
	router := NewRouter(h)

	ordinaryHeaders := purchaseSessionHeaders(t, h, ordinary)
	ordinaryHeaders["Sec-Fetch-Site"] = "same-origin"
	exportsOnlyHeaders := purchaseSessionHeaders(t, h, exportsOnly)
	exportsOnlyHeaders["Sec-Fetch-Site"] = "same-origin"

	principals := []struct {
		name    string
		headers map[string]string
	}{
		{name: "anonymous", headers: nil},
		{name: "ordinary_user", headers: ordinaryHeaders},
		{name: "exports_only_admin", headers: exportsOnlyHeaders},
	}

	concretePath := func(tmpl string) string {
		r := strings.NewReplacer(
			"{id}", "1",
			"{key_id}", "1",
			"{grant_id}", "1",
			"{provider}", "github",
			"{message_id}", "msg-1",
			"{version}", "1",
			"{ref}", "admin_domain_check_1",
			"{exportId}", "1",
		)
		return r.Replace(tmpl)
	}

	keys := make([]routeContractKey, 0, len(expectedAdminRouteScopes))
	for k := range expectedAdminRouteScopes {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].path == keys[j].path {
			return keys[i].method < keys[j].method
		}
		return keys[i].path < keys[j].path
	})

	for _, principal := range principals {
		// 重置测试限流器避免 114 条全量探测触发 IP 级限流干扰 404 断言。
		h.RateLimiter = ratelimit.New()
		for _, key := range keys {
			target := concretePath(key.path)
			var body any
			if isUnsafeMethod(key.method) {
				body = map[string]any{}
			}
			res := perform(router, key.method, target, body, principal.headers)
			if res.Code != http.StatusNotFound {
				t.Fatalf("principal=%s %s %s returned %d, want 404: %s", principal.name, key.method, target, res.Code, res.Body.String())
			}
		}
	}
}

// TestRouteRegistryFailClosedForUndeclaredRoutesEvenForRoot 确认未声明路径即使对 Root 也一律返回 false，
// 且未声明的 /api/admin/* 与 /api/dns-* 写路径在版本握手中也先隐匿返回 404 而非 409。
func TestRouteRegistryFailClosedForUndeclaredRoutesEvenForRoot(t *testing.T) {
	root := &models.User{ID: 1, Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, ""},
		{http.MethodGet, "/api/admin/undeclared"},
		{http.MethodPost, "/api/admin/users/:id/magic"},
		{http.MethodDelete, "/api/dns-providers/:id"},
		{http.MethodGet, "/api/emails"},
		{http.MethodPut, "/api/version/check"},
	} {
		if canManageRoute(root, tc.method, tc.path) {
			t.Fatalf("fail-closed violated: Root allowed on undeclared/non-admin route %s %q", tc.method, tc.path)
		}
	}
	if !canManageRoute(root, http.MethodGet, "/api/version/check") {
		t.Fatal("Root should be allowed on declared GET /api/version/check")
	}

	// 验证 console_contract 中间件对未声明的 /api/admin/* 与 /api/dns-* 写路径隐匿返回 404 而非 409。
	gin.SetMode(gin.ReleaseMode)
	dummy := &Handler{}
	probeEngine := gin.New()
	probeEngine.Use(func(c *gin.Context) {
		c.Set(userContext, &models.User{ID: 9, Role: models.UserRoleUser, Enabled: true})
		c.Next()
	}, dummy.requireConsoleContract())
	probeEngine.POST("/api/admin/undeclared-write", func(c *gin.Context) { ok(c, gin.H{"ok": true}) })
	probeEngine.POST("/api/dns-undeclared", func(c *gin.Context) { ok(c, gin.H{"ok": true}) })
	for _, undeclaredPath := range []string{"/api/admin/undeclared-write", "/api/dns-undeclared"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, undeclaredPath, nil)
		probeEngine.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("undeclared %s without contract header = %d, want 404: %s", undeclaredPath, rec.Code, rec.Body.String())
		}
	}

	// 端到端验证普通管理员访问 GET /api/version/check 返回 404（隐匿 Root 专属能力）。
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	manager := seedPatchUserTarget(t, db)
	if err := db.Model(&manager).Updates(map[string]any{
		"role":              models.UserRoleAdmin,
		"admin_permissions": `["overview"]`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	h := &Handler{DB: db, Sessions: auth.NewSessionService("test-session", db)}
	res := perform(router, http.MethodGet, "/api/version/check", nil, purchaseSessionHeaders(t, h, manager))
	if res.Code != http.StatusNotFound {
		t.Fatalf("non-root GET /api/version/check = %d, want 404: %s", res.Code, res.Body.String())
	}
}

// TestRouteRegistryMatchesInternalContractAndFrontendPermissions 核对后端声明表、内部契约生成器（含非管理会话路由）、
// 前端 permissions.ts 与前端 api.ts 契约常量三方双向一致。
func TestRouteRegistryMatchesInternalContractAndFrontendPermissions(t *testing.T) {
	// 1. 声明式路由 ↔ apispec.InternalContractRoutes 全量双向核对（含 GET /api/auth/me 等非管理内部路由）。
	allDeclared := map[routeContractKey]RouteContract{}
	registryAdmin := map[routeContractKey]RouteContract{}
	for _, entry := range allRouteContracts() {
		key := routeContractKey{method: entry.Method, path: normalizeRoutePath(entry.Path)}
		allDeclared[key] = entry
		if entry.Surface == SurfaceConsoleAdmin {
			registryAdmin[key] = entry
		}
	}
	internalAdmin := map[routeContractKey]apispec.InternalRouteSpec{}
	internalSessionRoutes := map[routeContractKey]bool{}
	for _, spec := range apispec.InternalContractRoutes() {
		key := routeContractKey{method: spec.Method, path: normalizeRoutePath(spec.Path)}
		reg, exists := allDeclared[key]
		if !exists {
			t.Fatalf("internal contract lists route absent from routeContracts: %s %s", key.method, key.path)
		}
		if spec.RequireConsoleContract != reg.RequireConsoleContract {
			t.Fatalf("%s %s internal RequireConsoleContract = %v, routeContracts = %v", key.method, key.path, spec.RequireConsoleContract, reg.RequireConsoleContract)
		}
		if spec.AdminScope == "" {
			if reg.Surface == SurfaceConsoleAdmin {
				t.Fatalf("internal contract omitted AdminScope for admin route %s %s", key.method, key.path)
			}
			internalSessionRoutes[key] = true
			continue
		}
		if reg.Surface != SurfaceConsoleAdmin {
			t.Fatalf("internal contract declared AdminScope %q for non-admin route %s %s", spec.AdminScope, key.method, key.path)
		}
		internalAdmin[key] = spec
		wantScope := reg.AdminPermission
		if reg.AdminRootOnly {
			wantScope = "root"
		} else if reg.AdminAnyBusinessPerm {
			wantScope = "any_business"
		}
		if spec.AdminScope != wantScope {
			t.Fatalf("%s %s internal scope = %q, routeContracts = %q", key.method, key.path, spec.AdminScope, wantScope)
		}
	}
	for _, requiredSession := range []routeContractKey{
		{method: http.MethodGet, path: "/api/auth/me"},
		{method: http.MethodGet, path: "/api/app/donations"},
		{method: http.MethodGet, path: "/api/app/batch-tasks"},
		{method: http.MethodGet, path: "/api/app/batch-tasks/{id}/items"},
		{method: http.MethodGet, path: "/api/app/tasks"},
		{method: http.MethodGet, path: "/api/app/tasks/{ref}"},
		{method: http.MethodGet, path: "/api/app/tasks/stream"},
		{method: http.MethodPost, path: "/api/app/exports"},
		{method: http.MethodGet, path: "/api/app/exports"},
		{method: http.MethodGet, path: "/api/app/exports/{exportId}"},
		{method: http.MethodGet, path: "/api/app/exports/{exportId}/download"},
	} {
		if !internalSessionRoutes[requiredSession] {
			t.Fatalf("internal contract missing non-admin session route %s %s", requiredSession.method, requiredSession.path)
		}
	}
	for key := range registryAdmin {
		if _, ok := internalAdmin[key]; !ok {
			t.Fatalf("routeContracts admin route missing from InternalContractRoutes: %s %s", key.method, key.path)
		}
	}

	// 2. 后端 models.AllAdminPermissions() ↔ 前端 web/src/features/admin/permissions.ts 双向一致。
	permFile := filepath.Join("..", "..", "web", "src", "features", "admin", "permissions.ts")
	raw, err := os.ReadFile(permFile)
	if err != nil {
		t.Fatalf("read frontend permissions.ts: %v", err)
	}
	content := string(raw)
	start := strings.Index(content, "export const adminPermissions = {")
	end := strings.Index(content[start:], "} as const;")
	if start < 0 || end < 0 {
		t.Fatal("cannot locate adminPermissions object in web/src/features/admin/permissions.ts")
	}
	block := content[start : start+end]
	keyPattern := regexp.MustCompile(`(?m)^\s*([a-z_]+):\s*\[`)
	matches := keyPattern.FindAllStringSubmatch(block, -1)
	frontendPerms := make([]string, 0, len(matches))
	for _, m := range matches {
		frontendPerms = append(frontendPerms, m[1])
	}
	backendPerms := models.AllAdminPermissions()
	sort.Strings(frontendPerms)
	sort.Strings(backendPerms)
	if !slices.Equal(frontendPerms, backendPerms) {
		t.Fatalf("admin permissions mismatch:\nfrontend = %v\nbackend  = %v", frontendPerms, backendPerms)
	}

	// 3. 交叉校验 web/src/api.ts 中的控制台契约常量与 Go apispec 常量一致。
	apiTSFile := filepath.Join("..", "..", "web", "src", "api.ts")
	apiRaw, err := os.ReadFile(apiTSFile)
	if err != nil {
		t.Fatalf("read frontend api.ts: %v", err)
	}
	apiContent := string(apiRaw)
	for name, want := range map[string]string{
		"CONSOLE_CONTRACT_HEADER":      apispec.ConsoleContractHeader,
		"CONSOLE_CONTRACT_VERSION":     apispec.ConsoleContractVersion,
		"CLIENT_VERSION_MISMATCH_CODE": apispec.ErrorCodeClientVersionMismatch,
	} {
		re := regexp.MustCompile(`export const ` + name + ` = '([^']+)';`)
		m := re.FindStringSubmatch(apiContent)
		if len(m) != 2 || m[1] != want {
			t.Fatalf("frontend api.ts %s = %v, want %q", name, m, want)
		}
	}
}

// TestDelegatedOperationsAndCompatBlindSpotMatrix 验证 19 组普通委托操作、GET /api/mailboxes/stats 兼容盲点
// 与响应体业务字段口径，以及 GET /api/batch-tasks/:id/results 专属任务 Key 保护矩阵与业务载荷。
func TestDelegatedOperationsAndCompatBlindSpotMatrix(t *testing.T) {
	// 1. 静态双向核对 delegatedOperations ↔ routeContracts ↔ apispec.AutomationOperations()。
	regDelegated := map[routeContractKey]string{}
	for _, entry := range allRouteContracts() {
		if entry.DelegatedOperation != "" {
			regDelegated[routeContractKey{method: entry.Method, path: normalizeRoutePath(entry.Path)}] = entry.DelegatedOperation
		}
	}
	codeDelegated := map[routeContractKey]string{}
	for rawKey, op := range delegatedOperations {
		method, routePath, ok := strings.Cut(rawKey, " ")
		if !ok {
			t.Fatalf("invalid delegatedOperations key %q", rawKey)
		}
		key := routeContractKey{method: method, path: normalizeRoutePath(routePath)}
		codeDelegated[key] = op
		if regDelegated[key] != op {
			t.Fatalf("delegated op mismatch for %s %s: code=%q registry=%q", key.method, key.path, op, regDelegated[key])
		}
	}
	for key, op := range regDelegated {
		if codeDelegated[key] != op {
			t.Fatalf("routeContracts delegated op %s %s (%q) missing from delegatedOperations", key.method, key.path, op)
		}
	}

	autoOps := map[routeContractKey]bool{}
	for _, op := range apispec.AutomationOperations() {
		autoOps[routeContractKey{method: op.Method, path: op.Path}] = true
	}
	var onlyInDelegated, onlyInAutomation []string
	for key := range codeDelegated {
		if !autoOps[key] {
			onlyInDelegated = append(onlyInDelegated, key.method+" "+key.path)
		}
	}
	for key := range autoOps {
		if _, ok := codeDelegated[key]; !ok {
			onlyInAutomation = append(onlyInAutomation, key.method+" "+key.path)
		}
	}
	if !slices.Equal(onlyInDelegated, []string{"GET /api/mailboxes/stats"}) {
		t.Fatalf("unexpected delegated-only routes = %v, want [GET /api/mailboxes/stats]", onlyInDelegated)
	}
	if !slices.Equal(onlyInAutomation, []string{"GET /api/batch-tasks/{id}/results"}) {
		t.Fatalf("unexpected automation-only routes = %v, want [GET /api/batch-tasks/{id}/results]", onlyInAutomation)
	}

	// 2. 端到端保护 GET /api/mailboxes/stats：预置可辨识统计数据并校验会话与 Key 响应体字段一致。
	db := httpTestDB(t)
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":7}`)
	owner := createShareTestUser(t, db, "stats-compat@example.test")
	today := time.Now().Local().Format("2006-01-02")
	if err := db.Model(&owner).Updates(map[string]any{
		"private_mailbox_created": 3,
		"domain_mailbox_today":    2,
		"domain_mailbox_date":     today,
	}).Error; err != nil {
		t.Fatal(err)
	}
	domain := createShareTestDomain(t, db, "compat.test", models.DomainModePrivate, &owner.ID)
	box := createShareTestMailbox(t, db, owner, domain, "a@compat.test")
	task := models.BatchTask{OwnerID: owner.ID, Name: "compat-batch", Mode: "quick", Status: "draft"}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	targetRow := models.BatchTarget{
		TaskID:    task.ID,
		Email:     box.Email,
		MailboxID: box.ID,
		Status:    "pending",
		Revision:  1,
	}
	if err := db.Create(&targetRow).Error; err != nil {
		t.Fatal(err)
	}
	otherTask := models.BatchTask{OwnerID: owner.ID, Name: "other-batch", Mode: "quick", Status: "draft"}
	if err := db.Create(&otherTask).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	svc := auth.APIKeyService{DB: db}

	// 匿名访问 -> 401
	if res := perform(router, http.MethodGet, "/api/mailboxes/stats", nil, nil); res.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous mailboxes/stats = %d, want 401", res.Code)
	}

	type mailboxStatsPayload struct {
		PrivateMailboxCreated   int64 `json:"private_mailbox_created"`
		DomainMailboxToday      int64 `json:"domain_mailbox_today"`
		DomainMailboxDailyLimit int64 `json:"domain_mailbox_daily_limit"`
		DomainMailboxRemaining  int64 `json:"domain_mailbox_remaining"`
		HasPublicDomain         bool  `json:"has_public_domain"`
	}
	assertMailboxStatsBody := func(label string, body []byte) mailboxStatsPayload {
		t.Helper()
		var env testEnvelope[mailboxStatsPayload]
		if err := json.Unmarshal(body, &env); err != nil {
			t.Fatalf("%s unmarshal failed: %v body=%s", label, err, string(body))
		}
		if !env.Success {
			t.Fatalf("%s envelope success=false: %s", label, string(body))
		}
		if env.Data.PrivateMailboxCreated != 3 || env.Data.DomainMailboxToday != 2 ||
			env.Data.DomainMailboxDailyLimit != 7 || env.Data.DomainMailboxRemaining != 5 || env.Data.HasPublicDomain {
			t.Fatalf("%s unexpected stats payload: %+v", label, env.Data)
		}
		return env.Data
	}

	// 会话访问 -> 200（无控制台版本头 GET 放行）并核对完整业务统计字段
	login := loginShareTestUser(t, router, owner.Email)
	sessionOnly := map[string]string{"Cookie": cookieHeaders(login.Result().Cookies())["Cookie"]}
	sessionStatsRes := perform(router, http.MethodGet, "/api/mailboxes/stats", nil, sessionOnly)
	if sessionStatsRes.Code != http.StatusOK {
		t.Fatalf("session mailboxes/stats = %d, want 200: %s", sessionStatsRes.Code, sessionStatsRes.Body.String())
	}
	sessionStats := assertMailboxStatsBody("session", sessionStatsRes.Body.Bytes())

	// stats + AllResources=true -> 200（无控制台版本头）且业务统计口径与会话一致
	_, statsAllPlain, err := svc.CreateScoped(owner.ID, "stats-all", 10, 0, nil, models.APIKeyScope{
		Operations:   []string{"stats"},
		AllResources: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	keyStatsRes := perform(router, http.MethodGet, "/api/mailboxes/stats", nil, map[string]string{"X-API-Key": statsAllPlain})
	if keyStatsRes.Code != http.StatusOK {
		t.Fatalf("stats+AllResources key mailboxes/stats = %d, want 200: %s", keyStatsRes.Code, keyStatsRes.Body.String())
	}
	keyStats := assertMailboxStatsBody("api_key", keyStatsRes.Body.Bytes())
	if keyStats != sessionStats {
		t.Fatalf("mailbox stats mismatch between session (%+v) and api key (%+v)", sessionStats, keyStats)
	}

	// 缺 stats 权限 -> 403
	_, noStatsPlain, err := svc.CreateScoped(owner.ID, "no-stats", 10, 0, nil, models.APIKeyScope{
		Operations:   []string{"listMailboxes"},
		AllResources: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res := perform(router, http.MethodGet, "/api/mailboxes/stats", nil, map[string]string{"X-API-Key": noStatsPlain}); res.Code != http.StatusForbidden {
		t.Fatalf("key without stats mailboxes/stats = %d, want 403", res.Code)
	}
	// 同时携带有效会话 Cookie + 缺 stats 权限的 API Key -> 仍必须被 Key 授权拦截（403），禁止降级借用会话权
	mixedHeaders := map[string]string{
		"Cookie":    sessionOnly["Cookie"],
		"X-API-Key": noStatsPlain,
	}
	if res := perform(router, http.MethodGet, "/api/mailboxes/stats", nil, mixedHeaders); res.Code != http.StatusForbidden {
		t.Fatalf("session cookie + key without stats mailboxes/stats = %d, want 403: %s", res.Code, res.Body.String())
	}

	// 含 stats 但非 AllResources（直接写入 DB 验证运行时门禁）-> 403
	_, scopedStatsPlain, err := svc.CreateScoped(owner.ID, "stats-scoped", 10, 0, nil, models.APIKeyScope{
		Operations: []string{"stats"},
		MailboxIDs: []uint{box.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res := perform(router, http.MethodGet, "/api/mailboxes/stats", nil, map[string]string{"X-API-Key": scopedStatsPlain}); res.Code != http.StatusForbidden {
		t.Fatalf("stats key without AllResources mailboxes/stats = %d, want 403", res.Code)
	}

	// 3. 端到端保护 GET /api/batch-tasks/:id/results 专属任务 Key 矩阵与响应体业务字段断言。
	_, taskKeyPlain, err := svc.CreateBatchReader(owner.ID, task.ID, "task-reader", 10)
	if err != nil {
		t.Fatal(err)
	}
	_, otherTaskKeyPlain, err := svc.CreateBatchReader(owner.ID, otherTask.ID, "other-task-reader", 10)
	if err != nil {
		t.Fatal(err)
	}
	// 任务 Key 不可调 mailboxes/stats 或普通接口
	for _, blockedPath := range []string{"/api/mailboxes/stats", "/api/mailboxes", "/api/stats"} {
		if res := perform(router, http.MethodGet, blockedPath, nil, map[string]string{"X-API-Key": taskKeyPlain}); res.Code != http.StatusForbidden {
			t.Fatalf("task key on %s = %d, want 403", blockedPath, res.Code)
		}
	}
	resultsPath := "/api/batch-tasks/" + uintPath(task.ID) + "/results"
	// 绑定当前任务的任务 Key（无控制台头）-> 200，且响应体含 task ID 与目标明细
	taskRes := perform(router, http.MethodGet, resultsPath, nil, map[string]string{"X-API-Key": taskKeyPlain})
	if taskRes.Code != http.StatusOK {
		t.Fatalf("bound task key on %s = %d, want 200: %s", resultsPath, taskRes.Code, taskRes.Body.String())
	}
	var batchEnv testEnvelope[batchreview.TaskDTO]
	if err := json.Unmarshal(taskRes.Body.Bytes(), &batchEnv); err != nil {
		t.Fatalf("unmarshal batch results: %v body=%s", err, taskRes.Body.String())
	}
	if !batchEnv.Success || batchEnv.Data.ID != task.ID || batchEnv.Data.Total != 1 ||
		len(batchEnv.Data.Targets) != 1 || batchEnv.Data.Targets[0].Email != box.Email || batchEnv.Data.Targets[0].ID != targetRow.ID {
		t.Fatalf("unexpected batch results payload: %+v", batchEnv)
	}
	// 另一任务的任务 Key -> 403
	if res := perform(router, http.MethodGet, resultsPath, nil, map[string]string{"X-API-Key": otherTaskKeyPlain}); res.Code != http.StatusForbidden {
		t.Fatalf("other task key on %s = %d, want 403", resultsPath, res.Code)
	}
	// 普通全权限个人 Key -> 403
	if res := perform(router, http.MethodGet, resultsPath, nil, map[string]string{"X-API-Key": statsAllPlain}); res.Code != http.StatusForbidden {
		t.Fatalf("ordinary key on %s = %d, want 403", resultsPath, res.Code)
	}
	// 仅本人会话（无任务 Key）-> 401
	if res := perform(router, http.MethodGet, resultsPath, nil, sessionOnly); res.Code != http.StatusUnauthorized {
		t.Fatalf("session-only on %s = %d, want 401", resultsPath, res.Code)
	}
}

// TestUserAuthorizationAPIRulesRevisionAndNotifications 全面测试 PUT /api/admin/users/:id/authorization 的
// 仅 exports 阻断、最后业务权降级确认、修订号原子并发校验与竞态、旧 PATCH 拒绝零副作用、保底配额、审计分级与实时结构化事件联动。
func TestUserAuthorizationAPIRulesRevisionAndNotifications(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	var root models.User
	if err := db.Where("is_root = ?", true).First(&root).Error; err != nil {
		t.Fatal(err)
	}
	target := seedPatchUserTarget(t, db)
	unverified := models.User{
		Email: "unverified@example.test", PasswordHash: target.PasswordHash,
		Role: models.UserRoleUser, Enabled: true, EmailVerified: false,
	}
	if err := db.Create(&unverified).Error; err != nil {
		t.Fatal(err)
	}

	hub := events.NewHub()
	notifCh, cancelSub := hub.SubscribeNotifications([]string{notificationUserKey(target.ID)})
	defer cancelSub()

	auditLogger := NewAuditLogger(db)
	t.Cleanup(func() { _ = auditLogger.Close(context.Background()) })

	h := &Handler{
		Config:      config.Config{DevMode: true, SessionSecret: "test-session", FrontendDist: t.TempDir()},
		DB:          db,
		APIKeys:     auth.APIKeyService{DB: db},
		Sessions:    auth.NewSessionService("test-session", db),
		Hub:         hub,
		AuditLogger: auditLogger,
	}
	router := NewRouter(h)
	rootHeaders := adminLoginHeaders(t, router)
	targetPath := "/api/admin/users/" + uintPath(target.ID) + "/authorization"

	// 1. /api/auth/me 返回 authz_revision >= 1。
	meRes := perform(router, http.MethodGet, "/api/auth/me", nil, rootHeaders)
	if meRes.Code != http.StatusOK {
		t.Fatalf("GET /api/auth/me = %d: %s", meRes.Code, meRes.Body.String())
	}
	var mePayload testEnvelope[struct {
		User UserDTO `json:"user"`
	}]
	if err := json.Unmarshal(meRes.Body.Bytes(), &mePayload); err != nil {
		t.Fatal(err)
	}
	if mePayload.Data.User.AuthzRevision < 1 {
		t.Fatalf("auth/me authz_revision = %d, want >= 1", mePayload.Data.User.AuthzRevision)
	}

	// 2. 旧 PATCH 携带 role 或 admin_permissions（含显式空串或 null）均返回 400 且零写入、零审计。
	origNickname := target.Nickname
	for _, body := range []map[string]any{
		{"role": models.UserRoleAdmin, "admin_permissions": []string{models.AdminUsers}},
		{"role": models.UserRoleUser},
		{"role": ""},
		{"role": nil},
		{"admin_permissions": []string{}},
		{"admin_permissions": nil},
		{"role": "", "nickname": "ShouldNotChange"},
		{"role": nil, "nickname": "ShouldNotChange"},
		{"admin_permissions": nil, "nickname": "ShouldNotChange"},
	} {
		h.RateLimiter = ratelimit.New()
		res := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(target.ID), body, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("legacy PATCH %v = %d, want 400: %s", body, res.Code, res.Body.String())
		}
	}
	var checkUser models.User
	if err := db.First(&checkUser, target.ID).Error; err != nil || checkUser.Role != models.UserRoleUser || checkUser.AuthzRevision != 1 || checkUser.Nickname != origNickname {
		t.Fatalf("legacy PATCH mutated target: %+v err=%v", checkUser, err)
	}
	var auditCount int64
	db.Model(&models.AuditLog{}).Where("action IN ?", []string{"user.patch", "user.permissions", "user.authorization"}).Count(&auditCount)
	if auditCount != 0 {
		t.Fatalf("rejected legacy PATCH recorded %d audit rows", auditCount)
	}

	// 3. 禁止操作 Root、未验证账号、以及仅 exports 或空权限管理员身份（零写入、不隐式降级）。
	if res := perform(router, http.MethodPut, "/api/admin/users/"+uintPath(root.ID)+"/authorization", map[string]any{
		"role": models.UserRoleUser, "admin_permissions": []string{}, "expected_authz_revision": 1, "confirm_demote": true,
	}, rootHeaders); res.Code != http.StatusBadRequest {
		t.Fatalf("root self authorization = %d, want 400", res.Code)
	}
	if res := perform(router, http.MethodPut, "/api/admin/users/"+uintPath(unverified.ID)+"/authorization", map[string]any{
		"role": models.UserRoleAdmin, "admin_permissions": []string{models.AdminOverview}, "expected_authz_revision": 1,
	}, rootHeaders); res.Code != http.StatusBadRequest {
		t.Fatalf("unverified grant = %d, want 400", res.Code)
	}
	for _, invalidPerms := range [][]string{{models.AdminExports}, {}, {models.AdminTransactions, models.AdminTransactions}} {
		res := perform(router, http.MethodPut, targetPath, map[string]any{
			"role":                    models.UserRoleAdmin,
			"admin_permissions":       invalidPerms,
			"expected_authz_revision": 1,
		}, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("invalid admin perms %v = %d, want 400: %s", invalidPerms, res.Code, res.Body.String())
		}
	}
	if err := db.First(&checkUser, target.ID).Error; err != nil || checkUser.Role != models.UserRoleUser || checkUser.AuthzRevision != 1 {
		t.Fatalf("rejected authorization mutated target: %+v", checkUser)
	}

	// 4. 授予业务权限 transactions + exports 成功，递增 authz_revision 至 2 并发送无原始文本的消息事件。
	h.RateLimiter = ratelimit.New()
	grantRes := perform(router, http.MethodPut, targetPath, map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminTransactions, models.AdminExports},
		"expected_authz_revision": 1,
	}, rootHeaders)
	if grantRes.Code != http.StatusOK {
		t.Fatalf("grant transactions+exports = %d: %s", grantRes.Code, grantRes.Body.String())
	}
	var granted testEnvelope[UserDTO]
	if err := json.Unmarshal(grantRes.Body.Bytes(), &granted); err != nil {
		t.Fatal(err)
	}
	if granted.Data.Role != models.UserRoleAdmin || granted.Data.AuthzRevision != 2 ||
		!slices.Equal(granted.Data.AdminPermissions, []string{models.AdminTransactions, models.AdminExports}) {
		t.Fatalf("unexpected granted dto: %+v", granted.Data)
	}
	select {
	case ev := <-notifCh:
		if ev.Type != "authz_changed" || ev.Message != "" || ev.AuthzRevision != 2 {
			t.Fatalf("unexpected authz notification event: %+v, want Type=authz_changed Message='' AuthzRevision=2", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("expected authz_changed notification event after grant")
	}

	// 5. 并发修订号冲突（提交旧 expected_authz_revision=1）-> 409 VERSION_CONFLICT 零写入。
	staleRes := perform(router, http.MethodPut, targetPath, map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminOverview},
		"expected_authz_revision": 1,
	}, rootHeaders)
	if staleRes.Code != http.StatusConflict {
		t.Fatalf("stale revision = %d, want 409: %s", staleRes.Code, staleRes.Body.String())
	}
	var staleEnv envelope
	if err := json.Unmarshal(staleRes.Body.Bytes(), &staleEnv); err != nil || staleEnv.Code != ErrorCodeVersionConflict {
		t.Fatalf("stale revision code = %q, want %q: %s", staleEnv.Code, ErrorCodeVersionConflict, staleRes.Body.String())
	}
	if err := db.First(&checkUser, target.ID).Error; err != nil || checkUser.AuthzRevision != 2 ||
		!slices.Equal(checkUser.AdminPermissions, models.AdminPermissions{models.AdminTransactions, models.AdminExports}) {
		t.Fatalf("stale revision overwrote target: %+v", checkUser)
	}

	// 6. 双并发请求提交同一 expected_authz_revision=2：恰 1 成功 200、1 失败 409 VERSION_CONFLICT、最终修订号仅 +1 到 3。
	h.RateLimiter = ratelimit.New()
	type raceOutcome struct {
		status int
		code   string
		body   string
	}
	outcomes := make([]raceOutcome, 2)
	startGate := make(chan struct{})
	var wg sync.WaitGroup
	for i, perms := range [][]string{
		{models.AdminTransactions, models.AdminExports},
		{models.AdminOverview, models.AdminExports},
	} {
		wg.Add(1)
		go func(idx int, p []string) {
			defer wg.Done()
			<-startGate
			res := perform(router, http.MethodPut, targetPath, map[string]any{
				"role":                    models.UserRoleAdmin,
				"admin_permissions":       p,
				"expected_authz_revision": 2,
			}, rootHeaders)
			var env envelope
			_ = json.Unmarshal(res.Body.Bytes(), &env)
			outcomes[idx] = raceOutcome{status: res.Code, code: env.Code, body: res.Body.String()}
		}(i, perms)
	}
	close(startGate)
	wg.Wait()

	var okCount, conflictCount int
	for _, o := range outcomes {
		switch o.status {
		case http.StatusOK:
			okCount++
		case http.StatusConflict:
			if o.code != ErrorCodeVersionConflict {
				t.Fatalf("concurrent conflict code = %q, want %q: %s", o.code, ErrorCodeVersionConflict, o.body)
			}
			conflictCount++
		default:
			t.Fatalf("unexpected concurrent status = %d: %s", o.status, o.body)
		}
	}
	if okCount != 1 || conflictCount != 1 {
		t.Fatalf("concurrent outcomes = %+v, want exactly 1x200 and 1x409", outcomes)
	}
	if err := db.First(&checkUser, target.ID).Error; err != nil || checkUser.AuthzRevision != 3 {
		t.Fatalf("concurrent revision = %d, want 3 (only +1)", checkUser.AuthzRevision)
	}
	// 消费并发成功写入产生的那条 authz_changed(rev=3) 事件。
	select {
	case ev := <-notifCh:
		if ev.Type != "authz_changed" || ev.Message != "" || ev.AuthzRevision != 3 {
			t.Fatalf("unexpected concurrent authz event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("expected authz_changed event for revision 3")
	}

	// 7. 管理员降级为仅 exports 仍必须整单拒绝 400（不隐式降级）。
	h.RateLimiter = ratelimit.New()
	exportsOnlyUpdate := perform(router, http.MethodPut, targetPath, map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminExports},
		"expected_authz_revision": 3,
	}, rootHeaders)
	if exportsOnlyUpdate.Code != http.StatusBadRequest {
		t.Fatalf("demoting to exports-only admin = %d, want 400", exportsOnlyUpdate.Code)
	}

	// 8. 撤销最后业务权限降级为 user：未传 confirm_demote=true 返回 400 零写入。
	unconfirmedDemote := perform(router, http.MethodPut, targetPath, map[string]any{
		"role":                    models.UserRoleUser,
		"admin_permissions":       []string{},
		"expected_authz_revision": 3,
		"confirm_demote":          false,
	}, rootHeaders)
	if unconfirmedDemote.Code != http.StatusBadRequest {
		t.Fatalf("unconfirmed demote = %d, want 400: %s", unconfirmedDemote.Code, unconfirmedDemote.Body.String())
	}
	if err := db.First(&checkUser, target.ID).Error; err != nil || checkUser.Role != models.UserRoleAdmin || checkUser.AuthzRevision != 3 {
		t.Fatalf("unconfirmed demote mutated target: %+v", checkUser)
	}

	// 验证降级前管理员保底配额生效（借用本站 Plus 档基础额度，降级后立即回落至 Free 档）。
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":1}`)
	quotaSeedPlan(t, db, models.PlanCodePlus, `{"mailboxes_total":50}`)
	beforeDemote, err := quota.ResolveDimension(db, target.ID, quota.DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if beforeDemote.Limit != 50 {
		t.Fatalf("expected admin fallback floor 50 before demote, got %d", beforeDemote.Limit)
	}

	// 9. 显式确认降级成功：清空含 exports 的全部权限、修订号递增至 4、失去管理员保底配额并推送结构化事件。
	h.RateLimiter = ratelimit.New()
	demoteRes := perform(router, http.MethodPut, targetPath, map[string]any{
		"role":                    models.UserRoleUser,
		"admin_permissions":       []string{},
		"expected_authz_revision": 3,
		"confirm_demote":          true,
	}, rootHeaders)
	if demoteRes.Code != http.StatusOK {
		t.Fatalf("confirmed demote = %d: %s", demoteRes.Code, demoteRes.Body.String())
	}
	var demoted testEnvelope[UserDTO]
	if err := json.Unmarshal(demoteRes.Body.Bytes(), &demoted); err != nil {
		t.Fatal(err)
	}
	if demoted.Data.Role != models.UserRoleUser || len(demoted.Data.AdminPermissions) != 0 || demoted.Data.AuthzRevision != 4 {
		t.Fatalf("unexpected demoted dto: %+v", demoted.Data)
	}
	select {
	case ev := <-notifCh:
		if ev.Type != "authz_changed" || ev.Message != "" || ev.AuthzRevision != 4 {
			t.Fatalf("unexpected demote notification event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("expected authz_changed notification event after demote")
	}
	afterDemote, err := quota.ResolveDimension(db, target.ID, quota.DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if afterDemote.Limit != 1 {
		t.Fatalf("expected free plan limit 1 after losing admin fallback floor, got %d", afterDemote.Limit)
	}

	// 10. 目标已是普通用户再次提交 role=user 返回 400 且不推进修订号。
	repeatDemote := perform(router, http.MethodPut, targetPath, map[string]any{
		"role":                    models.UserRoleUser,
		"admin_permissions":       []string{},
		"expected_authz_revision": 4,
		"confirm_demote":          true,
	}, rootHeaders)
	if repeatDemote.Code != http.StatusBadRequest {
		t.Fatalf("demoting ordinary user = %d, want 400", repeatDemote.Code)
	}
	if err := db.First(&checkUser, target.ID).Error; err != nil || checkUser.AuthzRevision != 4 {
		t.Fatalf("repeat demote mutated revision: %+v", checkUser)
	}

	// 11. 核实 user.authorization 审计分类为 security / warning / user。
	logs := waitAuditLogged(t, db, "user.authorization")
	if logs[0].Category != auditCategorySecurity || logs[0].Severity != auditSeverityWarning || logs[0].TargetType != "user" {
		t.Fatalf("unexpected user.authorization audit profile: %+v", logs[0])
	}
}

// TestConsoleContractHandshakeZeroSideEffectsAndPublicGuardrails 全面验证 T03.2：
// /api/version 输出、缺头/错版 409 CLIENT_VERSION_MISMATCH 零副作用（含管理写、个人资料/导入/凭据导出、
// 全部 6 条共享写端点）、未授权仍隐匿 404/401、登出放行以及公开 API Key 免头放行。
func TestConsoleContractHandshakeZeroSideEffectsAndPublicGuardrails(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	owner := createShareTestUser(t, db, "contract-owner@example.test")
	if err := db.Model(&owner).Update("nickname", "OriginalNick").Error; err != nil {
		t.Fatal(err)
	}
	domain := createShareTestDomain(t, db, "contract.test", models.DomainModePrivate, &owner.ID)
	existingBox := createShareTestMailbox(t, db, owner, domain, "keep@contract.test")
	existingMsg := models.Message{
		ID:              "msg-keep-contract",
		Recipient:       existingBox.Email,
		RecipientLocal:  existingBox.LocalPart,
		RecipientDomain: existingBox.Host,
		RootDomain:      domain.Domain,
		DomainID:        &domain.ID,
		OwnerID:         &owner.ID,
		MailboxID:       &existingBox.ID,
		FromAddress:     "sender@example.test",
		Subject:         "keep me",
		Seen:            false,
		CreatedAt:       time.Now(),
		ExpiresAt:       time.Now().Add(time.Hour),
	}
	if err := db.Create(&existingMsg).Error; err != nil {
		t.Fatal(err)
	}
	// 预置一条可导出的自绑远程连接，用于验证 export-selected 缺头/错版既不记审计也不消耗一次性 verify_token。
	remoteConn := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "gmail_imap",
		Address:      "export-guard@gmail.com",
		SecretKind:   "app_password",
		SecretCipher: "plain-app-pass",
		AccessMode:   models.RemoteAccessModeSelfBound,
		Status:       "healthy",
	}
	if err := db.Create(&remoteConn).Error; err != nil {
		t.Fatal(err)
	}

	seedDomainConsent(t, db, owner.ID)
	_, plainKey, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "public-auto-key", 20, 0, nil)
	if err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)

	// 1. GET /api/version 返回 console_contract。
	verRes := perform(router, http.MethodGet, "/api/version", nil, nil)
	if verRes.Code != http.StatusOK {
		t.Fatalf("GET /api/version = %d: %s", verRes.Code, verRes.Body.String())
	}
	var verPayload testEnvelope[struct {
		Version         string `json:"version"`
		ConsoleContract string `json:"console_contract"`
	}]
	if err := json.Unmarshal(verRes.Body.Bytes(), &verPayload); err != nil {
		t.Fatal(err)
	}
	if verPayload.Data.ConsoleContract != ConsoleContractVersion {
		t.Fatalf("console_contract = %q, want %q", verPayload.Data.ConsoleContract, ConsoleContractVersion)
	}

	rootHeaders := adminLoginHeaders(t, router)
	userLogin := loginShareTestUser(t, router, owner.Email)
	userHeaders := cookieHeaders(userLogin.Result().Cookies())

	withoutContract := func(src map[string]string) map[string]string {
		out := map[string]string{}
		for k, v := range src {
			if k != ConsoleContractHeader {
				out[k] = v
			}
		}
		return out
	}
	wrongContract := func(src map[string]string) map[string]string {
		out := withoutContract(src)
		out[ConsoleContractHeader] = "2025.0"
		return out
	}
	assertMismatch409 := func(label string, res *httptest.ResponseRecorder) {
		t.Helper()
		if res.Code != http.StatusConflict {
			t.Fatalf("%s status = %d, want 409: %s", label, res.Code, res.Body.String())
		}
		var env envelope
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil || env.Code != ErrorCodeClientVersionMismatch {
			t.Fatalf("%s expected code %s, got body: %s", label, ErrorCodeClientVersionMismatch, res.Body.String())
		}
	}

	// 2. 匿名/无权用户访问管理写接口缺头或错版，仍必须返回 404（不可借 409 泄漏路由存在性）。
	for _, hdrs := range []map[string]string{nil, withoutContract(userHeaders), wrongContract(userHeaders)} {
		res := perform(router, http.MethodPost, "/api/admin/users", map[string]any{
			"email": "leak-check@example.test", "password": "password123", "role": "user",
		}, hdrs)
		if res.Code != http.StatusNotFound {
			t.Fatalf("unprivileged admin write returned %d, want 404: %s", res.Code, res.Body.String())
		}
	}

	// 3. 未登录访问普通控制台写接口缺头或错版，仍必须返回 401。
	if res := perform(router, http.MethodPatch, "/api/user/profile", map[string]any{"nickname": "Anon"}, nil); res.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous console write = %d, want 401", res.Code)
	}

	// 4. Root 缺头或错版提交管理写接口 -> 409 CLIENT_VERSION_MISMATCH，绝对零 DB 写入与零审计。
	var beforeUsers, beforeAudits int64
	db.Model(&models.User{}).Count(&beforeUsers)
	db.Model(&models.AuditLog{}).Count(&beforeAudits)

	for _, hdrs := range []map[string]string{withoutContract(rootHeaders), wrongContract(rootHeaders)} {
		assertMismatch409("admin create user", perform(router, http.MethodPost, "/api/admin/users", map[string]any{
			"email": "should-not-exist@example.test", "password": "password123", "role": "user",
		}, hdrs))
	}
	var afterUsers, afterAudits int64
	db.Model(&models.User{}).Count(&afterUsers)
	db.Model(&models.AuditLog{}).Count(&afterAudits)
	if afterUsers != beforeUsers || afterAudits != beforeAudits {
		t.Fatalf("contract-rejected admin write had side effects: users %d->%d audits %d->%d", beforeUsers, afterUsers, beforeAudits, afterAudits)
	}

	// 5. 普通用户缺头/错版提交控制台内部写接口（batch-tasks、user/profile、import-jobs、export-selected）-> 409 零副作用。
	for _, hdrs := range []map[string]string{withoutContract(userHeaders), wrongContract(userHeaders)} {
		assertMismatch409("batch-tasks", perform(router, http.MethodPost, "/api/batch-tasks", map[string]any{
			"name": "blocked-task", "mode": "quick", "targets": []string{"t@contract.test"},
		}, hdrs))
		assertMismatch409("user/profile", perform(router, http.MethodPatch, "/api/user/profile", map[string]any{
			"nickname": "ShouldNotChange",
		}, hdrs))
		assertMismatch409("import-jobs", perform(router, http.MethodPost, "/api/remote-connections/import-jobs", map[string]any{
			"family": "gmail", "text": "a@gmail.com----pass",
		}, hdrs))
	}
	var tasksCount, importJobsCount, profileAuditCount int64
	db.Model(&models.BatchTask{}).Count(&tasksCount)
	db.Model(&models.RemoteImportJob{}).Count(&importJobsCount)
	db.Model(&models.AuditLog{}).Where("action = ?", "user.profile.patch").Count(&profileAuditCount)
	var reloadedOwner models.User
	if err := db.First(&reloadedOwner, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if tasksCount != 0 || importJobsCount != 0 || profileAuditCount != 0 || reloadedOwner.Nickname != "OriginalNick" {
		t.Fatalf("console internal write leaked side effects: tasks=%d importJobs=%d profileAudits=%d nick=%q",
			tasksCount, importJobsCount, profileAuditCount, reloadedOwner.Nickname)
	}

	// export-selected：先正常校验密码签发一次性 verify_token；缺头/错版必须 409、零 remote.export 审计、不消耗 verify_token；
	// 随后补齐正确 X-Console-Contract 头使用同一 verify_token 仍可成功导出。
	verifyRes := perform(router, http.MethodPost, "/api/remote-connections/export/verify", map[string]any{
		"login_password": "password123",
	}, userHeaders)
	if verifyRes.Code != http.StatusOK {
		t.Fatalf("export verify = %d: %s", verifyRes.Code, verifyRes.Body.String())
	}
	var verifyEnv testEnvelope[struct {
		VerifyToken string `json:"verify_token"`
	}]
	if err := json.Unmarshal(verifyRes.Body.Bytes(), &verifyEnv); err != nil || verifyEnv.Data.VerifyToken == "" {
		t.Fatalf("missing verify_token: %s", verifyRes.Body.String())
	}
	exportPayload := map[string]any{"ids": []uint{remoteConn.ID}, "verify_token": verifyEnv.Data.VerifyToken}
	for _, hdrs := range []map[string]string{withoutContract(userHeaders), wrongContract(userHeaders)} {
		assertMismatch409("export-selected", perform(router, http.MethodPost, "/api/remote-connections/export-selected?family=gmail", exportPayload, hdrs))
	}
	var exportAuditCount int64
	db.Model(&models.AuditLog{}).Where("action = ?", "remote.export").Count(&exportAuditCount)
	if exportAuditCount != 0 {
		t.Fatalf("blocked export-selected wrote %d remote.export audit rows", exportAuditCount)
	}
	exportOK := perform(router, http.MethodPost, "/api/remote-connections/export-selected?family=gmail", exportPayload, userHeaders)
	if exportOK.Code != http.StatusOK || !strings.Contains(exportOK.Body.String(), remoteConn.Address) {
		t.Fatalf("export-selected with valid contract after blocked attempts = %d: %s", exportOK.Code, exportOK.Body.String())
	}

	// 6. 全部 6 条共享写端点：已登录会话缺头与错版均必须拒绝 409 零写入（封堵旧控制台缺头绕过）。
	sharedCases := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{
			name:   "generate-email",
			method: http.MethodPost,
			path:   "/api/generate-email",
			body:   map[string]any{"prefix": "blocked", "domain": domain.Domain, "terms_version": domainTermsVersion},
		},
		{
			name:   "delete-mailbox",
			method: http.MethodDelete,
			path:   "/api/mailboxes/" + uintPath(existingBox.ID),
			body:   nil,
		},
		{
			name:   "mark-email-read",
			method: http.MethodPatch,
			path:   "/api/email/" + existingMsg.ID + "/read",
			body:   map[string]any{"seen": true},
		},
		{
			name:   "delete-email",
			method: http.MethodDelete,
			path:   "/api/email/" + existingMsg.ID,
			body:   nil,
		},
		{
			name:   "clear-emails",
			method: http.MethodDelete,
			path:   "/api/emails/clear?email=" + existingBox.Email,
			body:   nil,
		},
		{
			name:   "domain-catalog-purchase",
			method: http.MethodPost,
			path:   "/api/domain-catalog/purchase",
			body: map[string]any{
				"domain": domain.Domain, "count": 1, "prefix": "buyblocked",
				"request_id": "req-blocked-shared", "terms_version": domainTermsVersion,
			},
		},
	}
	for _, sc := range sharedCases {
		for variant, hdrs := range map[string]map[string]string{
			"missing": withoutContract(userHeaders),
			"wrong":   wrongContract(userHeaders),
		} {
			assertMismatch409("shared "+sc.name+" ("+variant+")", perform(router, sc.method, sc.path, sc.body, hdrs))
		}
	}
	var mailboxCount int64
	db.Model(&models.Mailbox{}).Where("owner_id = ?", owner.ID).Count(&mailboxCount)
	if mailboxCount != 1 {
		t.Fatalf("shared write with missing/wrong header mutated mailboxes: count=%d, want 1", mailboxCount)
	}
	var keptMsg models.Message
	if err := db.First(&keptMsg, "id = ?", existingMsg.ID).Error; err != nil || keptMsg.Seen {
		t.Fatalf("shared write with missing/wrong header mutated message: err=%v seen=%v", err, keptMsg.Seen)
	}

	// 7. 公开 API Key 自动化写端点：无 X-Console-Contract 头照常成功（绝不给公开调用增加门槛）。
	apiKeyGen := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "auto", "domain": domain.Domain,
	}, map[string]string{"X-API-Key": plainKey})
	if apiKeyGen.Code != http.StatusCreated {
		t.Fatalf("API key generate-email without console header = %d, want 201: %s", apiKeyGen.Code, apiKeyGen.Body.String())
	}
	apiKeyRead := perform(router, http.MethodPatch, "/api/email/"+existingMsg.ID+"/read", map[string]any{"seen": true}, map[string]string{"X-API-Key": plainKey})
	if apiKeyRead.Code != http.StatusOK {
		t.Fatalf("API key mark-read without console header = %d, want 200: %s", apiKeyRead.Code, apiKeyRead.Body.String())
	}

	// 8. POST /api/auth/logout 在版本失配或缺失版本头时仍正常 200 放行，不困住用户。
	logoutRes := perform(router, http.MethodPost, "/api/auth/logout", nil, wrongContract(userHeaders))
	if logoutRes.Code != http.StatusOK {
		t.Fatalf("logout under mismatched contract = %d, want 200: %s", logoutRes.Code, logoutRes.Body.String())
	}
}

// TestOptionalAPIKeyConsumesRouteContractsAndIgnoresNonKeyPlanes 验证 optionalAPIKey
// 统一消费声明式 routeContracts：仅 AuthModeSessionOrAPIKey 与 AuthModeBatchTaskKey 平面鉴权并计次，
// 其余平面（含原先遗漏的 6 组路由）一律忽略 X-API-Key / api_key 且不扣额。
func TestOptionalAPIKeyConsumesRouteContractsAndIgnoresNonKeyPlanes(t *testing.T) {
	// 1. 静态核对：仅有 19 条共享自动化路由为 AuthModeSessionOrAPIKey，1 条任务结果路由为 AuthModeBatchTaskKey。
	keyPlanes := map[routeContractKey]RouteAuthMode{}
	for _, entry := range allRouteContracts() {
		if entry.Auth == AuthModeSessionOrAPIKey || entry.Auth == AuthModeBatchTaskKey {
			keyPlanes[routeContractKey{method: entry.Method, path: normalizeRoutePath(entry.Path)}] = entry.Auth
		}
	}
	for rawKey := range delegatedOperations {
		method, routePath, _ := strings.Cut(rawKey, " ")
		key := routeContractKey{method: method, path: normalizeRoutePath(routePath)}
		if keyPlanes[key] != AuthModeSessionOrAPIKey {
			t.Fatalf("delegated route %s %s auth = %q, want %q", key.method, key.path, keyPlanes[key], AuthModeSessionOrAPIKey)
		}
	}
	batchKey := routeContractKey{method: http.MethodGet, path: normalizeRoutePath(batchResultsPath)}
	if keyPlanes[batchKey] != AuthModeBatchTaskKey {
		t.Fatalf("batch results route auth = %q, want %q", keyPlanes[batchKey], AuthModeBatchTaskKey)
	}
	if len(keyPlanes) != len(delegatedOperations)+1 {
		t.Fatalf("api-key-enabled route count = %d, want %d", len(keyPlanes), len(delegatedOperations)+1)
	}

	// 2. 端到端验证 6 组历史遗漏路由 + 正常自动化路由 + 未匹配路径。
	db := httpTestDB(t)
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":100}`)
	owner := createShareTestUser(t, db, "t03-m5-owner@example.test")
	domain := createShareTestDomain(t, db, "t03m5.test", models.DomainModePrivate, &owner.ID)
	box := createShareTestMailbox(t, db, owner, domain, "inbox@t03m5.test")
	msg := models.Message{
		ID:              "msg-t03m5-1",
		Recipient:       box.Email,
		RecipientLocal:  box.LocalPart,
		RecipientDomain: box.Host,
		RootDomain:      domain.Domain,
		DomainID:        &domain.ID,
		OwnerID:         &owner.ID,
		MailboxID:       &box.ID,
		FromAddress:     "sender@example.test",
		Subject:         "hello",
		CreatedAt:       time.Now(),
		ExpiresAt:       time.Now().Add(time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	group := models.RemoteConnectionGroup{OwnerID: owner.ID, Family: models.RemoteFamilyGmail, Name: "grp-a"}
	if err := db.Create(&group).Error; err != nil {
		t.Fatal(err)
	}
	tag := models.RemoteConnectionTag{OwnerID: owner.ID, Name: "tag-a"}
	if err := db.Create(&tag).Error; err != nil {
		t.Fatal(err)
	}
	delivery := models.EmailDelivery{
		ID:           "deliv-t03m5-1",
		Purpose:      models.EmailDeliveryPurposeRegistrationVerification,
		Recipient:    owner.Email,
		Subject:      "verify",
		MessageJSON:  `{}`,
		SettingsJSON: `{}`,
		Status:       models.EmailDeliveryStatusPending,
		Stage:        "queued",
	}
	if err := db.Create(&delivery).Error; err != nil {
		t.Fatal(err)
	}
	task := models.BatchTask{OwnerID: owner.ID, Name: "t03m5-batch", Mode: "quick", Status: "draft"}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}

	svc := auth.APIKeyService{DB: db}
	key, plainKey, err := svc.CreateFor(&owner.ID, "t03m5-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	taskKey, taskKeyPlain, err := svc.CreateBatchReader(owner.ID, task.ID, "t03m5-task-key", 10)
	if err != nil {
		t.Fatal(err)
	}

	h := &Handler{
		Config: config.Config{
			DevMode:               true,
			SessionSecret:         "test-session",
			FrontendDist:          t.TempDir(),
			AllowAPIKeyQueryParam: true,
		},
		DB:       db,
		APIKeys:  svc,
		Sessions: auth.NewSessionService("test-session", db),
	}
	h.SetCalendar(localday.SystemLocal())
	router := NewRouter(h)

	// 2a. 5 组会话专属路由仅携带有效 X-API-Key（无会话）必须返回 401 而非 403，且不消耗额度。
	sessionOnlyCases := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/remote-connection-groups?family=gmail", nil},
		{http.MethodPost, "/api/remote-connection-groups", map[string]any{"family": "gmail", "name": "grp-new"}},
		{http.MethodPatch, "/api/remote-connection-groups/" + uintPath(group.ID) + "?family=gmail", map[string]any{"name": "grp-renamed"}},
		{http.MethodDelete, "/api/remote-connection-groups/" + uintPath(group.ID) + "?family=gmail", nil},
		{http.MethodGet, "/api/remote-connection-tags", nil},
		{http.MethodPost, "/api/remote-connection-tags", map[string]any{"name": "tag-new"}},
		{http.MethodDelete, "/api/remote-connection-tags/" + uintPath(tag.ID), nil},
		{http.MethodGet, "/api/emails/recent", nil},
		{http.MethodGet, "/api/quota/usage", nil},
		{http.MethodGet, "/api/messages/" + msg.ID + "/extractions", nil},
	}
	for _, tc := range sessionOnlyCases {
		h.RateLimiter = ratelimit.New()
		res := perform(router, tc.method, tc.path, tc.body, map[string]string{"X-API-Key": plainKey})
		if res.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s with X-API-Key only = %d, want 401: %s", tc.method, tc.path, res.Code, res.Body.String())
		}
	}

	// 2b. 匿名路由 GET /api/email-deliveries/:id 携带有效或无效 X-API-Key 均必须忽略 Key 正常响应。
	for _, hdrVal := range []string{plainKey, "definitely-invalid-key"} {
		h.RateLimiter = ratelimit.New()
		okRes := perform(router, http.MethodGet, "/api/email-deliveries/"+delivery.ID, nil, map[string]string{"X-API-Key": hdrVal})
		if okRes.Code != http.StatusOK {
			t.Fatalf("GET /api/email-deliveries/%s with X-API-Key=%q = %d, want 200: %s", delivery.ID, hdrVal, okRes.Code, okRes.Body.String())
		}
		missRes := perform(router, http.MethodGet, "/api/email-deliveries/nonexistent", nil, map[string]string{"X-API-Key": hdrVal})
		if missRes.Code != http.StatusNotFound {
			t.Fatalf("GET /api/email-deliveries/nonexistent with X-API-Key=%q = %d, want 404: %s", hdrVal, missRes.Code, missRes.Body.String())
		}
	}

	// 2c. 已登录会话携带无效或有效 X-API-Key（及 query api_key）访问上述 5 组会话路由，必须忽略 Key 正常响应。
	baseSession := purchaseSessionHeaders(t, h, owner)
	baseSession["Sec-Fetch-Site"] = "same-origin"
	baseSession[ConsoleContractHeader] = ConsoleContractVersion
	for _, extra := range []map[string]string{
		{"X-API-Key": "definitely-invalid-key"},
		{"X-API-Key": plainKey},
	} {
		hdrs := map[string]string{}
		for k, v := range baseSession {
			hdrs[k] = v
		}
		for k, v := range extra {
			hdrs[k] = v
		}
		for _, path := range []string{
			"/api/remote-connection-groups?family=gmail",
			"/api/remote-connection-tags",
			"/api/emails/recent",
			"/api/quota/usage",
			"/api/messages/" + msg.ID + "/extractions",
		} {
			h.RateLimiter = ratelimit.New()
			res := perform(router, http.MethodGet, path, nil, hdrs)
			if res.Code != http.StatusOK {
				t.Fatalf("GET %s with session + %v = %d, want 200: %s", path, extra, res.Code, res.Body.String())
			}
		}
	}
	// 会话写接口携带无效 X-API-Key 同样忽略 Key 正常创建。
	h.RateLimiter = ratelimit.New()
	writeHdrs := map[string]string{}
	for k, v := range baseSession {
		writeHdrs[k] = v
	}
	writeHdrs["X-API-Key"] = "definitely-invalid-key"
	createTagRes := perform(router, http.MethodPost, "/api/remote-connection-tags", map[string]any{"name": "tag-session-ok"}, writeHdrs)
	if createTagRes.Code != http.StatusCreated {
		t.Fatalf("POST /api/remote-connection-tags with session + bad X-API-Key = %d, want 201: %s", createTagRes.Code, createTagRes.Body.String())
	}
	// query 参数 api_key 在非 Key 平面同样被忽略且不加警告头。
	h.RateLimiter = ratelimit.New()
	queryIgnored := perform(router, http.MethodGet, "/api/quota/usage?api_key=definitely-invalid-key", nil, baseSession)
	if queryIgnored.Code != http.StatusOK || queryIgnored.Header().Get("X-API-Key-Warning") != "" {
		t.Fatalf("session route with ?api_key = %d warning=%q, want 200 and no warning", queryIgnored.Code, queryIgnored.Header().Get("X-API-Key-Warning"))
	}

	// 2d. 未匹配路由携带 X-API-Key 返回 404 不扣额。
	unmatched := perform(router, http.MethodGet, "/api/does-not-exist-t03m5", nil, map[string]string{"X-API-Key": plainKey})
	if unmatched.Code != http.StatusNotFound {
		t.Fatalf("unmatched route with X-API-Key = %d, want 404", unmatched.Code)
	}

	var refreshed models.APIKey
	if err := db.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 0 || refreshed.TotalUsed != 0 || refreshed.LastUsedAt != nil {
		t.Fatalf("non-key-plane calls consumed quota: used_today=%d total_used=%d last_used_at=%v", refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}
	var usageLogs int64
	if err := db.Model(&models.APIUsageLog{}).Where("api_key_id = ?", key.ID).Count(&usageLogs).Error; err != nil || usageLogs != 0 {
		t.Fatalf("non-key-plane calls wrote %d APIUsageLog rows (err=%v)", usageLogs, err)
	}

	// 2e. 自动化平面（含 AllowAPIKeyQueryParam）与批量任务 Key 平面仍正常鉴权并计次。
	h.RateLimiter = ratelimit.New()
	autoRes := perform(router, http.MethodGet, "/api/domains/available?api_key="+plainKey, nil, nil)
	if autoRes.Code != http.StatusOK || autoRes.Header().Get("X-API-Key-Warning") != "query-string-detected" {
		t.Fatalf("automation route with ?api_key = %d warning=%q: %s", autoRes.Code, autoRes.Header().Get("X-API-Key-Warning"), autoRes.Body.String())
	}
	if err := db.First(&refreshed, key.ID).Error; err != nil || refreshed.TotalUsed != 1 {
		t.Fatalf("automation route did not meter: total_used=%d err=%v", refreshed.TotalUsed, err)
	}

	h.RateLimiter = ratelimit.New()
	batchRes := perform(router, http.MethodGet, "/api/batch-tasks/"+uintPath(task.ID)+"/results", nil, map[string]string{"X-API-Key": taskKeyPlain})
	if batchRes.Code != http.StatusOK {
		t.Fatalf("batch results with task key = %d, want 200: %s", batchRes.Code, batchRes.Body.String())
	}
	var refreshedTaskKey models.APIKey
	if err := db.First(&refreshedTaskKey, taskKey.ID).Error; err != nil || refreshedTaskKey.TotalUsed != 1 {
		t.Fatalf("batch task key did not meter: total_used=%d err=%v", refreshedTaskKey.TotalUsed, err)
	}
}
