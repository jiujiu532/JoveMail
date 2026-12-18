package httpapi

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
)

// TestRemoteConnectionShareEndToEnd 验证远程连接分享全链路：
// 1) 未解锁元数据绝不泄露邮箱地址或连接详情；
// 2) 错误 key 返回 401，正确 key 解锁并读取该连接的邮件列表与详情；
// 3) 用户与管理员分享列表均返回 remote_connection 摘要且绝不泄露凭据/密文。
func TestRemoteConnectionShareEndToEnd(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "remote-share-owner@example.test")
	adminHash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{
		Email:        "remote-share-admin@example.test",
		PasswordHash: adminHash,
		Role:         models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminShares},
		Enabled:       true,
		EmailVerified: true,
		DailyLimit:    1000,
		TotalLimit:    10000,
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}

	conn := models.RemoteConnection{
		OwnerID:        owner.ID,
		ProviderKind:   "microsoft_graph",
		Address:        "secret-shared-box@outlook.com",
		DisplayName:    "VIP Shared Outlook",
		Status:         "active",
		SecretKind:     "oauth_refresh",
		SecretCipher:   "enc:refresh-super-secret",
		ProxyURLCipher: "enc:http://u:p@proxy.internal:8080",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	otherConn := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "gmail_imap",
		Address:      "other-box@gmail.com",
		DisplayName:  "Other Box",
		Status:       "active",
		SecretKind:   "app_password",
		SecretCipher: "enc:other-secret",
	}
	if err := db.Create(&otherConn).Error; err != nil {
		t.Fatal(err)
	}

	ownerID := owner.ID
	msg := models.Message{
		ID:                 "remote-share-msg-1",
		OwnerID:            &ownerID,
		RemoteConnectionID: &conn.ID,
		Recipient:          conn.Address,
		RecipientLocal:     "secret-shared-box",
		RecipientDomain:    "outlook.com",
		RootDomain:         "outlook.com",
		FromAddress:        "noreply@service.test",
		FromName:           "Service",
		Subject:            "Your code is 654321",
		TextContent:        "Verification code: 654321",
		HTMLContent:        `<p>Code <b>654321</b></p><script>alert(1)</script>`,
		ExpiresAt:          time.Now().Add(24 * time.Hour),
	}
	otherMsg := models.Message{
		ID:                 "remote-share-msg-other",
		OwnerID:            &ownerID,
		RemoteConnectionID: &otherConn.ID,
		Recipient:          otherConn.Address,
		RecipientLocal:     "other-box",
		RecipientDomain:    "gmail.com",
		RootDomain:         "gmail.com",
		FromAddress:        "noreply@other.test",
		Subject:            "Other message",
		TextContent:        "Should not be visible",
		ExpiresAt:          time.Now().Add(24 * time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&otherMsg).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.MessageAttachment{
		ID:          "00000000-0000-0000-0000-000000000777",
		MessageID:   msg.ID,
		Sequence:    1,
		Filename:    "receipt.pdf",
		StorageKey:  "remote/receipt.pdf",
		ContentType: "application/pdf",
		SizeBytes:   128,
		SHA256:      strings.Repeat("b", 64),
	}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	ownerLogin := loginShareTestUser(t, router, owner.Email)
	adminLogin := loginShareTestUser(t, router, admin.Email)

	// 1) 创建远程连接分享链接
	createRes := perform(router, http.MethodPost, "/api/share-links", map[string]any{
		"resource_type":        models.ShareResourceTypeRemoteConnection,
		"remote_connection_id": conn.ID,
	}, cookieHeaders(ownerLogin.Result().Cookies()))
	if createRes.Code != http.StatusCreated {
		t.Fatalf("create remote share = %d: %s", createRes.Code, createRes.Body.String())
	}
	assertNoSecretLeak(t, createRes.Body.String())

	created := decodeShareEnvelope[shareLinkResponseDTO](t, createRes.Body.Bytes()).Data
	if created.ResourceType != models.ShareResourceTypeRemoteConnection {
		t.Fatalf("resource_type = %q", created.ResourceType)
	}
	if created.RemoteConnectionID == nil || *created.RemoteConnectionID != conn.ID {
		t.Fatalf("remote_connection_id = %v, want %d", created.RemoteConnectionID, conn.ID)
	}
	if created.RemoteConnection == nil || created.RemoteConnection.Address != conn.Address || created.RemoteConnection.ProviderKind != conn.ProviderKind {
		t.Fatalf("unexpected remote_connection summary: %+v", created.RemoteConnection)
	}
	if created.Token == "" || created.AccessKey == "" {
		t.Fatalf("missing one-time token/key: %+v", created)
	}

	// 2) 未解锁时 GET /api/shared/:token 绝不能泄露邮箱地址或连接元数据
	lockedRes := perform(router, http.MethodGet, "/api/shared/"+created.Token, nil, nil)
	if lockedRes.Code != http.StatusOK {
		t.Fatalf("locked metadata = %d: %s", lockedRes.Code, lockedRes.Body.String())
	}
	lockedBody := lockedRes.Body.String()
	assertNoSecretLeak(t, lockedBody)
	for _, forbidden := range []string{conn.Address, conn.DisplayName, conn.ProviderKind, `"connection"`} {
		if strings.Contains(lockedBody, forbidden) {
			t.Fatalf("locked remote share leaked %q: %s", forbidden, lockedBody)
		}
	}
	var lockedEnv struct {
		Data struct {
			ResourceType string `json:"resource_type"`
			Locked       bool   `json:"locked"`
			KeyRequired  bool   `json:"key_required"`
		} `json:"data"`
	}
	if err := json.Unmarshal(lockedRes.Body.Bytes(), &lockedEnv); err != nil {
		t.Fatal(err)
	}
	if lockedEnv.Data.ResourceType != models.ShareResourceTypeRemoteConnection || !lockedEnv.Data.Locked || !lockedEnv.Data.KeyRequired {
		t.Fatalf("unexpected locked payload: %+v", lockedEnv.Data)
	}

	// 3) 错误 key 返回 401 且不泄露地址
	wrongKeyRes := perform(router, http.MethodGet, "/api/shared/"+created.Token+"?key=wrong-key", nil, nil)
	if wrongKeyRes.Code != http.StatusUnauthorized {
		t.Fatalf("wrong key metadata = %d: %s", wrongKeyRes.Code, wrongKeyRes.Body.String())
	}
	if strings.Contains(wrongKeyRes.Body.String(), conn.Address) {
		t.Fatalf("wrong key response leaked address: %s", wrongKeyRes.Body.String())
	}

	// 4) 正确 key 解锁 GET /api/shared/:token?key=...
	unlockedRes := perform(router, http.MethodGet, "/api/shared/"+created.Token+"?key="+url.QueryEscape(created.AccessKey), nil, nil)
	if unlockedRes.Code != http.StatusOK {
		t.Fatalf("unlocked metadata = %d: %s", unlockedRes.Code, unlockedRes.Body.String())
	}
	assertNoSecretLeak(t, unlockedRes.Body.String())
	var unlockedEnv struct {
		Data struct {
			ResourceType string `json:"resource_type"`
			Locked       bool   `json:"locked"`
			Connection   struct {
				ID           uint   `json:"id"`
				Address      string `json:"address"`
				ProviderKind string `json:"provider_kind"`
				DisplayName  string `json:"display_name"`
				MessageCount int64  `json:"message_count"`
			} `json:"connection"`
		} `json:"data"`
	}
	if err := json.Unmarshal(unlockedRes.Body.Bytes(), &unlockedEnv); err != nil {
		t.Fatal(err)
	}
	if unlockedEnv.Data.Locked || unlockedEnv.Data.Connection.Address != conn.Address || unlockedEnv.Data.Connection.MessageCount != 1 {
		t.Fatalf("unexpected unlocked payload: %+v", unlockedEnv.Data)
	}

	// 5) 未带 key 访问 /messages 返回 401 且不泄露地址
	noKeyMsgs := perform(router, http.MethodGet, "/api/shared/"+created.Token+"/messages", nil, nil)
	if noKeyMsgs.Code != http.StatusUnauthorized {
		t.Fatalf("no key messages = %d: %s", noKeyMsgs.Code, noKeyMsgs.Body.String())
	}
	if strings.Contains(noKeyMsgs.Body.String(), conn.Address) {
		t.Fatalf("no key messages leaked address: %s", noKeyMsgs.Body.String())
	}

	// 6) 带正确 key 分页读取 /messages 并读取单封详情（含消毒与附件），隔离其它连接邮件
	msgsRes := perform(router, http.MethodGet, "/api/shared/"+created.Token+"/messages?page=1&per_page=10&key="+url.QueryEscape(created.AccessKey), nil, nil)
	if msgsRes.Code != http.StatusOK {
		t.Fatalf("shared remote messages = %d: %s", msgsRes.Code, msgsRes.Body.String())
	}
	assertNoSecretLeak(t, msgsRes.Body.String())
	msgsPage := decodeShareEnvelope[paginatedResponse[messageSummary]](t, msgsRes.Body.Bytes()).Data
	if msgsPage.Total != 1 || len(msgsPage.Items) != 1 || msgsPage.Items[0].ID != msg.ID {
		t.Fatalf("unexpected shared remote messages page: %+v", msgsPage)
	}
	if msgsPage.Items[0].AttachmentCount != 1 {
		t.Fatalf("expected attachment_count=1, got %d", msgsPage.Items[0].AttachmentCount)
	}

	detailRes := perform(router, http.MethodGet, "/api/shared/"+created.Token+"/messages/"+msg.ID+"?key="+url.QueryEscape(created.AccessKey), nil, nil)
	if detailRes.Code != http.StatusOK {
		t.Fatalf("shared remote message detail = %d: %s", detailRes.Code, detailRes.Body.String())
	}
	detailBody := detailRes.Body.String()
	assertNoSecretLeak(t, detailBody)
	if strings.Contains(strings.ToLower(detailBody), "<script") {
		t.Fatalf("shared remote message detail did not sanitize script tag: %s", detailBody)
	}
	if !strings.Contains(detailBody, "receipt.pdf") {
		t.Fatalf("shared remote message detail missing attachment metadata: %s", detailBody)
	}

	if strings.Contains(detailBody, `"download_url"`) || strings.Contains(detailBody, `"downloadable":true`) {
		t.Error("public remote share advertised an authenticated download")
	}

	otherDetailRes := perform(router, http.MethodGet, "/api/shared/"+created.Token+"/messages/"+otherMsg.ID+"?key="+url.QueryEscape(created.AccessKey), nil, nil)
	if otherDetailRes.Code != http.StatusNotFound {
		t.Fatalf("other connection message should be 404, got %d: %s", otherDetailRes.Code, otherDetailRes.Body.String())
	}

	// 7) 用户分享列表返回 remote_connection 摘要且不泄露密文
	userListRes := perform(router, http.MethodGet, "/api/share-links?page=1&per_page=10", nil, cookieHeaders(ownerLogin.Result().Cookies()))
	if userListRes.Code != http.StatusOK {
		t.Fatalf("list share links = %d: %s", userListRes.Code, userListRes.Body.String())
	}
	assertNoSecretLeak(t, userListRes.Body.String())
	userList := decodeShareEnvelope[paginatedResponse[shareLinkResponseDTO]](t, userListRes.Body.Bytes()).Data
	if len(userList.Items) != 1 || userList.Items[0].RemoteConnection == nil || userList.Items[0].RemoteConnection.Address != conn.Address || userList.Items[0].RemoteConnection.ProviderKind != conn.ProviderKind {
		t.Fatalf("user list missing remote_connection summary: %+v", userList.Items)
	}

	// 8) 管理员分享列表与按远程地址搜索均返回 remote_connection 摘要且不泄露密文
	adminListRes := perform(router, http.MethodGet, "/api/admin/share-links?page=1&per_page=10&q="+url.QueryEscape("secret-shared-box"), nil, cookieHeaders(adminLogin.Result().Cookies()))
	if adminListRes.Code != http.StatusOK {
		t.Fatalf("admin list share links = %d: %s", adminListRes.Code, adminListRes.Body.String())
	}
	assertNoSecretLeak(t, adminListRes.Body.String())
	adminList := decodeShareEnvelope[paginatedResponse[adminShareLinkResponseDTO]](t, adminListRes.Body.Bytes()).Data
	if len(adminList.Items) != 1 || adminList.Items[0].RemoteConnectionID == nil || *adminList.Items[0].RemoteConnectionID != conn.ID {
		t.Fatalf("admin list missing remote_connection_id: %+v", adminList.Items)
	}
	if adminList.Items[0].RemoteConnection == nil || adminList.Items[0].RemoteConnection.Address != conn.Address || adminList.Items[0].RemoteConnection.DisplayName != conn.DisplayName {
		t.Fatalf("admin list missing remote_connection summary: %+v", adminList.Items)
	}

	// 切换为库存后，旧分享即使携带正确的访问码也不能再读取任何信息。
	if err := db.Model(&conn).Update("access_mode", models.RemoteAccessModePool).Error; err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"", "/messages", "/messages/" + msg.ID} {
		res := perform(router, http.MethodGet, "/api/shared/"+created.Token+path+"?key="+url.QueryEscape(created.AccessKey), nil, nil)
		if res.Code != http.StatusNotFound || strings.Contains(res.Body.String(), conn.Address) {
			t.Errorf("old share path=%q status=%d", path, res.Code)
		}
	}
}
