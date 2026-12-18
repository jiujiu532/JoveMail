package remotesync

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotepool"

	"gorm.io/gorm"
)

func leaseFixture(t *testing.T) (*Runner, models.RemoteConnection, models.RemotePoolAssignment) {
	t.Helper()
	r, conn := graphFixture(t, func(*http.Request) (*http.Response, error) { t.Fatal("unexpected provider request"); return nil, nil })
	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: t.Name(), Enabled: true}
	if err := r.DB.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn.AccessMode = models.RemoteAccessModePool
	conn.PoolID = &pool.ID
	conn.InventoryStatus = models.RemotePoolInventoryAssigned
	conn.AccessGeneration = 2
	if err := r.DB.Save(&conn).Error; err != nil {
		t.Fatal(err)
	}
	start := time.Now().Add(-time.Hour).Truncate(time.Second)
	end := start.Add(2 * time.Hour)
	a := models.RemotePoolAssignment{PoolID: pool.ID, RemoteConnectionID: conn.ID, UserID: 72, Generation: 2, AssignedAt: start, ExpiresAt: &end, Status: models.RemoteAssignmentStatusActive}
	if err := r.DB.Create(&a).Error; err != nil {
		t.Fatal(err)
	}
	return r, conn, a
}

func TestOperatorDeleteDoesNotTouchSelfBound(t *testing.T) {
	r, c := graphFixture(t, func(*http.Request) (*http.Response, error) {
		t.Fatal("unexpected provider request")
		return nil, nil
	})
	called := false
	r.GraphDeleteFunc = func(context.Context, string, string) error {
		called = true
		return nil
	}
	if err := r.DeleteProviderMessageAsOperator(t.Context(), c.ID, "item"); !errors.Is(err, gorm.ErrRecordNotFound) || called {
		t.Fatalf("operator reached self-bound connection: provider_called=%v", called)
	}
}

func TestLeaseLiveReadFailureBeforeReturn(t *testing.T) {
	for _, invalidPage := range []bool{false, true} {
		t.Run(map[bool]string{true: "invalid page", false: "provider failure"}[invalidPage], func(t *testing.T) {
			r, c, a := leaseFixture(t)
			called := false
			r.LiveListFunc = func(context.Context, *models.RemoteConnection, LiveQuery) ([]LiveMessage, error) {
				called = true
				return nil, context.DeadlineExceeded
			}
			query := LiveQuery{}
			wantErr := context.DeadlineExceeded
			wantState := models.RemotePoolInventoryQuarantine
			if invalidPage {
				query.Skip = -1
				wantErr = ErrLivePageLimit
				wantState = models.RemotePoolInventoryAvailable
			}
			if _, err := r.ListLiveMessages(t.Context(), c.ID, a.UserID, query); !errors.Is(err, wantErr) || called == invalidPage {
				t.Fatalf("live list: called=%v err=%v", called, err)
			}
			if err := remotepool.NewService(r.DB).Return(a.ID); err != nil {
				t.Fatal(err)
			}
			if err := r.DB.First(&c, c.ID).Error; err != nil || c.InventoryStatus != wantState {
				t.Fatalf("state=%s want=%s err=%v", c.InventoryStatus, wantState, err)
			}
		})
	}
}

func TestLeaseExpiredBeforeCleanup(t *testing.T) {
	r, c, a := leaseFixture(t)
	if err := r.DB.AutoMigrate(&models.RemoteAlias{}); err != nil {
		t.Fatal(err)
	}
	access, err := models.AccessContextForConnection(r.DB, a.UserID, &c)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.DB.Model(&a).Update("expires_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := models.LookupAccessibleRemoteConnection(r.DB, a.UserID, c.ID, models.RemoteFamilyOutlook); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Error("expired connection lookup succeeded")
	}
	if _, _, err := models.ResolveAccessibleRemoteConnectionDetailed(r.DB, a.UserID, c.Address); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Error("expired address resolved")
	}
	var count int64
	if err := models.ScopeAllAccessibleRemoteConnections(r.DB, a.UserID).Count(&count).Error; err != nil || count != 0 {
		t.Errorf("expired list count=%d err=%v", count, err)
	}
	calls := 0
	r.LiveListFunc = func(context.Context, *models.RemoteConnection, LiveQuery) ([]LiveMessage, error) {
		calls++
		return nil, nil
	}
	if _, err := r.ListLiveMessages(t.Context(), c.ID, a.UserID, LiveQuery{}); err == nil || calls > 0 {
		t.Error("expired lease reached provider")
	}
	if access.Generation != a.Generation {
		t.Fatal("invalid fixture")
	}
}

func TestLeaseGraphSyncOnlyTrustedReceipts(t *testing.T) {
	r, c, a := leaseFixture(t)
	at := a.AssignedAt
	r.GraphListFunc = func(context.Context, string, int) ([]graphMessage, error) {
		return []graphMessage{
			{ID: "previous", ReceivedDateTime: at.Add(-2 * time.Hour).Format(time.RFC3339)},
			{ID: "gap", ReceivedDateTime: at.Add(-time.Second).Format(time.RFC3339)},
			{ID: "missing"}, {ID: "broken", ReceivedDateTime: "not-a-date"},
			{ID: "boundary", ReceivedDateTime: at.Format(time.RFC3339)},
			{ID: "current", ReceivedDateTime: at.Add(time.Minute).Format(time.RFC3339)},
			{ID: "end", ReceivedDateTime: a.ExpiresAt.Format(time.RFC3339)},
		}, nil
	}
	res, err := r.SyncConnection(t.Context(), c.ID, a.UserID)
	if err != nil || res.Imported != 2 {
		t.Fatalf("imported=%d want 2 err=%v", res.Imported, err)
	}
	access, err := models.AccessContextForConnection(r.DB, a.UserID, &c)
	if err != nil {
		t.Fatal(err)
	}
	var rows []models.Message
	if err := models.ScopeAccessibleRemoteMessages(r.DB, access).Order("provider_message_key").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || !strings.HasSuffix(rows[0].ProviderMessageKey, ":boundary") || !strings.HasSuffix(rows[1].ProviderMessageKey, ":current") {
		t.Fatal("incorrect message identities")
	}
	for _, m := range rows {
		if !access.MessageVisible(m) {
			t.Fatal("valid receipt denied")
		}
	}
}

func TestLeaseHandoverDuringSync(t *testing.T) {
	r, c, a := leaseFixture(t)
	svc := remotepool.NewService(r.DB)
	r.GraphListFunc = func(context.Context, string, int) ([]graphMessage, error) {
		if err := svc.Return(a.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.AssignMany(a.UserID, models.RemoteFamilyOutlook, 1, a.ExpiresAt); !errors.Is(err, remotepool.ErrInsufficientInventory) {
			t.Errorf("inventory sold during handover, err=%v", err)
		}
		return []graphMessage{{ID: "late", ReceivedDateTime: a.AssignedAt.Format(time.RFC3339)}}, nil
	}
	if _, err := r.SyncConnection(t.Context(), c.ID, a.UserID); err == nil {
		t.Error("old sync reported success")
	}
	var count int64
	if err := r.DB.Model(&models.Message{}).Count(&count).Error; err != nil || count != 0 {
		t.Errorf("late sync inserted %d rows err=%v", count, err)
	}
	rows, err := svc.AssignMany(a.UserID, models.RemoteFamilyOutlook, 1, a.ExpiresAt)
	if err != nil || len(rows) != 1 || rows[0].Generation != 3 || rows[0].RemoteConnectionID != c.ID || rows[0].ID == a.ID {
		t.Fatalf("same-user reallocation after handover failed: %v", err)
	}
}

func TestLeaseDirectGraphDownloadsVerifyMessage(t *testing.T) {
	for _, tc := range []string{"old", "missing", "end", "wrong-id", "eligible"} {
		t.Run(tc, func(t *testing.T) {
			r, c, a := leaseFixture(t)
			metadata, downloads := 0, 0
			r.Graph.HTTPClient.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if strings.HasSuffix(req.URL.Path, "/messages/item") {
					metadata++
					m := graphMessage{ID: "item", ReceivedDateTime: a.AssignedAt.Format(time.RFC3339)}
					switch tc {
					case "old":
						m.ReceivedDateTime = a.AssignedAt.Add(-time.Second).Format(time.RFC3339)
					case "missing":
						m.ReceivedDateTime = ""
					case "end":
						m.ReceivedDateTime = a.ExpiresAt.Format(time.RFC3339)
					case "wrong-id":
						m.ID = "other"
					}
					return graphReply(200, m)
				}
				downloads++
				return graphReply(200, map[string]any{"value": []GraphAttachment{{ID: strconv.Itoa(downloads)}}})
			})
			_, errList := r.ListLiveAttachments(t.Context(), c.ID, a.UserID, "item")
			_, _, _, errAttachment := r.DownloadLiveAttachment(t.Context(), c.ID, a.UserID, "item", "file")
			_, errMIME := r.DownloadLiveMIME(t.Context(), c.ID, a.UserID, "item")
			for _, err := range []error{errList, errAttachment, errMIME} {
				if (err == nil) != (tc == "eligible") {
					t.Errorf("incorrect visibility, err=%v", err)
				}
			}
			if metadata != 3 || (tc != "eligible" && downloads != 0) || (tc == "eligible" && downloads != 3) {
				t.Fatalf("metadata=%d downloads=%d", metadata, downloads)
			}
		})
	}
}

func TestLeaseRecoveryRejectsLateMailStatusAndRotation(t *testing.T) {
	r, c, a := leaseFixture(t)
	// 模拟上次进程中断时留下的占用。恢复同一份租约后又开始新读取。
	const revision = "334c2d75-b6ac-464d-bfa2-995218e93345"
	if err := r.DB.Model(&c).Updates(map[string]any{"cursor": "pool-read:" + revision, "inventory_status": models.RemotePoolInventoryReading}).Error; err != nil {
		t.Fatal(err)
	}
	stale, err := models.LookupAccessibleRemoteConnection(r.DB, a.UserID, c.ID, models.RemoteFamilyOutlook)
	if err != nil {
		t.Fatal(err)
	}
	if err := remotepool.NewService(r.DB).RecoverInterruptedRead(c.ID, a.Generation, revision); err != nil {
		t.Fatal(err)
	}
	current, err := models.LookupAccessibleRemoteConnection(r.DB, a.UserID, c.ID, models.RemoteFamilyOutlook)
	if err != nil {
		t.Fatal(err)
	}
	if err := remotepool.BeginRead(r.DB, current); err != nil {
		t.Fatal(err)
	}
	if n, _, err := r.importGraphMessage(t.Context(), stale, graphMessage{ID: "late", ReceivedDateTime: a.AssignedAt.Format(time.RFC3339Nano)}, remoteImportMode{}); !errors.Is(err, gorm.ErrRecordNotFound) || n != 0 {
		t.Fatalf("stale import count=%d", n)
	}
	if err := r.mark(t.Context(), stale.Connection, "degraded", "closed"); err != nil {
		t.Fatal(err)
	}
	if err := r.persistRotatedRefreshToken(t.Context(), stale.Connection, t.Name()+"-next"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatal("stale rotation accepted")
	}
	if err := remotepool.FinishRead(r.DB, stale, true); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatal("stale finish accepted")
	}
	var row models.RemoteConnection
	if err := r.DB.First(&row, c.ID).Error; err != nil {
		t.Fatal(err)
	}
	if row.Status != c.Status || row.SecretCipher != c.SecretCipher || row.Cursor != current.Connection.Cursor || row.InventoryStatus != models.RemotePoolInventoryReading {
		t.Fatal("stale operation altered current read")
	}
	if err := remotepool.FinishRead(r.DB, current, true); err != nil {
		t.Fatal(err)
	}
}
