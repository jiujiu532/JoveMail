package apispec

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"jovemail/internal/models"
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
		"/api/public-sources",
		"/api/public-catalog",
		"/api/public-mail",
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

func TestMailPlanesDocumentDomainAndAdvancedSettings(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	for name := range doc.Components.Schemas {
		kind := strings.TrimPrefix(name, "Envelope")
		if strings.HasPrefix(kind, "PublicSource") || strings.HasPrefix(kind, "PublicCredential") ||
			strings.HasPrefix(kind, "PublicPurchase") || strings.HasPrefix(kind, "PublicMail") {
			t.Errorf("unexpected third-party schema %s", name)
		}
	}
	settings := doc.Components.Schemas["MailPlanesData"]
	props := schemaProperties(settings)
	required, _ := settings["required"].([]string)
	for _, field := range []string{
		"domain_enabled", "domain_unit_cents", "domain_buy_min", "domain_buy_max", "domain_ttl_min_hours", "domain_ttl_max_hours",
		"advanced_enabled", "advanced_buy_min", "advanced_buy_max", "families",
	} {
		if props[field] == nil || !slices.Contains(required, field) {
			t.Errorf("missing required mail setting %q", field)
		}
	}
	assertSchemaOmitsProperties(t, doc, "MailPlanesData", "public_enabled", "public_buy_min", "public_buy_max", "public_ttl_min_hours", "public_ttl_max_hours")
}

func TestPurchaseConfirmationAndDeliveryPrivacy(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	checkout := doc.Components.Schemas["CheckoutRequest"]
	required, _ := checkout["required"].([]string)
	if !slices.Contains(required, "expected_cents") {
		t.Fatal("checkout must include the confirmed amount")
	}
	assertSchemaFields(t, doc.Components.Schemas, "AdvancedPurchaseItem", []string{"expires_at"}, nil)
	purchase := schemaProperties(doc.Components.Schemas["DomainPurchaseRequest"])
	for _, name := range []string{"expected_cents", "expected_covered", "expected_unit_cents"} {
		field, ok := purchase[name].(Schema)
		if !ok || field["type"] != "integer" || field["format"] != "int64" {
			t.Errorf("invalid purchase confirmation field %s", name)
		}
	}
	expires, _ := schemaProperties(doc.Components.Schemas["DomainPurchaseItem"])["expires_at"].(Schema)
	if expires["nullable"] != true {
		t.Error("permanent mailbox expiry must allow null")
	}
	assertSchemaOmitsProperties(t, doc, "WebhookDelivery", "response_body", "payload_json")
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
			"/api/public-sources",
			"/api/public-catalog",
			"/api/public-mail",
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

func TestRemoteImportProgressContract(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	for _, action := range []string{"pull-all", "sync"} {
		responses := doc.Paths["/api/remote-connections/{id}/"+action]["post"].Responses
		if responses["400"].Content["application/json"].Schema["$ref"] != "#/components/schemas/RemoteImportError" {
			t.Errorf("missing partial result contract for %s", action)
		}
	}
	result := doc.Components.Schemas["RemotePullAllResult"]
	required, _ := result["required"].([]string)
	for _, field := range []string{"complete", "folders", "imported"} {
		if !slices.Contains(required, field) {
			t.Errorf("missing pull field %s", field)
		}
	}
	progress, _ := schemaProperties(doc.Components.Schemas["RemoteImportError"])["data"].(Schema)
	if progress["nullable"] != true || schemaProperties(progress)["stopped_reason"] == nil || schemaProperties(progress)["imported"] == nil {
		t.Error("failure must allow absent or partial progress")
	}
}

func TestReviewIdentityAndSyncContracts(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	for _, tc := range []struct {
		path, method, name string
		min                int
	}{
		{"/api/emails/clear", "delete", "mailbox_id", 0},
		{"/api/remote-connections/refresh-logs", "get", "before_id", 1},
	} {
		op := doc.Paths[tc.path][tc.method]
		if !slices.ContainsFunc(op.Parameters, func(p OpenAPIParameter) bool {
			return p.Name == tc.name && p.In == "query" && !p.Required && p.Schema["minimum"] == tc.min
		}) {
			t.Errorf("missing %s on %s", tc.name, tc.path)
		}
	}
	for path, method := range map[string]string{"/api/emails/clear": "delete", "/api/emails/next": "get", "/api/domains/{id}/leave-pool": "post", "/api/billing/checkout": "post"} {
		if doc.Paths[path][method].Responses["409"].Content["application/json"].Schema["$ref"] != "#/components/schemas/ErrorEnvelope" {
			t.Errorf("missing conflict for %s", path)
		}
	}
	selection, _ := schemaProperties(doc.Components.Schemas["RemoteRefreshJobCreateRequest"])["connection_ids"].(Schema)
	item, _ := selection["items"].(Schema)
	if selection["minItems"] != 1 || item["minimum"] != 1 {
		t.Error("explicit refresh scope must contain positive IDs")
	}
	leave := operationByID("leavePoolDomain")
	if leave.Auth != AuthSession || leave.IsAutomation() || leave.RequestBody == nil || !leave.RequestBody.Required || leave.RequestBody.SchemaName != "LeavePoolRequest" {
		t.Fatal("withdrawal must require session and original ledger")
	}
	schema := doc.Components.Schemas["LeavePoolRequest"]
	required, _ := schema["required"].([]string)
	ledger, _ := schemaProperties(schema)["ledger_id"].(Schema)
	if !slices.Contains(required, "ledger_id") || ledger["minimum"] != 1 {
		t.Error("withdrawal requires a positive ledger ID")
	}
	sync := doc.Components.Schemas["RemoteSyncResult"]
	required, _ = sync["required"].([]string)
	if !slices.Contains(required, "complete") || schemaProperties(sync)["stopped_reason"] == nil || operationByID("listRemoteRefreshLogs").PrimaryResponse().SchemaName != "EnvelopeRemoteRefreshLogs" {
		t.Error("sync outcome or history is incomplete")
	}
}

func TestMailboxPurchaseErrorResponses(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	quick := doc.Components.Schemas["GenerateEmailRequest"]
	price, _ := schemaProperties(quick)["expected_unit_cents"].(Schema)
	required, _ := quick["required"].([]string)
	if price["format"] != "int64" || price["type"] != "integer" || slices.Contains(required, "expected_unit_cents") {
		t.Error("quick creation must accept an optional confirmed unit price")
	}
	quote := doc.Paths["/api/billing/domain-quote"]["post"].Responses
	if quote["409"].Content["application/json"].Schema["$ref"] != "#/components/schemas/ErrorEnvelope" {
		t.Error("domain quote lacks 409 response")
	}
	if _, requiresConsent := quote["428"]; requiresConsent {
		t.Error("quoting alone must not require accepting purchase terms")
	}
	for _, path := range []string{"/api/generate-email", "/api/domain-catalog/purchase", "/api/advanced-catalog/purchase"} {
		for _, status := range []string{"409", "428"} {
			resp := doc.Paths[path]["post"].Responses[status]
			if resp.Content["application/json"].Schema["$ref"] != "#/components/schemas/ErrorEnvelope" || resp.Description == "" {
				t.Errorf("POST %s missing error response %s", path, status)
			}
		}
	}
}

func TestRemoteCopyDetailContract(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	schemas := doc.Components.Schemas
	for path, envelope := range map[string]string{
		"/api/remote-connections/{id}/messages/{message_id}": "EnvelopeRemoteCopyDetail",
		"/api/remote-mail/messages/{message_id}":             "EnvelopeMessageDetail",
		"/api/email/{id}":                                    "EnvelopeMessageDetail",
	} {
		get := doc.Paths[path]["get"]
		ref := get.Responses["200"].Content["application/json"].Schema["$ref"]
		if ref != "#/components/schemas/"+envelope {
			t.Errorf("GET %s response = %v, want %s", path, ref, envelope)
		}
	}
	for _, op := range Operations() {
		if op.PrimaryResponse().SchemaName == "EnvelopeRemoteCopyDetail" && op.ID != "getRemoteMessage" {
			t.Errorf("%s leaked the remote copy response", op.ID)
		}
	}
	for _, name := range []string{"MessageDetail", "RemoteCopyDetail"} {
		data := schemaAsMap(schemaProperties(schemas["Envelope"+name])["data"])
		if data["$ref"] != "#/components/schemas/"+name {
			t.Errorf("Envelope%s data = %v", name, data)
		}
		assertSchemaFields(t, schemas, name,
			[]string{"id", "recipient", "from_address", "subject", "seen", "attachment_count", "attachments", "created_at", "expires_at"},
			[]string{"from_name", "verification_code", "text_content", "html_content", "headers_json"})
	}
	assertSchemaOmitsProperties(t, doc, "MessageDetail", "raw_available", "body_coverage", "source_folder", "provider_has_attachments")
	assertSchemaFields(t, schemas, "RemoteCopyDetail", []string{"raw_available", "body_coverage"}, []string{"source_folder", "provider_has_attachments"})
	props := schemaProperties(schemas["RemoteCopyDetail"])
	for _, name := range []string{"raw_available", "provider_has_attachments"} {
		if schemaAsMap(props[name])["type"] != "boolean" {
			t.Errorf("%s must be boolean", name)
		}
	}
	for name, want := range map[string][]string{"body_coverage": {"unknown", "preview", "provider_body"}, "source_folder": {"inbox", "junk"}} {
		field := schemaAsMap(props[name])
		enum, _ := field["enum"].([]string)
		if field["type"] != "string" || !slices.Equal(enum, want) {
			t.Errorf("invalid %s values: %v", name, field)
		}
	}
	for detail, name := range map[string]string{"MessageDetail": "AttachmentMetadata", "RemoteCopyDetail": "RemoteCopyAttachmentMetadata"} {
		attachments := schemaAsMap(schemaProperties(schemas[detail])["attachments"])
		if attachments["type"] != "array" || schemaAsMap(attachments["items"])["$ref"] != "#/components/schemas/"+name {
			t.Errorf("%s attachments = %v, want %s array", detail, attachments, name)
		}
		assertSchemaFields(t, schemas, name, []string{"id", "sequence", "size_bytes", "inline", "downloadable", "created_at"},
			[]string{"message_id", "filename", "content_type", "disposition", "content_id", "transfer_encoding", "sha256"})
	}
	assertSchemaFields(t, schemas, "AttachmentMetadata", nil, []string{"download_url"})
	assertSchemaOmitsProperties(t, doc, "RemoteCopyAttachmentMetadata", "download_url", "storage_key")
	assertSchemaOmitsProperties(t, doc, "RemoteCopyDetail", "raw_storage_key", "owner_id", "secret", "refresh_token", "secret_cipher")
}

func assertSchemaFields(t *testing.T, schemas map[string]Schema, name string, required, optional []string) {
	t.Helper()
	fields := schemaProperties(schemas[name])
	actual, _ := schemas[name]["required"].([]string)
	for _, field := range required {
		if fields[field] == nil || !slices.Contains(actual, field) {
			t.Errorf("%s missing required field %s", name, field)
		}
	}
	for _, field := range optional {
		if fields[field] == nil || slices.Contains(actual, field) {
			t.Errorf("%s must declare %s as optional", name, field)
		}
	}
}

func TestRemoteBulkReadContract(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	schemas := doc.Components.Schemas
	post := doc.Paths["/api/remote-connections/{id}/messages/bulk-read"]["post"]
	data := schemaAsMap(schemaProperties(schemas["EnvelopeRemoteBulkRead"])["data"])
	if post.Responses["200"].Content["application/json"].Schema["$ref"] != "#/components/schemas/EnvelopeRemoteBulkRead" || data["$ref"] != "#/components/schemas/RemoteBulkReadResult" {
		t.Fatal("bulk read response does not reference RemoteBulkReadResult")
	}
	assertSchemaFields(t, schemas, "RemoteBulkReadRequest", []string{"message_ids"}, nil)
	assertSchemaFields(t, schemas, "RemoteBulkReadResult", []string{"updated", "updated_ids", "failed_ids"}, nil)
	result := schemaProperties(schemas["RemoteBulkReadResult"])
	if updated := schemaAsMap(result["updated"]); updated["type"] != "integer" || updated["format"] != "int64" || updated["maximum"] != models.RemoteBulkMaxItems {
		t.Errorf("invalid updated count: %v", updated)
	}
	request := schemaProperties(schemas["RemoteBulkReadRequest"])
	for name, value := range map[string]any{"message_ids": request["message_ids"], "updated_ids": result["updated_ids"], "failed_ids": result["failed_ids"]} {
		ids := schemaAsMap(value)
		if ids["type"] != "array" || schemaAsMap(ids["items"])["type"] != "string" || ids["maxItems"] != models.RemoteBulkMaxItems || ids["nullable"] == true {
			t.Errorf("invalid %s: %v", name, ids)
		}
		if min, _ := ids["minItems"].(int); (name == "message_ids" && min != 1) || (name != "message_ids" && min != 0) {
			t.Errorf("invalid %s minItems: %v", name, min)
		}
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

func TestShareLinksListAndBulkDeleteContract(t *testing.T) {
	doc := OpenAPIDocument(Config{Version: "test"})
	schemas := doc.Components.Schemas

	listOp, ok := doc.Paths["/api/share-links"]["get"]
	if !ok {
		t.Fatal("missing GET /api/share-links")
	}
	for _, name := range []string{"page", "per_page", "q", "resource_type", "status"} {
		if !slices.ContainsFunc(listOp.Parameters, func(p OpenAPIParameter) bool {
			return p.Name == name && p.In == "query" && !p.Required
		}) {
			t.Errorf("GET /api/share-links missing optional query param %q", name)
		}
	}
	assertSchemaFields(t, schemas, "ShareLinkPage", []string{"items", "page", "per_page", "total", "total_pages", "summary"}, nil)
	assertSchemaFields(t, schemas, "ShareLinkSummary", []string{"total", "active", "inactive", "total_accesses", "key_set"}, nil)

	bulkOp, ok := doc.Paths["/api/share-links/bulk-delete"]["post"]
	if !ok {
		t.Fatal("missing POST /api/share-links/bulk-delete")
	}
	if bulkOp.OperationID != "bulkDeleteShareLinks" {
		t.Fatalf("bulk delete operationId = %q, want bulkDeleteShareLinks", bulkOp.OperationID)
	}
	if bulkOp.RequestBody == nil || bulkOp.RequestBody.Content["application/json"].Schema["$ref"] != "#/components/schemas/BulkDeleteShareLinksRequest" {
		t.Fatalf("unexpected bulk delete requestBody: %+v", bulkOp.RequestBody)
	}
	if bulkOp.Responses["200"].Content["application/json"].Schema["$ref"] != "#/components/schemas/EnvelopeBulkDeleteShareLinks" {
		t.Fatalf("unexpected bulk delete response: %+v", bulkOp.Responses["200"])
	}
	assertSchemaFields(t, schemas, "BulkDeleteShareLinksRequest", nil, []string{"ids", "inactive_only"})
	assertSchemaFields(t, schemas, "BulkDeleteShareLinksData", []string{"deleted"}, nil)
}

func TestInternalAdminOrdersAndQuotaAlertsContracts(t *testing.T) {
	doc := InternalContractDocument(Config{Version: "test"})
	schemas := doc.Components.Schemas

	// 校验管理订单内部契约查询参数与强类型分页/汇总结构。
	ordersOp, ok := doc.Paths["/api/admin/orders"]["get"]
	if !ok {
		t.Fatal("missing GET /api/admin/orders in internal contract")
	}
	if ordersOp.Responses["200"].Content["application/json"].Schema["$ref"] != "#/components/schemas/EnvelopeAdminOrderPage" {
		t.Fatalf("GET /api/admin/orders response = %+v, want EnvelopeAdminOrderPage", ordersOp.Responses["200"])
	}
	for _, name := range []string{"page", "per_page", "status", "kind", "provider", "q", "created_from", "created_before", "sort", "direction"} {
		if !slices.ContainsFunc(ordersOp.Parameters, func(p OpenAPIParameter) bool {
			return p.Name == name && p.In == "query" && !p.Required
		}) {
			t.Errorf("GET /api/admin/orders missing optional query param %q", name)
		}
	}
	assertSchemaFields(t, schemas, "AdminOrderPage", []string{"items", "page", "per_page", "total", "total_pages", "summary", "eligible_counts"}, nil)
	assertSchemaFields(t, schemas, "AdminOrderSummary", []string{"total", "manual_review", "paid", "pending", "expired", "cancelled"}, nil)
	assertSchemaFields(t, schemas, "AdminOrderEligibleCounts", []string{"manual_review"}, []string{"compensatable"})
	assertSchemaFields(t, schemas, "AdminOrderItem",
		[]string{"id", "order_no", "user_id", "user_email", "plan_id", "plan_name", "duration", "amount_cents", "status", "provider", "provider_trade_no", "paid_at", "expire_at", "created_at", "claim_note", "kind", "rejection_reason"},
		nil,
	)

	// 校验额度告警内部契约：严禁声明创建时间过滤参数，且分页与统计强类型完备。
	alertsOp, ok := doc.Paths["/api/admin/quota-alerts"]["get"]
	if !ok {
		t.Fatal("missing GET /api/admin/quota-alerts in internal contract")
	}
	if alertsOp.Responses["200"].Content["application/json"].Schema["$ref"] != "#/components/schemas/EnvelopeAdminQuotaAlertPage" {
		t.Fatalf("GET /api/admin/quota-alerts response = %+v, want EnvelopeAdminQuotaAlertPage", alertsOp.Responses["200"])
	}
	for _, name := range []string{"page", "per_page", "severity", "kind", "q", "sort", "direction"} {
		if !slices.ContainsFunc(alertsOp.Parameters, func(p OpenAPIParameter) bool {
			return p.Name == name && p.In == "query" && !p.Required
		}) {
			t.Errorf("GET /api/admin/quota-alerts missing optional query param %q", name)
		}
	}
	for _, forbidden := range []string{"created_from", "created_before"} {
		if slices.ContainsFunc(alertsOp.Parameters, func(p OpenAPIParameter) bool { return p.Name == forbidden }) {
			t.Errorf("GET /api/admin/quota-alerts must not declare time param %q", forbidden)
		}
	}
	assertSchemaFields(t, schemas, "AdminQuotaAlertPage", []string{"items", "page", "per_page", "total", "total_pages", "summary", "eligible_counts"}, nil)
	assertSchemaFields(t, schemas, "AdminQuotaAlertSummary", []string{"total", "critical", "warning", "user", "api_key"}, nil)
	assertSchemaFields(t, schemas, "AdminQuotaAlertItem",
		[]string{"kind", "id", "label", "enabled", "daily_limit", "used_today", "total_limit", "total_used", "severity", "reason"},
		[]string{"owner", "last_used_at"},
	)

	// 再次验证内部契约 JSON 不含禁止子串。
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "SSE") {
		t.Fatal("internal contract JSON must not contain SSE substring")
	}
}
