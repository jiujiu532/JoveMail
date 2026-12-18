package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"
	"jovemail/internal/secret"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func TestRefreshDrainBeforeDone(t *testing.T) {
	for _, fault := range []bool{false, true} {
		t.Run(fmt.Sprint(fault), func(t *testing.T) {
			h, u, _ := newRemoteHandlerTest(t)
			check := func(e error) {
				t.Helper()
				if e != nil {
					t.Fatal(e)
				}
			}
			check(h.DB.AutoMigrate(&models.RemoteRefreshJob{}, &models.RemoteRefreshLog{}))
			job := models.RemoteRefreshJob{OwnerID: u.ID, Family: "outlook", Status: "completed", Total: 250, Succeeded: 250}
			check(h.DB.Create(&job).Error)
			logs := make([]models.RemoteRefreshLog, job.Total)
			for i := range logs {
				logs[i] = models.RemoteRefreshLog{OwnerID: u.ID, ConnectionID: uint(i + 1), JobID: job.ID, Status: "success"}
			}
			check(h.DB.CreateInBatches(&logs, 50).Error)
			if fault {
				calls := 0
				check(h.DB.Callback().Query().Before("gorm:query").Register("test:interrupt_logs", func(tx *gorm.DB) {
					if tx.Statement.Table == "remote_refresh_logs" {
						calls++
						if calls == 2 {
							tx.AddError(errors.New("private query failure"))
						}
					}
				}))
			}
			c, w := remoteContext("GET", "/stream?family=outlook", nil, u)
			c.Params = gin.Params{{Key: "id", Value: fmt.Sprint(job.ID)}}
			h.streamRemoteRefreshJob(c)
			body := w.Body.String()
			if fault {
				if strings.Contains(body, "event: done") || strings.Contains(body, "private query failure") || strings.Count(body, "event: log\n") != 100 {
					t.Fatal("interruption misreported or exposed")
				}
				return
			}
			n := 0
			for _, frame := range strings.Split(body, "\n\n") {
				if strings.HasPrefix(frame, "event: log\n") {
					var row models.RemoteRefreshLog
					check(json.Unmarshal([]byte(strings.TrimPrefix(frame, "event: log\ndata: ")), &row))
					if row.ConnectionID != uint(n+1) {
						t.Fatalf("wrong order at %d", n)
					}
					n++
				}
				if strings.HasPrefix(frame, "event: done") && n != job.Total {
					t.Fatalf("done after %d of %d logs", n, job.Total)
				}
			}
			if n != 250 || strings.Count(body, "event: done") != 1 {
				t.Fatalf("incomplete stream: %d", n)
			}
			c, w = remoteContext("GET", fmt.Sprintf("/logs?family=outlook&job_id=%d&before_id=%d&limit=100", job.ID, logs[100].ID), nil, u)
			h.listRemoteRefreshLogs(c)
			var page struct {
				Data []models.RemoteRefreshLog `json:"data"`
			}
			check(json.Unmarshal(w.Body.Bytes(), &page))
			if len(page.Data) != 100 || page.Data[0].ID != logs[99].ID || page.Data[99].ID != logs[0].ID {
				t.Fatal("history cursor skipped or repeated logs")
			}
		})
	}
}

func TestCreateRemoteRefreshJobRejectsInvalidSelection(t *testing.T) {
	h, u, _ := newRemoteRefreshHandlerTest(t)
	conn := models.RemoteConnection{OwnerID: u.ID, Address: "selected@example.test", ProviderKind: "gmail_imap", Status: "healthy"}
	if err := h.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{
		`"connection_ids":"123"`, `"connection_ids":null`, `"connection_ids":[]`,
		`"connection_ids":[0]`, `"connection_ids":[-1]`, `"connection_ids":[1.5]`,
		fmt.Sprintf(`"connection_ids":[%d,0]`, conn.ID),
		fmt.Sprintf(`"connection_ids":[%d,"bad"]`, conn.ID),
		fmt.Sprintf(`"connection_ids":[%d,18446744073709551615]`, conn.ID), `"connection_ids":[null]`,
		`"only_failed":"true"`, `"only_failed":null`, `"connection_id":123`, `"only_failed":false}{`,
	} {
		body := []byte(`{"family":"gmail",` + input + `}`)
		c, w := remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", body, u)
		h.createRemoteRefreshJob(c)
		if w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", input, w.Code)
		}
	}
	// 有效的失败筛选必须继续排除健康连接，即使选择中有重复项。
	body := []byte(fmt.Sprintf(`{"family":"gmail","connection_ids":[%d,%d],"only_failed":true}`, conn.ID, conn.ID))
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", body, u)
	h.createRemoteRefreshJob(c)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "no connections matched") {
		t.Errorf("only_failed filter: status %d, want no matches", w.Code)
	}
	var jobs int64
	if err := h.DB.Model(&models.RemoteRefreshJob{}).Count(&jobs).Error; err != nil || jobs != 0 {
		t.Fatalf("invalid selection created %d jobs, err=%v", jobs, err)
	}
}

func TestRemoteSyncWriteFailureProgress(t *testing.T) {
	for _, family := range []string{"gmail", "outlook"} {
		for _, entry := range []string{"single", "bulk", "job", "first-write"} {
			t.Run(family+"/"+entry, func(t *testing.T) {
				testRemoteSyncWriteFailure(t, family, entry)
			})
		}
	}
}

func testRemoteSyncWriteFailure(t *testing.T, family, entry string) {
	t.Helper()
	h, u, _ := newRemoteRefreshHandlerTest(t)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	cipher, err := secret.New(t.Name())
	check(err)
	sealed, err := cipher.Seal(t.Name())
	check(err)
	conn := models.RemoteConnection{OwnerID: u.ID, Address: "partial@example.test", ProviderKind: "gmail_imap", SecretKind: "app_password", SecretCipher: sealed, Status: "healthy"}
	if family == "outlook" {
		conn.ProviderKind, conn.SecretKind, conn.ClientID = "microsoft_graph", "oauth_refresh", "client"
	}
	check(h.DB.Create(&conn).Error)
	h.remoteSyncRunnerHook = func(r *remotesync.Runner) {
		r.Secrets = cipher
		r.StorageGate = nil
		r.IMAPFetchFunc = func(_, _, _ string, _ int) ([]remotesync.IMAPMessage, error) {
			return []remotesync.IMAPMessage{{UIDValidity: 1, UID: 1}, {UIDValidity: 1, UID: 2}}, nil
		}
		r.GraphTokenFunc = func(context.Context, string, string, string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: t.Name()}, nil
		}
		r.GraphListFunc = func(context.Context, string, int) ([]remotesync.GraphMessage, error) {
			return []remotesync.GraphMessage{{ID: "one"}, {ID: "two"}}, nil
		}
	}
	want := 1
	if entry == "first-write" {
		want = 0
	}
	writes := 0
	check(h.DB.Callback().Create().Before("gorm:create").Register("test:fail_message_write", func(tx *gorm.DB) {
		if tx.Statement.Table == "messages" {
			writes++
			if writes == want+1 {
				tx.AddError(errors.New("private write failure"))
			}
		}
	}))
	const public = "remote provider request failed"
	switch entry {
	case "job":
		job := models.RemoteRefreshJob{OwnerID: u.ID, Family: family, Status: "running", Total: 1}
		check(h.DB.Create(&job).Error)
		h.runRemoteRefreshJob(job.ID, u.ID, family, []uint{conn.ID}, map[uint]string{conn.ID: conn.Address}, 1)
		job.Status = "completed"
		row := checkRefreshProgress(t, h, job, 0, 1)[0]
		if row.Imported != want || row.Status != "degraded" || row.Error != public {
			t.Errorf("refresh status=%s imported=%d", row.Status, row.Imported)
		}
	case "bulk":
		c, w := remoteContext(http.MethodPost, "/?family="+family, []byte(fmt.Sprintf(`{"connection_ids":[%d]}`, conn.ID)), u)
		h.bulkSyncRemoteConnections(c)
		rows := decodeBulkResults(t, w.Body.Bytes())
		if w.Code != http.StatusOK || len(rows) != 1 || rows[0].Imported != want || rows[0].Status != "degraded" || rows[0].Error != public {
			t.Errorf("bulk status=%d results=%+v", w.Code, rows)
		}
	default:
		c, w := remoteContext(http.MethodPost, "/?family="+family, nil, u)
		c.Params = gin.Params{{Key: "id", Value: fmt.Sprint(conn.ID)}}
		h.syncRemoteConnection(c)
		var response struct {
			Success bool
			Error   string
			Data    map[string]any
		}
		check(json.Unmarshal(w.Body.Bytes(), &response))
		if w.Code != http.StatusBadRequest || response.Success || response.Error != public {
			t.Errorf("single status=%d success=%v or unexpected public error", w.Code, response.Success)
		}
		data := response.Data
		if want == 0 {
			if data != nil {
				t.Error("unexpected progress before first write")
			}
		} else if len(data) != 3 || data["imported"] != float64(want) || data["complete"] != false || data["stopped_reason"] != "incomplete" {
			t.Errorf("wrong partial response: %v", data)
		}
	}
	var kept int64
	check(h.DB.Model(&models.Message{}).Where("remote_connection_id = ?", conn.ID).Count(&kept).Error)
	if kept != int64(want) || writes != want+1 {
		t.Fatalf("writes=%d committed=%d, want %d committed", writes, kept, want)
	}
	check(h.DB.First(&conn, conn.ID).Error)
	if conn.Status != "degraded" || conn.LastError != public {
		t.Fatal("connection failure not classified or sanitized")
	}
}

func TestRefreshStorageStopPreservesProgressAndHealth(t *testing.T) {
	h, u, _ := newRemoteRefreshHandlerTest(t)
	check := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	check(h.DB.AutoMigrate(&models.InboundSpoolItem{}))
	check(h.DB.Create(&models.Plan{Code: "free", Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":10}`}).Error)
	check(h.DB.Create(&models.InboundSpoolItem{OwnerID: &u.ID, Status: models.SpoolStatusProcessing, ReservedBytes: 7}).Error)
	cipher, err := secret.New(t.Name())
	check(err)
	sealed, err := cipher.Seal(t.Name())
	check(err)
	conn := models.RemoteConnection{OwnerID: u.ID, Address: "storage@example.test", ProviderKind: "gmail_imap", Status: "healthy", SecretCipher: sealed, SecretKind: "app_password"}
	check(h.DB.Create(&conn).Error)
	h.remoteSyncRunnerHook = func(r *remotesync.Runner) {
		r.Secrets = cipher
		r.IMAPFetchFunc = func(_, _, _ string, _ int) ([]remotesync.IMAPMessage, error) {
			return []remotesync.IMAPMessage{{UIDValidity: 1, UID: 1, Body: "信"}, {UIDValidity: 1, UID: 2, Body: "x"}}, nil
		}
	}
	job := models.RemoteRefreshJob{OwnerID: u.ID, Family: "gmail", Status: "running", Total: 1}
	check(h.DB.Create(&job).Error)
	h.runRemoteRefreshJob(job.ID, u.ID, "gmail", []uint{conn.ID}, map[uint]string{conn.ID: conn.Address}, 1)
	job.Status = "completed"
	logs := checkRefreshProgress(t, h, job, 0, 1)
	if logs[0].Status != "storage_exhausted" || logs[0].Imported != 1 || logs[0].Error != "" {
		t.Fatalf("wrong outcome: %+v", logs[0])
	}
	check(h.DB.First(&conn, conn.ID).Error)
	if conn.LastError != "" || conn.Status != "healthy" || conn.LastSyncAt != nil {
		t.Fatal("storage stop changed provider state")
	}
	c, w := remoteContext("POST", "/?family=gmail", []byte(fmt.Sprintf(`{"connection_ids":[%d]}`, conn.ID)), u)
	h.bulkSyncRemoteConnections(c)
	rows := decodeBulkResults(t, w.Body.Bytes())
	if len(rows) != 1 || rows[0].Status != "storage_exhausted" {
		t.Fatalf("bulk result %+v", rows)
	}
	c, w = remoteContext("POST", "/?family=gmail", nil, u)
	c.Params = gin.Params{{Key: "id", Value: fmt.Sprint(conn.ID)}}
	h.syncRemoteConnection(c)
	var response struct {
		Data remotesync.Result `json:"data"`
	}
	check(json.Unmarshal(w.Body.Bytes(), &response))
	if response.Data.Complete || response.Data.StoppedReason != "storage_exhausted" || response.Data.Status != "healthy" {
		t.Fatalf("single outcome %+v", response.Data)
	}
}
