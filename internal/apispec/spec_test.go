package apispec

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestOperationIDsUnique(t *testing.T) {
	seen := map[string]bool{}
	for _, op := range Operations() {
		if op.ID == "" {
			t.Fatalf("operation with empty id: %+v", op)
		}
		if seen[op.ID] {
			t.Fatalf("duplicate operation id %q", op.ID)
		}
		seen[op.ID] = true
	}
}

func TestSpecScopeExcludesVersionedInternalAndStreams(t *testing.T) {
	doc := OpenAPIDocument(Config{BaseURL: "https://mail.example.com", Version: "test"})
	data, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	body := string(data)
	for _, forbidden := range []string{
		"/api/v1",
		"/api/admin",
		"/api/auth",
		"/api/oauth",
		"/api/user/",
		"/api/users",
		"/api/inbox-stream",
		"/api/notification-stream",
		"/api/announcement-stream",
		"/api/api-keys",
		"/yyds",
		"YYDS",
		"SSE",
	} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("OpenAPI document should not contain %q", forbidden)
		}
	}
	for path := range doc.Paths {
		if !strings.HasPrefix(path, "/api/") {
			t.Fatalf("path %q does not use documented public API prefixes", path)
		}
	}
}

func TestStatsHeldDomainMailboxesIsSessionOnlyAndOptional(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	stats := doc.Components.Schemas["StatsData"]
	const field = "held_domain_mailboxes"
	count, ok := schemaProperties(stats)[field].(Schema)
	if !ok || count["type"] != "integer" || count["format"] != "int64" || count["description"] == nil {
		t.Fatalf("missing documented int64 %s: %v", field, count)
	}
	for _, name := range stats["required"].([]string) {
		if name == field {
			t.Fatal("API key responses do not include the session mailbox count")
		}
	}
	assertSchemaOmitsProperties(t, doc, "PublicStatsData", field)
}

func TestPublicStatsIsPublicMetaNotAutomation(t *testing.T) {
	var found bool
	for _, op := range Operations() {
		if op.Path != "/api/public-stats" {
			continue
		}
		found = true
		if op.ID != "publicStats" {
			t.Fatalf("public-stats id = %q, want publicStats", op.ID)
		}
		if op.Auth != AuthPublic {
			t.Fatalf("public-stats auth = %s, want public", op.Auth)
		}
		if !hasTag(op.Tags, TagPublicMeta) {
			t.Fatalf("public-stats missing public meta tag: %v", op.Tags)
		}
		if op.IsAutomation() {
			t.Fatal("public-stats must not be automation")
		}
	}
	if !found {
		t.Fatal("missing GET /api/public-stats operation")
	}
	for _, op := range AutomationOperations() {
		if op.Path == "/api/public-stats" || op.ID == "publicStats" {
			t.Fatalf("automation surface leaked public-stats %s", op.ID)
		}
	}
}

func TestShareAndWebhookManagementAreSessionOnly(t *testing.T) {
	for _, op := range Operations() {
		if strings.HasPrefix(op.Path, "/api/share-links") || strings.HasPrefix(op.Path, "/api/webhooks") {
			if op.Auth != AuthSession {
				t.Fatalf("%s %s auth = %s, want session", op.Method, op.Path, op.Auth)
			}
			if !hasTag(op.Tags, TagWebSession) {
				t.Fatalf("%s %s missing web session tag", op.Method, op.Path)
			}
		}
	}
}

func TestDNSProviderManagementIsWebSessionNotAutomation(t *testing.T) {
	found := 0
	for _, op := range Operations() {
		if !strings.HasPrefix(op.Path, "/api/dns-providers") && !strings.HasPrefix(op.Path, "/api/dns-change-sets") {
			continue
		}
		found++
		if op.Auth != AuthSession {
			t.Fatalf("%s %s auth = %s, want session", op.Method, op.Path, op.Auth)
		}
		if !hasTag(op.Tags, TagWebSession) {
			t.Fatalf("%s %s missing web session tag", op.Method, op.Path)
		}
		if op.IsAutomation() {
			t.Fatalf("%s %s leaked into automation", op.Method, op.Path)
		}
	}
	if found == 0 {
		t.Fatal("missing DNS provider OpenAPI operations")
	}
}

func TestPublicShareSurfaceIsMailboxOnly(t *testing.T) {
	doc := OpenAPIDocument(Config{BaseURL: "https://mail.example.com", Version: "test"})
	data, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	body := string(data)
	for _, forbidden := range []string{
		"/api/shared/{token}/access",
		"PublicSharedMessage",
		"SharedAccessRequest",
		"password_required",
		"clear_password",
		`"password"`,
		"message share",
		"邮件分享",
	} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("OpenAPI document should not contain share/password main resource text %q", forbidden)
		}
	}
	wantPaths := map[string]bool{
		"/api/shared/{token}":                       false,
		"/api/shared/{token}/messages":              false,
		"/api/shared/{token}/messages/{message_id}": false,
	}
	for _, op := range PublicShareOperations() {
		seen, ok := wantPaths[op.Path]
		if !ok {
			t.Fatalf("unexpected public share operation path %q", op.Path)
		}
		if seen {
			t.Fatalf("duplicate public share operation path %q", op.Path)
		}
		wantPaths[op.Path] = true
	}
	for path, seen := range wantPaths {
		if !seen {
			t.Fatalf("missing public share operation path %q", path)
		}
	}
	assertSchemaOmitsProperties(t, doc, "ShareLink", "message_id", "password", "password_set", "clear_password")
	assertSchemaOmitsProperties(t, doc, "CreateShareLinkRequest", "message_id", "password", "clear_password")
	assertSchemaOmitsProperties(t, doc, "PatchShareLinkRequest", "message_id", "password", "clear_password")
	assertSchemaOmitsProperties(t, doc, "PublicSharedLocked", "message", "password", "password_required")
	assertSchemaOmitsProperties(t, doc, "ShareLinkAccessLog", "message_id", "password", "clear_password")
}

func TestMarkdownAndSkillStayOnPublicAutomationBoundary(t *testing.T) {
	for name, body := range map[string]string{
		"docs":  Markdown(Config{BaseURL: "https://mail.example.com"}),
		"skill": SkillMarkdown(Config{BaseURL: "https://mail.example.com"}),
	} {
		for _, forbidden := range []string{
			"/api/v1",
			"/api/admin",
			"/api/auth",
			"/api/oauth",
			"/api/user/",
			"/api/users",
			"/api/inbox-stream",
			"/api/notification-stream",
			"/api/announcement-stream",
			"/api/api-keys",
			"/yyds",
			"YYDS",
			"SSE",
			"/api/shared/:token/access",
			"PublicSharedMessage",
			"password_required",
			"clear_password",
			"message share",
			"邮件分享",
		} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("%s should not contain %q", name, forbidden)
			}
		}
	}
}

func assertSchemaOmitsProperties(t *testing.T, doc OpenAPI, name string, forbidden ...string) {
	t.Helper()
	schema, ok := doc.Components.Schemas[name]
	if !ok {
		t.Fatalf("schema %q missing", name)
	}
	properties := schemaProperties(schema)
	if properties == nil {
		t.Fatalf("schema %q properties missing", name)
	}
	for _, property := range forbidden {
		if _, ok := properties[property]; ok {
			t.Fatalf("schema %q should not expose property %q", name, property)
		}
	}
}

func schemaProperties(schema Schema) map[string]any {
	switch props := schema["properties"].(type) {
	case map[string]any:
		return props
	case Schema:
		return props
	default:
		return nil
	}
}

func schemaAsMap(value any) map[string]any {
	switch typed := value.(type) {
	case map[string]any:
		return typed
	case Schema:
		return typed
	default:
		return nil
	}
}

func assertWriteOnlyProperty(t *testing.T, doc OpenAPI, schemaName, property string) {
	t.Helper()
	schema, ok := doc.Components.Schemas[schemaName]
	if !ok {
		t.Fatalf("schema %q missing", schemaName)
	}
	props := schemaProperties(schema)
	if props == nil {
		t.Fatalf("schema %q properties missing", schemaName)
	}
	field := schemaAsMap(props[property])
	if field == nil {
		t.Fatalf("schema %q property %q missing", schemaName, property)
	}
	if field["writeOnly"] != true {
		t.Fatalf("schema %q property %q should be writeOnly, got %#v", schemaName, property, field["writeOnly"])
	}
}

func TestRemoteManagementContractsAreTypedAndSessionOnly(t *testing.T) {
	var remoteOps []Operation
	for _, op := range Operations() {
		if strings.HasPrefix(op.Path, "/api/remote-connections") ||
			strings.HasPrefix(op.Path, "/api/remote-connection-groups") ||
			strings.HasPrefix(op.Path, "/api/remote-connection-tags") {
			remoteOps = append(remoteOps, op)
		}
	}
	if len(remoteOps) < 20 {
		t.Fatalf("expected full remote management surface, got %d ops", len(remoteOps))
	}
	for _, op := range remoteOps {
		if op.Auth != AuthSession {
			t.Fatalf("%s %s auth = %s, want session", op.Method, op.Path, op.Auth)
		}
		if !hasTag(op.Tags, TagWebSession) {
			t.Fatalf("%s %s missing web session tag", op.Method, op.Path)
		}
		if op.IsAutomation() {
			t.Fatalf("%s %s must not be automation", op.Method, op.Path)
		}
		primary := op.PrimaryResponse()
		// Binary downloads / event streams intentionally omit JSON envelope schemas.
		if strings.HasSuffix(op.Path, "/raw") || strings.Contains(op.Path, "/attachments/") || strings.HasSuffix(op.Path, "/download-all") || strings.HasSuffix(op.Path, "/stream") || strings.HasSuffix(op.Path, "/export-selected") {
			continue
		}
		// New automation account list, live Graph extras, refresh jobs may use EnvelopeGeneric until specialized DTOs land.
		if op.Path == "/api/remote-mail/accounts" || strings.Contains(op.Path, "/live-messages/") || strings.Contains(op.Path, "/refresh-") {
			if primary.SchemaName == "EnvelopeGeneric" || primary.SchemaName == "" {
				continue
			}
		}
		if primary.SchemaName == "" || primary.SchemaName == "EnvelopeGeneric" {
			t.Fatalf("%s %s still uses generic/empty response schema %q", op.Method, op.Path, primary.SchemaName)
		}
		if !strings.HasPrefix(primary.SchemaName, "Envelope") {
			t.Fatalf("%s %s response schema %q is not an envelope", op.Method, op.Path, primary.SchemaName)
		}
	}

	for _, op := range AutomationOperations() {
		if strings.Contains(op.Path, "remote-connection") {
			t.Fatalf("automation surface leaked remote path %s", op.Path)
		}
	}

	doc := OpenAPIDocument(Config{BaseURL: "https://mail.example.com", Version: "test"})
	assertSchemaOmitsProperties(t, doc, "RemoteConnection", "secret", "refresh_token", "app_password", "secret_cipher")
	assertSchemaOmitsProperties(t, doc, "RemoteConnectionCreateRequest", "secret_cipher", "has_secret")
	assertSchemaOmitsProperties(t, doc, "RemoteCredentialUpdateRequest", "secret", "secret_cipher", "app_password")

	assertWriteOnlyProperty(t, doc, "RemoteConnectionCreateRequest", "secret")
	assertWriteOnlyProperty(t, doc, "RemoteCredentialUpdateRequest", "refresh_token")

	docs := Markdown(Config{BaseURL: "https://mail.example.com"})
	skill := SkillMarkdown(Config{BaseURL: "https://mail.example.com"})
	for _, needle := range []string{
		"/api/remote-connections",
		"本地查询别名",
		"X-API-Key",
		"cookie",
	} {
		if !strings.Contains(docs, needle) {
			t.Fatalf("docs.md missing remote guidance %q", needle)
		}
	}
	if !strings.Contains(docs, "不要") {
		t.Fatal("docs.md should warn operators not to treat remote management as API-key automation")
	}
	if !strings.Contains(skill, "/api/remote-connections") {
		t.Fatal("skill.md should explicitly mention remote management exclusion")
	}
	if strings.Contains(skill, "POST /api/remote-connections") {
		t.Fatal("skill.md must not list remote management as callable automation endpoints")
	}
	for _, forbidden := range []string{"\"refresh_token\": \"ey", "\"secret\": \"ya29", "enc:"} {
		if strings.Contains(docs, forbidden) {
			t.Fatalf("docs leaked secret material text %q", forbidden)
		}
	}
}
