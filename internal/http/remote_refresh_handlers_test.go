package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
)

func newRemoteRefreshHandlerTest(t *testing.T) (*Handler, *models.User, *models.User) {
	t.Helper()
	handler, user, other := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(&models.RemoteRefreshJob{}, &models.RemoteRefreshLog{}, &models.RemoteConnection{}); err != nil {
		t.Fatal(err)
	}
	return handler, user, other
}

func seedRefreshJob(t *testing.T, h *Handler, ownerID uint, family, status string) models.RemoteRefreshJob {
	t.Helper()
	now := time.Now()
	job := models.RemoteRefreshJob{
		OwnerID:     ownerID,
		Family:      family,
		Status:      status,
		Total:       2,
		Succeeded:   1,
		Failed:      0,
		Concurrency: 20,
		StartedAt:   &now,
	}
	if err := h.DB.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	return job
}

func TestCreateRemoteRefreshJobRequiresFamily(t *testing.T) {
	handler, user, _ := newRemoteRefreshHandlerTest(t)
	conn := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "a@gmail.com", Status: "healthy"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", []byte(`{"only_failed":false}`), user)
	handler.createRemoteRefreshJob(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("missing family status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	context2, recorder2 := remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", []byte(`{"family":"gmail"}`), user)
	handler.createRemoteRefreshJob(context2)
	if recorder2.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", recorder2.Code, recorder2.Body.String())
	}

	context3, recorder3 := remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", []byte(`{"family":"icloud"}`), user)
	handler.createRemoteRefreshJob(context3)
	if recorder3.Code != http.StatusBadRequest {
		t.Fatalf("icloud family status=%d body=%s", recorder3.Code, recorder3.Body.String())
	}
}

func TestListRemoteRefreshJobsFiltersFamilyBeforeLimit(t *testing.T) {
	handler, user, _ := newRemoteRefreshHandlerTest(t)

	// Insert many outlook jobs with higher IDs first conceptually by creating outlook then gmail.
	// Actually create gmail first then many outlook so outlook has higher ids and would dominate
	// an unfiltered LIMIT without family filter.
	gmailJob := seedRefreshJob(t, handler, user.ID, "gmail", "completed")
	for i := 0; i < 5; i++ {
		_ = seedRefreshJob(t, handler, user.ID, "outlook", "completed")
	}

	context, recorder := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs?family=gmail&limit=3", nil, user)
	handler.listRemoteRefreshJobs(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data []models.RemoteRefreshJob `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		// ok()/created may return bare array depending on helper; try bare.
		if err2 := json.Unmarshal(recorder.Body.Bytes(), &envelope.Data); err2 != nil {
			t.Fatalf("decode: %v / %v body=%s", err, err2, recorder.Body.String())
		}
	}
	// Prefer envelope then bare.
	jobs := envelope.Data
	if jobs == nil {
		t.Fatalf("no jobs decoded body=%s", recorder.Body.String())
	}
	if len(jobs) != 1 {
		t.Fatalf("expected only gmail jobs within limit, got %d: %#v", len(jobs), jobs)
	}
	if jobs[0].ID != gmailJob.ID || jobs[0].Family != "gmail" {
		t.Fatalf("unexpected job %#v want id=%d family=gmail", jobs[0], gmailJob.ID)
	}
}

func TestGetStopLogsStreamRejectWrongFamily(t *testing.T) {
	handler, user, other := newRemoteRefreshHandlerTest(t)
	gmailJob := seedRefreshJob(t, handler, user.ID, "gmail", "running")
	outlookJob := seedRefreshJob(t, handler, user.ID, "outlook", "running")
	logRow := models.RemoteRefreshLog{
		JobID: gmailJob.ID, OwnerID: user.ID, ConnectionID: 1, Address: "a@gmail.com", Status: "success", Imported: 1,
	}
	if err := handler.DB.Create(&logRow).Error; err != nil {
		t.Fatal(err)
	}

	// get with wrong family
	context, recorder := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs/"+itoa(gmailJob.ID)+"?family=outlook", nil, user)
	context.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.getRemoteRefreshJob(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("wrong-family get status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	// get correct family
	contextOK, recorderOK := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs/"+itoa(gmailJob.ID)+"?family=gmail", nil, user)
	contextOK.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.getRemoteRefreshJob(contextOK)
	if recorderOK.Code != http.StatusOK {
		t.Fatalf("matching get status=%d body=%s", recorderOK.Code, recorderOK.Body.String())
	}

	// stop wrong family
	contextStop, recorderStop := remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs/"+itoa(outlookJob.ID)+"/stop?family=gmail", nil, user)
	contextStop.Params = gin.Params{{Key: "id", Value: itoa(outlookJob.ID)}}
	handler.stopRemoteRefreshJob(contextStop)
	if recorderStop.Code != http.StatusNotFound {
		t.Fatalf("wrong-family stop status=%d body=%s", recorderStop.Code, recorderStop.Body.String())
	}

	// logs wrong family for job_id
	contextLogs, recorderLogs := remoteContext(http.MethodGet, "/api/remote-connections/refresh-logs?family=outlook&job_id="+itoa(gmailJob.ID), nil, user)
	handler.listRemoteRefreshLogs(contextLogs)
	if recorderLogs.Code != http.StatusNotFound {
		t.Fatalf("wrong-family logs status=%d body=%s", recorderLogs.Code, recorderLogs.Body.String())
	}

	// logs correct family
	contextLogsOK, recorderLogsOK := remoteContext(http.MethodGet, "/api/remote-connections/refresh-logs?family=gmail&job_id="+itoa(gmailJob.ID), nil, user)
	handler.listRemoteRefreshLogs(contextLogsOK)
	if recorderLogsOK.Code != http.StatusOK {
		t.Fatalf("matching logs status=%d body=%s", recorderLogsOK.Code, recorderLogsOK.Body.String())
	}

	// other owner not found
	contextOther, recorderOther := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs/"+itoa(gmailJob.ID)+"?family=gmail", nil, other)
	contextOther.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.getRemoteRefreshJob(contextOther)
	if recorderOther.Code != http.StatusNotFound {
		t.Fatalf("other owner get status=%d", recorderOther.Code)
	}

	// list missing family
	contextNoFamily, recorderNoFamily := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs?limit=5", nil, user)
	handler.listRemoteRefreshJobs(contextNoFamily)
	if recorderNoFamily.Code != http.StatusBadRequest {
		t.Fatalf("list without family status=%d body=%s", recorderNoFamily.Code, recorderNoFamily.Body.String())
	}
}

func TestListRemoteRefreshJobsMissingFamilyIsBadRequest(t *testing.T) {
	handler, user, _ := newRemoteRefreshHandlerTest(t)
	_ = seedRefreshJob(t, handler, user.ID, "gmail", "completed")
	context, recorder := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs", nil, user)
	handler.listRemoteRefreshJobs(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestListRemoteRefreshJobsOrderIsNewestFirstWithinFamily(t *testing.T) {
	handler, user, _ := newRemoteRefreshHandlerTest(t)
	first := seedRefreshJob(t, handler, user.ID, "gmail", "completed")
	second := seedRefreshJob(t, handler, user.ID, "gmail", "running")
	_ = seedRefreshJob(t, handler, user.ID, "outlook", "running")

	context, recorder := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs?family=gmail&limit=10", nil, user)
	handler.listRemoteRefreshJobs(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	jobs := decodeRefreshJobs(t, recorder.Body.Bytes())
	if len(jobs) != 2 {
		t.Fatalf("expected 2 gmail jobs, got %d %#v", len(jobs), jobs)
	}
	if jobs[0].ID != second.ID || jobs[1].ID != first.ID {
		t.Fatalf("expected newest-first order, got %#v", jobs)
	}
}

func decodeRefreshJobs(t *testing.T, body []byte) []models.RemoteRefreshJob {
	t.Helper()
	var envelope struct {
		Data []models.RemoteRefreshJob `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err == nil && envelope.Data != nil {
		return envelope.Data
	}
	var bare []models.RemoteRefreshJob
	if err := json.Unmarshal(body, &bare); err != nil {
		t.Fatalf("decode jobs: %v body=%s", err, string(body))
	}
	return bare
}

func itoa(id uint) string {
	return strconv.FormatUint(uint64(id), 10)
}

func TestCreateRemoteRefreshJobIgnoresForeignAndWrongFamilyIDs(t *testing.T) {
	handler, user, other := newRemoteRefreshHandlerTest(t)
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.IMAPFetchFunc = func(host, userName, pass string, limit int) ([]remotesync.IMAPMessage, error) {
			return nil, nil
		}
	}
	mine := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "mine@gmail.com", Status: "healthy", SecretKind: "app_password", SecretCipher: "app-pass"}
	theirs := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "theirs@gmail.com", Status: "healthy", SecretKind: "app_password", SecretCipher: "app-pass"}
	outlook := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "me@outlook.com", Status: "healthy", SecretKind: "oauth_refresh", SecretCipher: "refresh-plain", ClientID: "cid"}
	for _, conn := range []*models.RemoteConnection{&mine, &theirs, &outlook} {
		if err := handler.DB.Create(conn).Error; err != nil {
			t.Fatal(err)
		}
	}
	body := []byte(`{"family":"gmail","connection_ids":[` + itoa(mine.ID) + `,` + itoa(theirs.ID) + `,` + itoa(outlook.ID) + `]}`)
	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", body, user)
	handler.createRemoteRefreshJob(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data models.RemoteRefreshJob `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Data.Family != "gmail" || envelope.Data.Total != 1 || envelope.Data.OwnerID != user.ID {
		t.Fatalf("job=%+v", envelope.Data)
	}
	foreignOnly := []byte(`{"family":"gmail","connection_ids":[` + itoa(theirs.ID) + `,` + itoa(outlook.ID) + `]}`)
	context, recorder = remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", foreignOnly, user)
	handler.createRemoteRefreshJob(context)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "no connections matched") {
		t.Fatalf("foreign-only status/body=%d %s", recorder.Code, recorder.Body.String())
	}
}

func TestListRemoteRefreshJobsOwnerAndFamilyNoMatch(t *testing.T) {
	handler, user, other := newRemoteRefreshHandlerTest(t)
	mine := seedRefreshJob(t, handler, user.ID, "gmail", "completed")
	_ = seedRefreshJob(t, handler, other.ID, "gmail", "running")
	_ = seedRefreshJob(t, handler, user.ID, "outlook", "running")
	context, recorder := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs?family=gmail&limit=20", nil, user)
	handler.listRemoteRefreshJobs(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	jobs := decodeRefreshJobs(t, recorder.Body.Bytes())
	if len(jobs) != 1 || jobs[0].ID != mine.ID || jobs[0].OwnerID != user.ID {
		t.Fatalf("jobs=%#v want only id=%d", jobs, mine.ID)
	}
	context, recorder = remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs/"+itoa(mine.ID)+"?family=gmail", nil, other)
	context.Params = gin.Params{{Key: "id", Value: itoa(mine.ID)}}
	handler.getRemoteRefreshJob(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("other owner get status=%d", recorder.Code)
	}
	context, recorder = remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs/"+itoa(mine.ID)+"/stop?family=gmail", nil, other)
	context.Params = gin.Params{{Key: "id", Value: itoa(mine.ID)}}
	handler.stopRemoteRefreshJob(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("other owner stop status=%d", recorder.Code)
	}
}

func TestRemoteRefreshJobOwnerAndFamilyNoMatch(t *testing.T) {
	handler, user, other := newRemoteRefreshHandlerTest(t)
	mineGmail := seedRefreshJob(t, handler, user.ID, "gmail", "running")
	theirsGmail := seedRefreshJob(t, handler, other.ID, "gmail", "running")
	mineOutlook := seedRefreshJob(t, handler, user.ID, "outlook", "running")
	context, recorder := remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs/"+itoa(theirsGmail.ID)+"?family=gmail", nil, user)
	context.Params = gin.Params{{Key: "id", Value: itoa(theirsGmail.ID)}}
	handler.getRemoteRefreshJob(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("other-owner get status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	context, recorder = remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs/"+itoa(theirsGmail.ID)+"/stop?family=gmail", nil, user)
	context.Params = gin.Params{{Key: "id", Value: itoa(theirsGmail.ID)}}
	handler.stopRemoteRefreshJob(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("other-owner stop status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	context, recorder = remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs/"+itoa(mineGmail.ID)+"?family=outlook", nil, user)
	context.Params = gin.Params{{Key: "id", Value: itoa(mineGmail.ID)}}
	handler.getRemoteRefreshJob(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("wrong-family get status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	context, recorder = remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs/"+itoa(mineOutlook.ID)+"/stop?family=gmail", nil, user)
	context.Params = gin.Params{{Key: "id", Value: itoa(mineOutlook.ID)}}
	handler.stopRemoteRefreshJob(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("wrong-family stop status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	context, recorder = remoteContext(http.MethodGet, "/api/remote-connections/refresh-jobs?family=gmail&limit=20", nil, user)
	handler.listRemoteRefreshJobs(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	jobs := decodeRefreshJobs(t, recorder.Body.Bytes())
	if len(jobs) != 1 || jobs[0].ID != mineGmail.ID {
		t.Fatalf("list leaked other-owner or wrong-family jobs: %#v", jobs)
	}
	theirsConn := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "theirs-refresh@gmail.com"}
	outlookConn := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "me-refresh@outlook.com"}
	if err := handler.DB.Create(&theirsConn).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&outlookConn).Error; err != nil {
		t.Fatal(err)
	}
	poolConn, _ := seedAssignedPoolConnection(t, handler, other, user, models.RemoteConnection{ProviderKind: "gmail_imap", Address: "pool-refresh@gmail.com"}, 1)
	body := []byte(`{"family":"gmail","connection_ids":[` + itoa(theirsConn.ID) + `,` + itoa(outlookConn.ID) + `,` + itoa(poolConn.ID) + `]}`)
	context, recorder = remoteContext(http.MethodPost, "/api/remote-connections/refresh-jobs", body, user)
	handler.createRemoteRefreshJob(context)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "no connections matched") {
		t.Fatalf("mixed create status/body=%d %s", recorder.Code, recorder.Body.String())
	}
}
