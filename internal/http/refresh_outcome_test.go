package httpapi

import (
	"errors"
	"strings"
	"testing"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func newRefreshOutcomeJob(t *testing.T, status string) (*Handler, models.RemoteRefreshJob) {
	t.Helper()
	h := &Handler{DB: httpTestDB(t)}
	job := models.RemoteRefreshJob{OwnerID: 7, Family: "gmail", Status: status, Total: 2}
	if err := h.DB.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	return h, job
}

func checkRefreshProgress(t *testing.T, h *Handler, job models.RemoteRefreshJob, succeeded, failed int) []models.RemoteRefreshLog {
	t.Helper()
	var got models.RemoteRefreshJob
	if err := h.DB.First(&got, job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got.Status != job.Status || got.Succeeded != succeeded || got.Failed != failed {
		t.Fatalf("job status/succeeded/failed = %s/%d/%d, want %s/%d/%d", got.Status, got.Succeeded, got.Failed, job.Status, succeeded, failed)
	}
	var logs []models.RemoteRefreshLog
	if err := h.DB.Order("id").Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	if len(logs) != succeeded+failed {
		t.Fatalf("logs = %d, want %d", len(logs), succeeded+failed)
	}
	for _, row := range logs {
		if row.JobID != job.ID || row.OwnerID != job.OwnerID {
			t.Fatalf("log job/owner = %d/%d, want %d/%d", row.JobID, row.OwnerID, job.ID, job.OwnerID)
		}
	}
	return logs
}

func TestRecordRefreshOutcomeRollsBackProgressOnLogFailure(t *testing.T) {
	h, job := newRefreshOutcomeJob(t, "running")
	// ABORT 只中止日志插入，已递增的计数必须由业务事务回滚。
	if err := h.DB.Exec(`CREATE TRIGGER reject_refresh_log BEFORE INSERT ON remote_refresh_logs
		BEGIN SELECT RAISE(ABORT, 'forced refresh log failure'); END`).Error; err != nil {
		t.Fatal(err)
	}
	row := models.RemoteRefreshLog{JobID: job.ID, OwnerID: job.OwnerID, ConnectionID: 11, Status: "success"}
	if err := h.recordRefreshOutcome(&row); err == nil || !strings.Contains(err.Error(), "forced refresh log failure") {
		t.Fatalf("expected injected log failure, got %v", err)
	}
	checkRefreshProgress(t, h, job, 0, 0)
}

func TestRecordRefreshOutcomeRejectsLateResultAfterStop(t *testing.T) {
	h, job := newRefreshOutcomeJob(t, "stopped")
	row := models.RemoteRefreshLog{JobID: job.ID, OwnerID: job.OwnerID, ConnectionID: 11, Status: "success"}
	if err := h.recordRefreshOutcome(&row); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("late result error = %v, want record not found", err)
	}
	checkRefreshProgress(t, h, job, 0, 0)
}

func TestRecordRefreshOutcomeCommitsLogsAndProgressTogether(t *testing.T) {
	h, job := newRefreshOutcomeJob(t, "running")
	success := models.RemoteRefreshLog{JobID: job.ID, OwnerID: job.OwnerID, ConnectionID: 11, Status: "success", Imported: 3}
	if err := h.recordRefreshOutcome(&success); err != nil {
		t.Fatal(err)
	}
	checkRefreshProgress(t, h, job, 1, 0)
	failure := models.RemoteRefreshLog{JobID: job.ID, OwnerID: job.OwnerID, ConnectionID: 12, Status: "degraded", Error: "remote provider temporarily unavailable"}
	if err := h.recordRefreshOutcome(&failure); err != nil {
		t.Fatal(err)
	}
	logs := checkRefreshProgress(t, h, job, 1, 1)
	if logs[0].ConnectionID != 11 || logs[0].Status != "success" || logs[0].Imported != 3 ||
		logs[1].ConnectionID != 12 || logs[1].Status != "degraded" || logs[1].Error != failure.Error {
		t.Fatal("stored logs do not match the successful and failed connections")
	}

	extra := models.RemoteRefreshLog{JobID: job.ID, OwnerID: job.OwnerID, ConnectionID: 13, Status: "error"}
	if err := h.recordRefreshOutcome(&extra); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("over-limit result error = %v, want record not found", err)
	}
	checkRefreshProgress(t, h, job, 1, 1)
}
