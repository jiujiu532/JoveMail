package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

func TestCalendarConfirmAndStatusCLI(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "calendar-cli.db")
	t.Setenv("DATABASE_DRIVER", "sqlite")
	t.Setenv("DATABASE_URL", dbPath)

	// 先模拟旧站升级：有用户但没有 site_calendar 记录。
	seedDB, err := appdb.Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: dbPath})
	if err != nil {
		t.Fatal(err)
	}
	if err := appdb.AutoMigrate(seedDB); err != nil {
		t.Fatal(err)
	}
	if err := seedDB.Create(&models.User{
		Email: "legacy-root@example.test", PasswordHash: "hash", EmailVerified: true,
		Role: models.UserRoleAdmin, IsRoot: true, Enabled: true,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := seedDB.DB(); err == nil {
		_ = sqlDB.Close()
	}

	var stdout, stderr bytes.Buffer
	runner := Runner{ConfigPath: filepath.Join(t.TempDir(), "cli.json"), Stdout: &stdout, Stderr: &stderr}

	// 1. status 应报 needs_confirmation 且不猜测。
	code := Execute(context.Background(), []string{"--json", "calendar", "status"}, runner)
	if code != ExitOK {
		t.Fatalf("calendar status code=%d stderr=%q", code, stderr.String())
	}
	var statusResp struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &statusResp); err != nil {
		t.Fatalf("unmarshal status: %v raw=%s", err, stdout.String())
	}
	if statusResp.Data["calendar_status"] != "needs_confirmation" {
		t.Fatalf("calendar_status = %v, want needs_confirmation", statusResp.Data["calendar_status"])
	}

	// 2. 非法时区（Local / 偏移 / 模糊缩写 / 未知）一律拒绝。
	for _, bad := range []string{"", "Local", "+08:00", "CST", "Mars/Phobos"} {
		stdout.Reset()
		stderr.Reset()
		if got := Execute(context.Background(), []string{"calendar", "confirm", "--timezone", bad}, runner); got != ExitConfig {
			t.Fatalf("calendar confirm %q code=%d, want %d (stderr=%q)", bad, got, ExitConfig, stderr.String())
		}
	}

	// 3. 首次合法确认成功写入 site_calendar(source=cli)。
	stdout.Reset()
	stderr.Reset()
	if got := Execute(context.Background(), []string{"--json", "calendar", "confirm", "--timezone", "Asia/Shanghai"}, runner); got != ExitOK {
		t.Fatalf("calendar confirm Asia/Shanghai code=%d stderr=%q", got, stderr.String())
	}
	var confirmResp struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &confirmResp); err != nil {
		t.Fatalf("unmarshal confirm: %v raw=%s", err, stdout.String())
	}
	if confirmResp.Data["business_timezone"] != "Asia/Shanghai" || confirmResp.Data["source"] != models.SiteCalendarSourceCLI {
		t.Fatalf("unexpected confirm data: %+v", confirmResp.Data)
	}

	// 4. 重复确认（即使换成别合法时区）一律拒绝覆盖。
	stdout.Reset()
	stderr.Reset()
	if got := Execute(context.Background(), []string{"calendar", "confirm", "--timezone", "UTC"}, runner); got != ExitDangerous {
		t.Fatalf("second calendar confirm code=%d, want %d (stderr=%q)", got, ExitDangerous, stderr.String())
	}
	if !strings.Contains(stderr.String(), "already confirmed") {
		t.Fatalf("unexpected second confirm stderr: %q", stderr.String())
	}

	// 5. 只读 status 指向不存在的 SQLite 路径时必须报错且绝不静默建空库文件。
	missingDB := filepath.Join(t.TempDir(), "does-not-exist.db")
	t.Setenv("DATABASE_URL", missingDB)
	stdout.Reset()
	stderr.Reset()
	if got := Execute(context.Background(), []string{"calendar", "status"}, runner); got == ExitOK {
		t.Fatalf("calendar status on nonexistent SQLite should fail, got ExitOK stdout=%q", stdout.String())
	}
	if _, statErr := os.Stat(missingDB); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("calendar status silently created missing SQLite db %s (statErr=%v)", missingDB, statErr)
	}
}

func TestCallReviewFailsClosedWhenSiteCalendarMissingOrInvalid(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "call-review-nocal.db")
	db, err := gorm.Open(sqlite.Open(dbPath), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sqlDB.Close() }()
	if err := db.AutoMigrate(&models.User{}, &models.APIKey{}, &models.APICallHold{}, &models.SiteCalendar{}); err != nil {
		t.Fatal(err)
	}
	password := []byte("root-secret-123")
	hash, err := bcrypt.GenerateFromPassword(password, bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.User{
		ID: 1, Email: "root@example.test", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, PasswordHash: string(hash),
	}).Error; err != nil {
		t.Fatal(err)
	}

	req, invalid := parseCallReview(strings.Fields("list " + reviewArgs))
	if invalid != nil {
		t.Fatal(invalid)
	}

	// 1. 缺失 site_calendar -> fail-closed
	var out bytes.Buffer
	code, runErr := req.run(db, password, Runner{Stdout: &out}, ResolvedConfig{Output: "raw"})
	if code != ExitConfig || runErr == nil || !strings.Contains(runErr.Error(), "not configured") {
		t.Fatalf("missing site_calendar: code=%d err=%v", code, runErr)
	}

	// 2. 损坏/非法时区（如直接篡改数据库为 Local 或 +08:00）-> fail-closed
	if err := db.Create(&models.SiteCalendar{
		ID: 1, TimezoneName: "CST", ConfirmedAt: time.Now().UTC(), Source: models.SiteCalendarSourceCLI,
	}).Error; err != nil {
		t.Fatal(err)
	}
	code, runErr = req.run(db, password, Runner{Stdout: &out}, ResolvedConfig{Output: "raw"})
	if code != ExitServer || runErr == nil || !strings.Contains(runErr.Error(), "invalid") {
		t.Fatalf("invalid site_calendar: code=%d err=%v", code, runErr)
	}
}
