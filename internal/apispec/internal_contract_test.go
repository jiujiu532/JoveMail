package apispec

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"jovemail/internal/models"
)

func TestInternalContractScopeAndMetadata(t *testing.T) {
	doc := InternalContractDocument(Config{BaseURL: "https://mail.example.com", Version: "1.1.0"})
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	body := string(raw)

	// 内部契约同样严禁出现禁止词与敏感凭据字段。
	for _, forbidden := range []string{"SSE", "/yyds", "YYDS", "password_hash", "avatar_url", "secret_cipher"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("internal contract document must not contain %q", forbidden)
		}
	}

	if doc.XJovemailConsoleMeta.Version != ConsoleContractVersion {
		t.Fatalf("contract version = %q, want %q", doc.XJovemailConsoleMeta.Version, ConsoleContractVersion)
	}
	if doc.XJovemailConsoleMeta.Header != ConsoleContractHeader {
		t.Fatalf("contract header = %q, want %q", doc.XJovemailConsoleMeta.Header, ConsoleContractHeader)
	}

	// 17 项权限目录与 models.AllAdminPermissions 双向一致，且仅 exports 非独立业务权限。
	catalog := AdminPermissionCatalog()
	allModelPerms := models.AllAdminPermissions()
	if len(catalog) != len(allModelPerms) {
		t.Fatalf("catalog len = %d, want %d", len(catalog), len(allModelPerms))
	}
	catalogKeys := make([]string, 0, len(catalog))
	for _, item := range catalog {
		catalogKeys = append(catalogKeys, item.Key)
		if item.LabelZH == "" || item.LabelEN == "" {
			t.Fatalf("permission %q missing localized labels", item.Key)
		}
		if wantBiz := models.IsBusinessAdminPermission(item.Key); item.Business != wantBiz {
			t.Fatalf("permission %q business=%v, want %v", item.Key, item.Business, wantBiz)
		}
	}
	for _, perm := range allModelPerms {
		if !slices.Contains(catalogKeys, perm) {
			t.Fatalf("permission %q missing from AdminPermissionCatalog", perm)
		}
	}

	// 操作 ID 与 (method, path) 必须唯一。
	seenIDs := map[string]bool{}
	seenRoutes := map[string]string{}
	for _, route := range InternalContractRoutes() {
		if route.ID == "" {
			t.Fatalf("internal route missing operation id: %+v", route)
		}
		if seenIDs[route.ID] {
			t.Fatalf("duplicate internal operation id %q", route.ID)
		}
		seenIDs[route.ID] = true
		key := route.Method + " " + route.Path
		if prev, exists := seenRoutes[key]; exists {
			t.Fatalf("duplicate internal route %s: %s and %s", key, prev, route.ID)
		}
		seenRoutes[key] = route.ID
	}

	// 核心契约样例与授权接口 schema 必须完备。
	for _, schemaName := range []string{
		"ConsoleContractInfo",
		"ConsoleErrorEnvelope",
		"AdminPermissionKey",
		"UserAuthorizationRequest",
		"AdminUser",
		"EnvelopeAdminUser",
		"AuthMeData",
		"ConsoleListQuery",
		"ConsoleListMeta",
		"ConsoleScopeSelection",
		"ConsoleTaskSummary",
		"ConsoleExportCreateRequest",
		"ConsoleExportAccepted",
		"ConsoleExportRecord",
	} {
		if _, exists := doc.Components.Schemas[schemaName]; !exists {
			t.Fatalf("internal contract missing schema %q", schemaName)
		}
	}

	// 公开 VersionData 包含可选 console_contract 字段，且公开快照绝不混入内部管理路由。
	pubDoc := OpenAPIDocument(Config{BaseURL: "https://mail.example.com", Version: "1.1.0"})
	versionProps := schemaProperties(pubDoc.Components.Schemas["VersionData"])
	if field := schemaAsMap(versionProps["console_contract"]); field == nil || field["type"] != "string" {
		t.Fatalf("public VersionData missing console_contract string field: %+v", versionProps["console_contract"])
	}
	for _, op := range AutomationOperations() {
		if strings.HasPrefix(op.Path, "/api/admin") || strings.HasPrefix(op.Path, "/api/dns-") {
			t.Fatalf("public automation leaked console admin route %s %s", op.Method, op.Path)
		}
	}
}
