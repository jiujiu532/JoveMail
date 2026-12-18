package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotepool"

	"github.com/gin-gonic/gin"
)

// H5 换代隔离回归：号池连接换代（revoke/return → release → 重新 assign）后，
// 旧 assignment 的导入消息、live claim 不得泄漏给新 assignee，旧 assignee 失去访问。

func poolGenerationSeedMessage(t *testing.T, h *Handler, conn *models.RemoteConnection, assignment *models.RemotePoolAssignment, ownerID uint, id string) models.Message {
	t.Helper()
	msg := models.Message{
		ID: id, OwnerID: &ownerID, RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: &assignment.ID, AccessGeneration: assignment.Generation,
		Recipient: conn.Address, RecipientLocal: "pool", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "s@example.test", Subject: "gen-" + strconv.FormatUint(uint64(assignment.Generation), 10),
		ProviderMessageKey: "gmail:" + id,
		HeadersJSON:        `{"x-jovemail-received-at":["` + assignment.AssignedAt.UTC().Format(models.RemoteReceiptFormat) + `"]}`,
	}
	if err := h.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	return msg
}

func poolGenerationListMessages(t *testing.T, h *Handler, user *models.User, connectionID uint) []string {
	t.Helper()
	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(connectionID), 10)}}
	h.listRemoteMessages(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(envelope.Data))
	for _, item := range envelope.Data {
		ids = append(ids, item.ID)
	}
	return ids
}

func TestPoolGenerationRotationHidesPreviousMessages(t *testing.T) {
	handler, inventoryOwner, first := newRemoteHandlerTest(t)
	conn, gen1 := seedAssignedPoolConnection(t, handler, inventoryOwner, first, models.RemoteConnection{
		ProviderKind: "gmail_imap",
		Address:      "rotate@gmail.com",
		SecretCipher: "enc:pool-secret",
		SecretKind:   "app_password",
	}, 1)
	inventoryOwnerID := inventoryOwner.ID
	gen1Msg := poolGenerationSeedMessage(t, handler, &conn, &gen1, inventoryOwnerID, "gen1-msg")

	// 第一代 assignee 仍可见自己的消息。
	if ids := poolGenerationListMessages(t, handler, first, conn.ID); len(ids) != 1 || ids[0] != gen1Msg.ID {
		t.Fatalf("gen1 list=%v", ids)
	}

	pool := remotepool.NewService(handler.DB)
	if err := pool.Return(gen1.ID); err != nil {
		t.Fatal(err)
	}

	// Return 立刻收回库存；旧 assignee 失去访问，leftover 消息仍可转租。
	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, first)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.listRemoteMessages(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("returned assignee status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	var poolRow models.RemotePool
	if err := handler.DB.First(&poolRow, conn.PoolID).Error; err != nil {
		t.Fatal(err)
	}
	other := &models.User{Email: "second-rotate@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := handler.DB.Create(other).Error; err != nil {
		t.Fatal(err)
	}
	gen2, err := pool.Assign(poolRow.ID, conn.ID, other.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if gen2.Generation != 2 {
		t.Fatalf("gen2 generation=%d, want 2", gen2.Generation)
	}
	var reloaded models.RemoteConnection
	if err := handler.DB.First(&reloaded, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.AccessGeneration != 2 {
		t.Fatalf("connection access_generation=%d, want 2", reloaded.AccessGeneration)
	}

	// gen2 assignee 未导入任何消息 → 列表为空，看不到 gen1 的历史消息。
	if ids := poolGenerationListMessages(t, handler, other, conn.ID); len(ids) != 0 {
		t.Fatalf("gen2 list should be empty, got %v", ids)
	}
	context, recorder = remoteContext(http.MethodGet, "/?family=gmail", nil, other)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}, {Key: "message_id", Value: gen1Msg.ID}}
	handler.getRemoteMessage(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("gen2 read old message status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestPoolLiveClaimNewGenerationNotBlockedByOldClaim(t *testing.T) {
	handler, inventoryOwner, first := newRemoteHandlerTest(t)
	conn, gen1 := seedAssignedPoolConnection(t, handler, inventoryOwner, first, models.RemoteConnection{
		ProviderKind: "gmail_imap",
		Address:      "claims@gmail.com",
		SecretCipher: "enc:pool-secret",
		SecretKind:   "app_password",
	}, 1)
	now := time.Now()
	okClaim, err := handler.tryClaimRemoteLiveMail(conn.ID, first.ID, "pm-1", now, gen1.Generation)
	if err != nil || !okClaim {
		t.Fatalf("gen1 claim ok=%v err=%v", okClaim, err)
	}

	pool := remotepool.NewService(handler.DB)
	if err := pool.Return(gen1.ID); err != nil {
		t.Fatal(err)
	}
	var poolRow models.RemotePool
	if err := handler.DB.First(&poolRow, conn.PoolID).Error; err != nil {
		t.Fatal(err)
	}
	other := &models.User{Email: "second-claims@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := handler.DB.Create(other).Error; err != nil {
		t.Fatal(err)
	}
	gen2, err := pool.Assign(poolRow.ID, conn.ID, other.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if gen2.Generation != 2 {
		t.Fatalf("gen2 generation=%d, want 2", gen2.Generation)
	}

	okClaim, err = handler.tryClaimRemoteLiveMail(conn.ID, other.ID, "pm-1", now, gen2.Generation)
	if err != nil || !okClaim {
		t.Fatalf("gen2 claim blocked by old generation: ok=%v err=%v", okClaim, err)
	}
	var oldClaim models.RemoteLiveMailClaim
	if err := handler.DB.Where("remote_connection_id = ? AND provider_message_id = ? AND access_generation = ?", conn.ID, "pm-1", gen1.Generation).
		First(&oldClaim).Error; err != nil {
		t.Fatalf("gen1 claim missing: %v", err)
	}
	var newClaim models.RemoteLiveMailClaim
	if err := handler.DB.Where("remote_connection_id = ? AND provider_message_id = ? AND access_generation = ?", conn.ID, "pm-1", gen2.Generation).
		First(&newClaim).Error; err != nil {
		t.Fatalf("gen2 claim missing: %v", err)
	}
	if oldClaim.OwnerID != first.ID || newClaim.OwnerID != other.ID {
		t.Fatalf("claim owners old=%d new=%d", oldClaim.OwnerID, newClaim.OwnerID)
	}
}

func TestPoolRevokedAssigneeListEmpty(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	conn, gen1 := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "gmail_imap",
		Address:      "revoked@gmail.com",
		SecretCipher: "enc:pool-secret",
		SecretKind:   "app_password",
	}, 1)
	inventoryOwnerID := inventoryOwner.ID
	poolGenerationSeedMessage(t, handler, &conn, &gen1, inventoryOwnerID, "gen1-msg-revoke")

	pool := remotepool.NewService(handler.DB)
	if err := pool.Revoke(gen1.ID, "revoked-by-ops"); err != nil {
		t.Fatal(err)
	}
	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, assignee)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.listRemoteMessages(context)
	if recorder.Code != http.StatusNotFound || !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("revoked assignee status/body=%d %s", recorder.Code, recorder.Body.String())
	}
}

func TestPoolSameActorNewLeaseNeverInheritsMail(t *testing.T) {
	h, owner, user := newRemoteHandlerTest(t)
	conn, first := seedAssignedPoolConnection(t, h, owner, user, models.RemoteConnection{ProviderKind: "gmail_imap", Address: "rerent@example.test"}, 1)
	old := poolGenerationSeedMessage(t, h, &conn, &first, user.ID, "first")
	svc := remotepool.NewService(h.DB)
	if err := svc.Return(first.ID); err != nil {
		t.Fatal(err)
	}
	leases, err := svc.AssignManyFor(user.ID, models.RemoteFamilyGmail, 1, time.Hour)
	if err != nil || len(leases) != 1 || leases[0].RemoteConnectionID != conn.ID || leases[0].ID == first.ID || leases[0].Generation == first.Generation {
		t.Fatalf("same-address reallocation failed: %v", err)
	}
	second := leases[0]
	gap := poolGenerationSeedMessage(t, h, &conn, &second, user.ID, "gap")
	before := second.AssignedAt.Add(-time.Nanosecond).UTC().Format(models.RemoteReceiptFormat)
	if err := h.DB.Model(&gap).Update("headers_json", `{"x-jovemail-received-at":["`+before+`"]}`).Error; err != nil {
		t.Fatal(err)
	}
	current := poolGenerationSeedMessage(t, h, &conn, &second, user.ID, "second")
	if ids := poolGenerationListMessages(t, h, user, conn.ID); len(ids) != 1 || ids[0] != current.ID {
		t.Fatalf("new lease list=%v", ids)
	}
	for _, read := range []func(*gin.Context){h.getRemoteMessage, h.getRemoteMailMessage} {
		for _, id := range []string{old.ID, gap.ID} {
			ctx, w := remoteContext(http.MethodGet, "/?family=gmail", nil, user)
			ctx.Params = gin.Params{{Key: "id", Value: strconv.Itoa(int(conn.ID))}, {Key: "message_id", Value: id}}
			read(ctx)
			if w.Code != http.StatusNotFound {
				t.Fatalf("read %s after reallocation: status=%d", id, w.Code)
			}
		}
	}
	var remaining int64
	if err := h.DB.Model(&models.Message{}).Where("remote_connection_id = ?", conn.ID).Count(&remaining).Error; err != nil || remaining != 3 {
		t.Fatalf("retained=%d err=%v", remaining, err)
	}
}
