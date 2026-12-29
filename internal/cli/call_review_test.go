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

func TestExecuteCallReview(t *testing.T) {
	var stdout, stderr bytes.Buffer
	r := Runner{ConfigPath: filepath.Join(t.TempDir(), "config.json"), Stdout: &stdout, Stderr: &stderr}
	if code := Execute(context.Background(), []string{"call-review"}, r); code != ExitConfig || !strings.Contains(stderr.String(), "call-review list") {
		t.Fatalf("missing call-review dispatch: code=%d stderr=%q", code, stderr.String())
	}
	if code := Execute(context.Background(), []string{"--help"}, r); code != ExitOK || !strings.Contains(stdout.String(), "call-review resolve") {
		t.Fatalf("missing call-review help: code=%d stdout=%q", code, stdout.String())
	}
	args := strings.Fields("call-review list --root-id 1 --inactive-before 2025-01-02T03:04:05Z --confirm-drained")
	if code := Execute(context.Background(), args, r); code != ExitDangerous {
		t.Fatalf("non-interactive call-review exit=%d", code)
	}
	for _, flag := range []string{"--api-key", "--password", "--base-url", "--profile"} {
		stderr.Reset()
		if code := Execute(context.Background(), append(args, flag, "private-marker"), r); code != ExitConfig || strings.Contains(stderr.String(), "private-marker") {
			t.Fatalf("unsafe %s handling: code=%d stderr=%q", flag, code, stderr.String())
		}
	}
}

const reviewArgs = "--root-id 1 --confirm-drained --inactive-before 2025-01-02T03:04:05Z"
const resolveArgs = "resolve " + reviewArgs + " --user-id 2 --hold-id old --result accepted --evidence ticket-17"

func TestCallReviewRequiresVerifiedDecision(t *testing.T) {
	for _, change := range [][2]string{
		{"--root-id 1", ""}, {"--root-id 1", "--root-id 0"}, {"--user-id 2", "--user-id 0"},
		{"--hold-id old", ""}, {"--evidence ticket-17", ""}, {"ticket-17", "key-jovemail-placeholder"},
		{"--confirm-drained", ""}, {"--confirm-drained", "--confirm-drained=false"},
		{"--result accepted", ""}, {"accepted", "unknown"}, {"accepted", "accepted --result=not-accepted"},
		{"2025-01-02T03:04:05Z", "tomorrow"}, {"2025-01-02T03:04:05Z", "2999-01-01T00:00:00Z"},
		{"resolve", "list"}, {"resolve", "all"}, {"--hold-id old", "--hold-id old --hold-id other"},
	} {
		args := strings.Replace(resolveArgs, change[0], change[1], 1)
		if _, invalid := parseCallReview(strings.Fields(args)); invalid == nil {
			t.Errorf("unexpectedly accepted %q", args)
		}
	}
}

func TestCallReviewOnlyOpensExistingDatabase(t *testing.T) {
	cfg := config.Config{DatabaseDriver: "sqlite", DatabaseURL: filepath.Join(t.TempDir(), "review sample.db")}
	for _, list := range []bool{true, false} {
		if _, err := openCallReviewDB(cfg, list); err == nil {
			t.Fatal("opened missing database")
		}
		if _, err := os.Stat(cfg.DatabaseURL); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected missing file, got %v", err)
		}
	}
}

func TestCallReviewRejectsAmbiguousDefaultDatabase(t *testing.T) {
	t.Chdir(t.TempDir())
	cfg := config.Config{DatabaseDriver: "sqlite", DatabaseURL: config.DefaultSQLiteDatabaseURL}
	if err := os.MkdirAll(filepath.Dir(cfg.DatabaseURL), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{cfg.DatabaseURL, config.PreviousDefaultSQLiteDatabaseURL} {
		if err := os.WriteFile(name, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if db, err := openCallReviewDB(cfg, true); err == nil {
		pool, _ := db.DB()
		pool.Close()
		t.Fatal("opened an ambiguous default database")
	}
}

func TestCallReviewManualSettlement(t *testing.T) {
	cfg := config.Config{DatabaseDriver: "sqlite", DatabaseURL: filepath.Join(t.TempDir(), "review sample.db")}
	db, err := gorm.Open(sqlite.Open(cfg.DatabaseURL), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := db.AutoMigrate(&models.User{}, &models.APIKey{}, &models.APICallHold{}, &models.WalletOperation{}, &models.APIUsageLog{}, &models.AuditLog{}, &models.SiteCalendar{}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := appdb.ConfirmSiteCalendar(db, "Asia/Shanghai", nil, models.SiteCalendarSourceCLI, time.Now()); err != nil {
		t.Fatal(err)
	}
	password := []byte(t.Name())
	hash, err := bcrypt.GenerateFromPassword(password, bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	root := models.User{ID: 1, Email: "root@example.test", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, PasswordHash: string(hash)}
	user := models.User{ID: 2, Email: "user@example.test", Role: models.UserRoleAdmin, Enabled: true, PasswordHash: string(hash)}
	key := models.APIKey{OwnerID: &user.ID, Enabled: true}
	for _, rec := range []any{&root, &user, &key} {
		if err := db.Create(rec).Error; err != nil {
			t.Fatal(err)
		}
	}
	cutoff := time.Date(2025, 1, 2, 11, 4, 5, 0, time.FixedZone("east", 8*3600))
	for id, at := range map[string]time.Time{"old": cutoff.Add(-time.Minute), "release": cutoff.Add(-time.Second), "active": cutoff, "later": cutoff.Add(time.Second)} {
		hold := models.APICallHold{ID: id, UserID: user.ID, APIKeyID: key.ID, Source: "plan", CreatedAt: at, Method: "GET", Path: "/private-marker"}
		if err := db.Create(&hold).Error; err != nil {
			t.Fatal(err)
		}
	}
	run := func(args string, pass []byte, want int) string {
		t.Helper()
		req, invalid := parseCallReview(strings.Fields(args))
		if invalid != nil {
			t.Fatal(invalid)
		}
		database, err := openCallReviewDB(cfg, req.result == "")
		if err != nil {
			t.Fatal(err)
		}
		conn, err := database.DB()
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		var out bytes.Buffer
		code, err := req.run(database, pass, Runner{Stdout: &out}, ResolvedConfig{Output: "raw"})
		if code != want || (err != nil) != (code != ExitOK) || (err != nil && out.Len() != 0) {
			t.Fatalf("unexpected review status: want=%d got=%d err=%v output=%q", want, code, err, out.String())
		}
		for _, forbidden := range []string{"private-marker", "ticket-17", "@example.test", string(hash), string(password)} {
			if strings.Contains(out.String(), forbidden) || (err != nil && strings.Contains(err.Error(), forbidden)) {
				t.Fatal("private data in call-review output")
			}
		}
		return out.String()
	}
	list := "list " + reviewArgs
	for _, cmd := range []string{list, resolveArgs} {
		run(cmd, []byte("incorrect"), ExitAuth)
		run(strings.Replace(cmd, "--root-id 1", "--root-id 2", 1), password, ExitAuth)
	}
	var entries []map[string]any
	if err := json.Unmarshal([]byte(run(list, password, ExitOK)), &entries); err != nil || len(entries) != 2 {
		t.Fatalf("unexpected pending list: %v, %v", entries, err)
	}
	for i, id := range []string{"old", "release"} {
		if row := entries[i]; len(row) != 3 || row["hold_id"] != id || row["user_id"] != float64(user.ID) || row["created_at"] == nil {
			t.Fatalf("unexpected list row: %v", row)
		}
	}
	run(strings.Replace(resolveArgs, "--user-id 2", "--user-id 1", 1), password, ExitNotFound)
	run(strings.Replace(resolveArgs, "--hold-id old", "--hold-id active", 1), password, ExitDangerous)
	run(strings.Replace(resolveArgs, "ticket-17", "bad@ref", 1), password, ExitConfig)
	release := strings.Replace(resolveArgs, "old --result accepted", "release --result not-accepted", 1)
	for range 2 {
		run(resolveArgs, password, ExitOK)
		run(release, password, ExitOK)
	}
	run(strings.Replace(resolveArgs, "accepted", "not-accepted", 1), password, ExitDangerous)
	run(strings.Replace(resolveArgs, "ticket-17", "ticket-18", 1), password, ExitDangerous)
	if got := strings.TrimSpace(run(list, password, ExitOK)); got != "[]" {
		t.Fatalf("remaining eligible calls: %s", got)
	}
	// 模拟最后一步审计失败，确认预占、用量和核对记录一并回滚，错误不回显。
	if err := db.Exec(`CREATE TRIGGER reject_audit BEFORE INSERT ON audit_logs
		BEGIN SELECT RAISE(ABORT, 'private-marker'); END`).Error; err != nil {
		t.Fatal(err)
	}
	later := strings.Replace(resolveArgs, "--hold-id old", "--hold-id active", 1)
	run(strings.Replace(later, "03:04:05Z", "03:04:06Z", 1), password, ExitServer)
	for model, want := range map[any]int64{&models.APICallHold{}: 2, &models.APIUsageLog{}: 1, &models.WalletOperation{}: 2} {
		var n int64
		if err := db.Model(model).Count(&n).Error; err != nil || n != want {
			t.Fatalf("%T rows=%d, want %d, error=%v", model, n, want, err)
		}
	}
	var audit []models.AuditLog
	if err := db.Order("id").Find(&audit).Error; err != nil || len(audit) != 2 {
		t.Fatalf("audit count=%d, error=%v", len(audit), err)
	}
	for i, action := range []string{"billing.call_settle", "billing.call_release"} {
		if a := audit[i]; a.Action != action || a.Actor != "user:1" || a.Metadata != "ticket-17" {
			t.Fatalf("wrong audit entry for %s", action)
		}
	}
	if err := db.First(&key, key.ID).Error; err != nil || key.TotalUsed != 1 {
		t.Fatalf("key usage=%d err=%v", key.TotalUsed, err)
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.TotalUsed != 1 {
		t.Fatalf("account usage=%d err=%v", user.TotalUsed, err)
	}
}
