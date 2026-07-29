package cli

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/models"

	"golang.org/x/term"
	"gorm.io/gorm"
)

const minLoginPasswordLength = 8

// resetPasswordIO abstracts TTY checks and password reads so unit tests can inject fakes.
type resetPasswordIO struct {
	IsTerminal func(fd int) bool
	ReadPassword func(fd int) ([]byte, error)
	Stdin  *os.File
	Stdout *os.File
	Stderr io.Writer
}

func defaultResetPasswordIO(r Runner) resetPasswordIO {
	stdin := os.Stdin
	stdout := os.Stdout
	if f, ok := r.Stdin.(*os.File); ok {
		stdin = f
	}
	if f, ok := r.Stdout.(*os.File); ok {
		stdout = f
	}
	return resetPasswordIO{
		IsTerminal:   term.IsTerminal,
		ReadPassword: term.ReadPassword,
		Stdin:        stdin,
		Stdout:       stdout,
		Stderr:       r.Stderr,
	}
}

func (r Runner) runResetPassword(args []string) (int, error) {
	return r.runResetPasswordWith(args, defaultResetPasswordIO(r), openResetPasswordDB)
}

type openDBFunc func() (*gorm.DB, auth.SessionService, func() error, error)

func openResetPasswordDB() (*gorm.DB, auth.SessionService, func() error, error) {
	cfg := config.Load()
	database, err := db.Open(cfg)
	if err != nil {
		return nil, auth.SessionService{}, nil, fmt.Errorf("database open failed: %w", err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		return nil, auth.SessionService{}, nil, fmt.Errorf("database handle failed: %w", err)
	}
	sessions := auth.NewSessionService(cfg.SessionSecret, database)
	return database, sessions, sqlDB.Close, nil
}

func (r Runner) runResetPasswordWith(args []string, ioHooks resetPasswordIO, openDB openDBFunc) (int, error) {
	for _, arg := range args {
		name, _, _ := splitFlag(arg)
		if name == "--password" || name == "-p" {
			return ExitConfig, &ExitError{
				Code:    ExitConfig,
				Message: "reset-password does not accept --password (interactive TTY entry only; avoid shell history leaks)",
			}
		}
	}

	fs := newFlagSet("reset-password")
	emailFlag := fs.String("email", "", "target user email")
	idFlag := fs.String("id", "", "target user id")
	rest, err := parseInterspersed(fs, args)
	if err != nil {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: err.Error()}
	}
	if len(rest) > 0 {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: "usage: jovemail reset-password --email ADDR | --id ID"}
	}

	email := strings.ToLower(strings.TrimSpace(*emailFlag))
	idText := strings.TrimSpace(*idFlag)
	if (email == "") == (idText == "") {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: "exactly one of --email or --id is required"}
	}
	var userID uint
	if idText != "" {
		parsed, parseErr := strconv.ParseUint(idText, 10, 64)
		if parseErr != nil || parsed == 0 {
			return ExitConfig, &ExitError{Code: ExitConfig, Message: "invalid --id"}
		}
		userID = uint(parsed)
	}

	if err := requireInteractiveTTY(ioHooks); err != nil {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: err.Error()}
	}

	password, err := readConfirmedPassword(ioHooks)
	if err != nil {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: err.Error()}
	}

	database, sessions, closer, err := openDB()
	if err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: err.Error()}
	}
	if closer != nil {
		defer func() { _ = closer() }()
	}

	user, err := findResetPasswordUser(database, email, userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ExitNotFound, &ExitError{Code: ExitNotFound, Message: "user not found"}
		}
		return ExitServer, &ExitError{Code: ExitServer, Message: err.Error()}
	}

	if err := ResetLoginPassword(database, sessions, user, password); err != nil {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: err.Error()}
	}

	_, _ = fmt.Fprintf(r.Stdout, "password reset for user %s (id=%d); all sessions revoked\n", user.Email, user.ID)
	return ExitOK, nil
}

func requireInteractiveTTY(ioHooks resetPasswordIO) error {
	if ioHooks.Stdin == nil || ioHooks.Stdout == nil || ioHooks.IsTerminal == nil {
		return fmt.Errorf("reset-password requires an interactive terminal (stdin and stdout must be a TTY)")
	}
	if !ioHooks.IsTerminal(int(ioHooks.Stdin.Fd())) || !ioHooks.IsTerminal(int(ioHooks.Stdout.Fd())) {
		return fmt.Errorf("reset-password requires an interactive terminal (stdin and stdout must be a TTY)")
	}
	return nil
}

func readConfirmedPassword(ioHooks resetPasswordIO) (string, error) {
	if ioHooks.ReadPassword == nil {
		return "", fmt.Errorf("password reader unavailable")
	}
	writePrompt := func(msg string) {
		if ioHooks.Stderr != nil {
			_, _ = fmt.Fprint(ioHooks.Stderr, msg)
		}
	}
	writePrompt("New password: ")
	firstBytes, err := ioHooks.ReadPassword(int(ioHooks.Stdin.Fd()))
	writePrompt("\n")
	if err != nil {
		return "", fmt.Errorf("failed to read password: %w", err)
	}
	writePrompt("Confirm password: ")
	secondBytes, err := ioHooks.ReadPassword(int(ioHooks.Stdin.Fd()))
	writePrompt("\n")
	if err != nil {
		return "", fmt.Errorf("failed to read password confirmation: %w", err)
	}
	first := string(firstBytes)
	second := string(secondBytes)
	// Wipe copies as best-effort; Go strings remain immutable but slices are zeroed.
	for i := range firstBytes {
		firstBytes[i] = 0
	}
	for i := range secondBytes {
		secondBytes[i] = 0
	}
	if first != second {
		return "", fmt.Errorf("passwords do not match")
	}
	if err := ValidateLoginPassword(first); err != nil {
		return "", err
	}
	return first, nil
}

// ValidateLoginPassword enforces the same minimum length as registration / admin user create.
func ValidateLoginPassword(password string) error {
	if len(password) < minLoginPasswordLength {
		return fmt.Errorf("password must be at least %d characters", minLoginPasswordLength)
	}
	return nil
}

func findResetPasswordUser(database *gorm.DB, email string, userID uint) (models.User, error) {
	var user models.User
	query := database.Model(&models.User{})
	if email != "" {
		if err := query.Where("email = ?", email).First(&user).Error; err != nil {
			return models.User{}, err
		}
		return user, nil
	}
	if err := query.Where("id = ?", userID).First(&user).Error; err != nil {
		return models.User{}, err
	}
	return user, nil
}

// ResetLoginPassword hashes the new password, updates the user row, revokes all sessions,
// and writes a security audit row that never contains the password plaintext.
//
// Password hash, session_tokens cleanup, and audit are committed in one DB transaction so a
// mid-flight failure cannot leave a new hash with still-valid cookies (or the reverse).
// SessionService.RevokeAllForUser is still called after commit so memory/custom stores stay
// consistent; the DB store path is idempotent after the in-tx delete.
// ExportTokenRevoker invalidates outstanding export tokens (optional; nil-safe).
type ExportTokenRevoker interface {
	RevokeAllForUser(userID uint)
}

func ResetLoginPassword(database *gorm.DB, sessions auth.SessionService, user models.User, password string, exportTokens ...ExportTokenRevoker) error {
	if database == nil {
		return fmt.Errorf("database is required")
	}
	if user.ID == 0 {
		return fmt.Errorf("user not found")
	}
	if err := ValidateLoginPassword(password); err != nil {
		return err
	}
	hash, err := auth.HashSecret(password)
	if err != nil {
		return fmt.Errorf("hash password: %w", err)
	}
	if err := database.Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&models.User{}).Where("id = ?", user.ID).Update("password_hash", hash).Error; err != nil {
			return fmt.Errorf("update password: %w", err)
		}
		// Hard-delete so Accept() cannot revive rows (matches SessionTokenStore.RevokeAllForUser).
		if err := tx.Where("user_id = ?", user.ID).Delete(&models.SessionToken{}).Error; err != nil {
			return fmt.Errorf("revoke sessions: %w", err)
		}
		if err := writePasswordResetAudit(tx, user); err != nil {
			return fmt.Errorf("write audit: %w", err)
		}
		return nil
	}); err != nil {
		return err
	}
	if err := sessions.RevokeAllForUser(user.ID); err != nil {
		return fmt.Errorf("revoke sessions: %w", err)
	}
	for _, revoker := range exportTokens {
		if revoker != nil {
			revoker.RevokeAllForUser(user.ID)
		}
	}
	return nil
}

func writePasswordResetAudit(database *gorm.DB, user models.User) error {
	log := models.AuditLog{
		Category:   "security",
		Severity:   "warning",
		Action:     "user.password_reset_cli",
		Actor:      "cli",
		TargetType: "user",
		TargetID:   strconv.FormatUint(uint64(user.ID), 10),
		Target:     user.Email,
		// Metadata intentionally omits password / hash material.
		Metadata:  "source=cli",
		CreatedAt: time.Now().UTC(),
	}
	return database.Create(&log).Error
}
