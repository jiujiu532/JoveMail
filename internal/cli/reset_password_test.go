package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

func TestValidateLoginPassword(t *testing.T) {
	if err := ValidateLoginPassword("short"); err == nil {
		t.Fatal("expected short password to fail")
	}
	if err := ValidateLoginPassword("long-enough"); err != nil {
		t.Fatalf("expected valid password, got %v", err)
	}
}

func TestResetLoginPasswordUpdatesHashRevokesSessionsAndAudits(t *testing.T) {
	restore := auth.SetHashCostForTesting(bcrypt.MinCost)
	defer restore()

	database := resetPasswordTestDB(t)
	user := models.User{
		Email:        "admin@example.com",
		PasswordHash: "old-hash",
		Role:         models.UserRoleAdmin,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	other := models.User{
		Email:        "other@example.com",
		PasswordHash: "keep",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&other).Error; err != nil {
		t.Fatal(err)
	}

	sessions := auth.NewSessionService("test-session-secret", database)
	oldToken, err := sessions.Create(user.ID, user.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	otherToken, err := sessions.Create(other.ID, other.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	const newPassword = "new-secret-password"
	if err := ResetLoginPassword(database, sessions, user, newPassword); err != nil {
		t.Fatal(err)
	}

	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PasswordHash == "old-hash" || reloaded.PasswordHash == newPassword {
		t.Fatal("password hash was not replaced with bcrypt material")
	}
	if !auth.VerifySecret(reloaded.PasswordHash, newPassword) {
		t.Fatal("new password does not verify against stored hash")
	}
	if _, err := sessions.Verify(oldToken); err == nil {
		t.Fatal("expected old session to be invalid after reset")
	}
	if _, err := sessions.Verify(otherToken); err != nil {
		t.Fatalf("other user session should remain valid: %v", err)
	}

	var audit models.AuditLog
	if err := database.Where("action = ?", "user.password_reset_cli").First(&audit).Error; err != nil {
		t.Fatal(err)
	}
	if audit.Actor != "cli" {
		t.Fatalf("audit actor = %q, want cli", audit.Actor)
	}
	if audit.Target != user.Email {
		t.Fatalf("audit target = %q", audit.Target)
	}
	if strings.Contains(audit.Metadata, newPassword) || strings.Contains(audit.Target, newPassword) {
		t.Fatalf("audit leaked password material: %+v", audit)
	}
}

func TestResetLoginPasswordRejectsShortPassword(t *testing.T) {
	database := resetPasswordTestDB(t)
	user := models.User{
		Email:        "short@example.com",
		PasswordHash: "old",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	sessions := auth.NewSessionService("test-session-secret", database)
	if err := ResetLoginPassword(database, sessions, user, "short"); err == nil {
		t.Fatal("expected short password rejection")
	}
	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PasswordHash != "old" {
		t.Fatal("password hash changed after rejected short password")
	}
}

func TestRunResetPasswordByID(t *testing.T) {
	restore := auth.SetHashCostForTesting(bcrypt.MinCost)
	defer restore()

	database := resetPasswordTestDB(t)
	user := models.User{
		Email:        "by-id@example.com",
		PasswordHash: "old-hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	sessions := auth.NewSessionService("test-session-secret", database)
	oldToken, err := sessions.Create(user.ID, user.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	stdout := &bytes.Buffer{}
	runner := Runner{Stdout: stdout, Stderr: &bytes.Buffer{}, Stdin: strings.NewReader("")}
	ioHooks := resetPasswordIO{
		IsTerminal: func(int) bool { return true },
		ReadPassword: func(int) ([]byte, error) {
			return []byte("id-path-password"), nil
		},
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: ioDiscard{},
	}
	openDB := func() (*gorm.DB, auth.SessionService, func() error, error) {
		return database, sessions, func() error { return nil }, nil
	}

	code, err := runner.runResetPasswordWith(
		[]string{"--id", strconv.FormatUint(uint64(user.ID), 10)},
		ioHooks,
		openDB,
	)
	if err != nil || code != ExitOK {
		t.Fatalf("code=%d err=%v", code, err)
	}
	if _, err := sessions.Verify(oldToken); err == nil {
		t.Fatal("expected session revoked via --id path")
	}
	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !auth.VerifySecret(reloaded.PasswordHash, "id-path-password") {
		t.Fatal("password not updated via --id")
	}
}

func TestRunResetPasswordRequiresTTYAndRejectsPasswordFlag(t *testing.T) {
	runner := Runner{
		Stdout: &bytes.Buffer{},
		Stderr: &bytes.Buffer{},
		Stdin:  strings.NewReader(""),
	}

	code, err := runner.runResetPasswordWith([]string{"--email", "a@b.com", "--password", "secret12"}, resetPasswordIO{
		IsTerminal: func(int) bool { return true },
		ReadPassword: func(int) ([]byte, error) { return []byte("secret12"), nil },
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: ioDiscard{},
	}, nil)
	if code != ExitConfig {
		t.Fatalf("code = %d, want %d", code, ExitConfig)
	}
	if err == nil || !strings.Contains(err.Error(), "--password") {
		t.Fatalf("expected --password rejection, got %v", err)
	}

	code, err = runner.runResetPasswordWith([]string{"--email", "a@b.com"}, resetPasswordIO{
		IsTerminal: func(int) bool { return false },
		ReadPassword: func(int) ([]byte, error) { return []byte("secret12"), nil },
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: ioDiscard{},
	}, nil)
	if code != ExitConfig {
		t.Fatalf("code = %d, want %d", code, ExitConfig)
	}
	if err == nil || !strings.Contains(err.Error(), "interactive terminal") {
		t.Fatalf("expected TTY rejection, got %v", err)
	}
}

func TestRunResetPasswordHappyPathWithInjectedIO(t *testing.T) {
	restore := auth.SetHashCostForTesting(bcrypt.MinCost)
	defer restore()

	database := resetPasswordTestDB(t)
	user := models.User{
		Email:        "ops@example.com",
		PasswordHash: "old-hash",
		Role:         models.UserRoleAdmin,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	sessions := auth.NewSessionService("test-session-secret", database)
	oldToken, err := sessions.Create(user.ID, user.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	stdout := &bytes.Buffer{}
	stderr := &bytes.Buffer{}
	runner := Runner{Stdout: stdout, Stderr: stderr, Stdin: strings.NewReader("")}
	reads := 0
	ioHooks := resetPasswordIO{
		IsTerminal: func(int) bool { return true },
		ReadPassword: func(int) ([]byte, error) {
			reads++
			return []byte("fresh-password-99"), nil
		},
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: stderr,
	}
	openDB := func() (*gorm.DB, auth.SessionService, func() error, error) {
		return database, sessions, func() error { return nil }, nil
	}

	code, err := runner.runResetPasswordWith([]string{"--email", "ops@example.com"}, ioHooks, openDB)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if code != ExitOK {
		t.Fatalf("code = %d, want 0", code)
	}
	if reads != 2 {
		t.Fatalf("password reads = %d, want 2", reads)
	}
	if !strings.Contains(stdout.String(), "password reset") {
		t.Fatalf("stdout = %q", stdout.String())
	}
	if _, err := sessions.Verify(oldToken); err == nil {
		t.Fatal("expected old session revoked")
	}

	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !auth.VerifySecret(reloaded.PasswordHash, "fresh-password-99") {
		t.Fatal("password was not updated")
	}
}

func TestExecuteResetPasswordMismatchAndMissingUser(t *testing.T) {
	restore := auth.SetHashCostForTesting(bcrypt.MinCost)
	defer restore()

	database := resetPasswordTestDB(t)
	user := models.User{
		Email:        "exists@example.com",
		PasswordHash: "old",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	sessions := auth.NewSessionService("test-session-secret", database)
	openDB := func() (*gorm.DB, auth.SessionService, func() error, error) {
		return database, sessions, func() error { return nil }, nil
	}

	runner := Runner{Stdout: &bytes.Buffer{}, Stderr: &bytes.Buffer{}, Stdin: strings.NewReader("")}
	reads := 0
	ioHooks := resetPasswordIO{
		IsTerminal: func(int) bool { return true },
		ReadPassword: func(int) ([]byte, error) {
			reads++
			if reads == 1 {
				return []byte("password-one"), nil
			}
			return []byte("password-two"), nil
		},
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: ioDiscard{},
	}
	code, err := runner.runResetPasswordWith([]string{"--email", "exists@example.com"}, ioHooks, openDB)
	if code != ExitConfig || err == nil || !strings.Contains(err.Error(), "do not match") {
		t.Fatalf("expected mismatch error, code=%d err=%v", code, err)
	}

	ioHooks.ReadPassword = func(int) ([]byte, error) { return []byte("password-ok"), nil }
	code, err = runner.runResetPasswordWith([]string{"--email", "missing@example.com"}, ioHooks, openDB)
	if code != ExitNotFound || err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("expected not found, code=%d err=%v", code, err)
	}
}

func TestExecuteRoutesResetPasswordCommand(t *testing.T) {
	// Ensure the top-level dispatcher recognizes the command without requiring a real TTY/DB.
	stderr := &bytes.Buffer{}
	code := Execute(context.Background(), []string{"reset-password"}, Runner{
		Stdout: &bytes.Buffer{},
		Stderr: stderr,
		Stdin:  strings.NewReader(""),
		Env:    []string{},
		// Force a temp config path so resolveConfig succeeds without user home quirks.
		ConfigPath: filepath.Join(t.TempDir(), "config.json"),
	})
	if code == ExitOK {
		t.Fatal("expected non-zero exit without flags/TTY")
	}
	if !strings.Contains(stderr.String(), "exactly one of --email or --id") &&
		!strings.Contains(stderr.String(), "interactive terminal") &&
		!strings.Contains(stderr.String(), "required") {
		// parse path: missing flags → config error is enough
		if code != ExitConfig {
			t.Fatalf("unexpected exit code %d stderr=%q", code, stderr.String())
		}
	}
}

func resetPasswordTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.AutoMigrate(&models.User{}, &models.SessionToken{}, &models.AuditLog{}); err != nil {
		t.Fatal(err)
	}
	return database
}

type ioDiscard struct{}

func (ioDiscard) Write(p []byte) (int, error) { return len(p), nil }
