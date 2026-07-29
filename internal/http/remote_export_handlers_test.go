package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/secret"
)

func TestRemoteExportVerifyAndSelected(t *testing.T) {
	handler, user, other := newRemoteHandlerTest(t)
	password := "export-pass-123"
	hash, err := auth.HashSecret(password)
	if err != nil {
		t.Fatal(err)
	}
	user.PasswordHash = hash
	if err := handler.DB.Model(user).Update("password_hash", hash).Error; err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("test-export-key-32bytes-minimum!!")
	if err != nil {
		t.Fatal(err)
	}
	handler.Secrets = cipher
	handler.ExportTokens = auth.NewExportTokenStore()

	oauthCipher, err := cipher.Seal("refresh-token-plain")
	if err != nil {
		t.Fatal(err)
	}
	appCipher, err := cipher.Seal("app-password-plain")
	if err != nil {
		t.Fatal(err)
	}
	oauth := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "User@Outlook.com",
		Status: "ready", SecretKind: "oauth_refresh", SecretCipher: oauthCipher, ClientID: "client-abc",
	}
	appPass := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "g@gmail.com",
		Status: "ready", SecretKind: "app_password", SecretCipher: appCipher,
	}
	theirs := models.RemoteConnection{
		OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "other@gmail.com",
		Status: "ready", SecretKind: "app_password", SecretCipher: appCipher,
	}
	if err := handler.DB.Create(&oauth).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&appPass).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&theirs).Error; err != nil {
		t.Fatal(err)
	}

	// Unauthenticated verify.
	ctx, rec := remoteContext(http.MethodPost, "/", []byte(`{"login_password":"x"}`), nil)
	handler.verifyRemoteExportPassword(ctx)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon verify status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Wrong password → need_verify.
	ctx, rec = remoteContext(http.MethodPost, "/", []byte(`{"login_password":"wrong"}`), user)
	handler.verifyRemoteExportPassword(ctx)
	if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), "need_verify") {
		t.Fatalf("wrong password status/body=%d %s", rec.Code, rec.Body.String())
	}

	// Good verify.
	ctx, rec = remoteContext(http.MethodPost, "/", []byte(`{"login_password":"`+password+`"}`), user)
	handler.verifyRemoteExportPassword(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("verify status=%d body=%s", rec.Code, rec.Body.String())
	}
	var verifyEnv struct {
		Data struct {
			VerifyToken string `json:"verify_token"`
			ExpiresIn   int    `json:"expires_in"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &verifyEnv); err != nil {
		t.Fatal(err)
	}
	if verifyEnv.Data.VerifyToken == "" || verifyEnv.Data.ExpiresIn != 300 {
		t.Fatalf("verify payload=%+v", verifyEnv.Data)
	}
	token := verifyEnv.Data.VerifyToken

	// Missing family.
	body := []byte(fmt.Sprintf(`{"ids":[%d],"verify_token":%q}`, oauth.ID, token))
	ctx, rec = remoteContext(http.MethodPost, "/", body, user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "family") {
		t.Fatalf("missing family status/body=%d %s", rec.Code, rec.Body.String())
	}

	// Missing verify token.
	ctx, rec = remoteContext(http.MethodPost, "/?family=outlook", []byte(fmt.Sprintf(`{"ids":[%d]}`, oauth.ID)), user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), "need_verify") {
		t.Fatalf("missing token status/body=%d %s", rec.Code, rec.Body.String())
	}

	// Empty ids.
	ctx, rec = remoteContext(http.MethodPost, "/?family=outlook", []byte(fmt.Sprintf(`{"ids":[],"verify_token":%q}`, token)), user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty ids status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Successful Outlook export decrypts refresh, password segment empty.
	ctx, rec = remoteContext(http.MethodPost, "/?family=outlook", []byte(fmt.Sprintf(
		`{"ids":[%d,%d],"verify_token":%q}`, oauth.ID, theirs.ID, token,
	)), user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("export status=%d body=%s", rec.Code, rec.Body.String())
	}
	ct := rec.Header().Get("Content-Type")
	if !strings.Contains(ct, "text/plain") {
		t.Fatalf("content-type=%q", ct)
	}
	if !strings.Contains(rec.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("disposition=%q", rec.Header().Get("Content-Disposition"))
	}
	text := rec.Body.String()
	wantLine := "user@outlook.com----" + "----" + "client-abc" + "----" + "refresh-token-plain"
	if strings.TrimSpace(text) != wantLine {
		t.Fatalf("body=%q want=%q", text, wantLine)
	}
	if strings.Contains(text, "v1:") || strings.Contains(text, "enc:") {
		t.Fatalf("exported cipher text: %s", text)
	}
	// Cross-owner gmail row must not appear even if id was requested under outlook family.
	if strings.Contains(text, "other@gmail.com") {
		t.Fatalf("leaked other owner: %s", text)
	}

	// Token is one-time.
	ctx, rec = remoteContext(http.MethodPost, "/?family=outlook", []byte(fmt.Sprintf(
		`{"ids":[%d],"verify_token":%q}`, oauth.ID, token,
	)), user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("reuse token status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Gmail app_password line: password filled, refresh empty.
	ctx, rec = remoteContext(http.MethodPost, "/", []byte(`{"login_password":"`+password+`"}`), user)
	handler.verifyRemoteExportPassword(ctx)
	_ = json.Unmarshal(rec.Body.Bytes(), &verifyEnv)
	token = verifyEnv.Data.VerifyToken
	ctx, rec = remoteContext(http.MethodPost, "/?family=gmail", []byte(fmt.Sprintf(
		`{"ids":[%d,%d],"verify_token":%q}`, appPass.ID, theirs.ID, token,
	)), user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("gmail export status=%d body=%s", rec.Code, rec.Body.String())
	}
	gmailLine := strings.TrimSpace(rec.Body.String())
	if gmailLine != "g@gmail.com----app-password-plain--------" {
		t.Fatalf("gmail line=%q", gmailLine)
	}

	// List still redacted.
	ctx, rec = remoteContext(http.MethodGet, "/?family=outlook", nil, user)
	handler.listRemoteConnections(ctx)
	listBody := rec.Body.String()
	if strings.Contains(listBody, "refresh-token-plain") || strings.Contains(listBody, "app-password-plain") || strings.Contains(listBody, "secret_cipher") {
		t.Fatalf("list leaked secrets: %s", listBody)
	}

	// Audit has count only, no secrets.
	var logs []models.AuditLog
	if err := handler.DB.Where("action = ?", "remote.export").Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	if len(logs) == 0 {
		t.Fatal("expected remote.export audit rows")
	}
	for _, log := range logs {
		if strings.Contains(log.Metadata, "refresh-token") || strings.Contains(log.Metadata, "app-password") || strings.Contains(log.Metadata, "verify_token") {
			t.Fatalf("audit leaked secret material: %+v", log)
		}
		if !strings.Contains(log.Metadata, "count=") {
			t.Fatalf("audit metadata missing count: %+v", log)
		}
	}
}

func TestRemoteExportRejectsOverLimitAndNoLogin(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	handler.ExportTokens = auth.NewExportTokenStore()
	password := "p"
	hash, err := auth.HashSecret(password)
	if err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Model(user).Update("password_hash", hash).Error; err != nil {
		t.Fatal(err)
	}
	user.PasswordHash = hash

	ids := make([]string, models.RemoteBulkMaxItems+1)
	for i := range ids {
		ids[i] = fmt.Sprintf("%d", i+1)
	}
	token, _, err := handler.ExportTokens.Issue(user.ID, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(fmt.Sprintf(`{"ids":[%s],"verify_token":%q}`, strings.Join(ids, ","), token))
	ctx, rec := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("over limit status=%d body=%s", rec.Code, rec.Body.String())
	}

	ctx, rec = remoteContext(http.MethodPost, "/?family=gmail", body, nil)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon export status=%d", rec.Code)
	}
}

func TestFormatRemoteCredentialExportLine(t *testing.T) {
	oauth := models.RemoteConnection{Address: "A@B.com", SecretKind: "oauth_refresh", ClientID: "cid"}
	if got := formatRemoteCredentialExportLine(oauth, "rt"); got != "a@b.com----"+"----cid----rt" {
		t.Fatalf("oauth=%q", got)
	}
	app := models.RemoteConnection{Address: "x@y.com", SecretKind: "imap_password"}
	if got := formatRemoteCredentialExportLine(app, "pw"); got != "x@y.com----pw--------" {
		t.Fatalf("imap=%q", got)
	}
	unknown := models.RemoteConnection{Address: "z@z.com", SecretKind: "other", ClientID: "c"}
	if got := formatRemoteCredentialExportLine(unknown, "secret"); got != "z@z.com--------c----" {
		t.Fatalf("unknown=%q", got)
	}
}

func TestRemoteExportDoesNotConsumeTokenWhenNoRows(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	handler.ExportTokens = auth.NewExportTokenStore()
	token, _, err := handler.ExportTokens.Issue(user.ID, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	// 不存在的 id：无可导出集合，不应消耗 token。
	body := []byte(fmt.Sprintf(`{"ids":[999999],"verify_token":%q}`, token))
	ctx, rec := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "no exportable") {
		t.Fatalf("empty export status/body=%d %s", rec.Code, rec.Body.String())
	}
	// 同 token 在补齐可导出连接后应仍可用。
	appCipher := "enc:app-password-plain"
	appPass := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "g@gmail.com",
		Status: "ready", SecretKind: "app_password", SecretCipher: appCipher,
	}
	if err := handler.DB.Create(&appPass).Error; err != nil {
		t.Fatal(err)
	}
	body = []byte(fmt.Sprintf(`{"ids":[%d],"verify_token":%q}`, appPass.ID, token))
	ctx, rec = remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("retry export after empty should succeed status=%d body=%s", rec.Code, rec.Body.String())
	}
	// 成功后 token 一次性耗尽。
	ctx, rec = remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.exportSelectedRemoteConnections(ctx)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("token should be consumed after success status=%d", rec.Code)
	}
}

