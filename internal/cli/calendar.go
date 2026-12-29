package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

const calendarUsage = `jovemail calendar status
  jovemail calendar confirm --timezone IANA_TZ`

func (r Runner) runCalendar(ctx context.Context, cfg ResolvedConfig, args []string) (int, error) {
	if len(args) == 0 {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: calendarUsage}
	}
	switch args[0] {
	case "status":
		if len(args) != 1 {
			return ExitConfig, &ExitError{Code: ExitConfig, Message: calendarUsage}
		}
		return r.runCalendarStatus(ctx, cfg, config.Load())
	case "confirm":
		fs := newFlagSet("calendar confirm")
		tz := fs.String("timezone", "", "canonical IANA timezone name (e.g. Asia/Shanghai)")
		rest, err := parseInterspersed(fs, args[1:])
		if err != nil || len(rest) != 0 {
			return ExitConfig, &ExitError{Code: ExitConfig, Message: calendarUsage}
		}
		return r.runCalendarConfirm(ctx, cfg, config.Load(), *tz)
	default:
		return ExitConfig, &ExitError{Code: ExitConfig, Message: calendarUsage}
	}
}

func (r Runner) runCalendarStatus(ctx context.Context, cfg ResolvedConfig, serverCfg config.Config) (int, error) {
	// 只读状态检查参照 openCallReviewDB，绝不对不存在的 SQLite 路径静默建空库或执行迁移。
	database, err := openCallReviewDB(serverCfg, true)
	if err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: fmt.Sprintf("open server database failed: %v", err)}
	}
	sqlDB, err := database.DB()
	if err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: fmt.Sprintf("access server database failed: %v", err)}
	}
	defer func() { _ = sqlDB.Close() }()

	return r.writeCalendarStatus(database.WithContext(ctx), cfg)
}

func (r Runner) writeCalendarStatus(database *gorm.DB, cfg ResolvedConfig) (int, error) {
	var userCount int64
	if database.Migrator().HasTable(&models.User{}) {
		if err := database.Model(&models.User{}).Count(&userCount).Error; err != nil {
			return ExitServer, &ExitError{Code: ExitServer, Message: err.Error()}
		}
	}
	cal, row, err := appdb.LoadSiteCalendar(database)
	status := "confirmed"
	tzName := ""
	source := ""
	rulesBuild := ""
	switch {
	case err == nil:
		tzName = cal.Name()
		if row != nil {
			source = row.Source
			rulesBuild = row.RulesBuild
		}
	case errors.Is(err, appdb.ErrSiteCalendarNotConfigured):
		if userCount > 0 {
			status = "needs_confirmation"
		} else {
			status = "uninstalled"
		}
	case errors.Is(err, appdb.ErrSiteCalendarInvalid):
		status = "invalid"
		if row != nil {
			tzName = row.TimezoneName
			source = row.Source
			rulesBuild = row.RulesBuild
		}
	default:
		return ExitServer, &ExitError{Code: ExitServer, Message: err.Error()}
	}
	suggested, _ := localday.SuggestHostTimezone()
	data := map[string]any{
		"calendar_status":    status,
		"business_timezone":  tzName,
		"source":             source,
		"rules_build":        rulesBuild,
		"suggested_timezone": suggested,
	}
	return ExitOK, writeLocalResult(r.Stdout, cfg, "calendar status", data, nil, tzName, func(w io.Writer) error {
		_, writeErr := fmt.Fprintf(w, "status: %s\nbusiness_timezone: %s\nsource: %s\n", status, tzName, source)
		return writeErr
	})
}

func (r Runner) runCalendarConfirm(ctx context.Context, cfg ResolvedConfig, serverCfg config.Config, tz string) (int, error) {
	if _, err := localday.ParseTimezone(tz); err != nil {
		return ExitConfig, &ExitError{Code: ExitConfig, Message: fmt.Sprintf("invalid IANA timezone %q: provide a canonical IANA timezone such as Asia/Shanghai or UTC", tz)}
	}
	database, err := appdb.Open(serverCfg)
	if err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: fmt.Sprintf("open server database failed: %v", err)}
	}
	sqlDB, err := database.DB()
	if err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: fmt.Sprintf("access server database failed: %v", err)}
	}
	defer func() { _ = sqlDB.Close() }()

	if err := appdb.AutoMigrate(database.WithContext(ctx)); err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: fmt.Sprintf("migrate server database failed: %v", err)}
	}
	return r.confirmCalendarInDB(database.WithContext(ctx), cfg, tz, time.Now())
}

func (r Runner) confirmCalendarInDB(database *gorm.DB, cfg ResolvedConfig, tz string, now time.Time) (int, error) {
	cal, row, err := appdb.ConfirmSiteCalendar(database, tz, nil, models.SiteCalendarSourceCLI, now)
	if err != nil {
		if errors.Is(err, appdb.ErrSiteCalendarAlreadyConfirmed) {
			return ExitDangerous, &ExitError{Code: ExitDangerous, Message: "site business calendar is already confirmed and cannot be modified"}
		}
		if errors.Is(err, localday.ErrInvalidTimezone) {
			return ExitConfig, &ExitError{Code: ExitConfig, Message: err.Error()}
		}
		return ExitServer, &ExitError{Code: ExitServer, Message: err.Error()}
	}
	if err := appdb.RunCalendarBackfills(database, cal, now); err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: fmt.Sprintf("calendar confirmed but backfills failed: %v", err)}
	}
	data := map[string]any{
		"calendar_status":   "confirmed",
		"business_timezone": cal.Name(),
		"source":            row.Source,
		"confirmed_at":      row.ConfirmedAt.UTC().Format(time.RFC3339),
		"rules_build":       row.RulesBuild,
	}
	return ExitOK, writeLocalResult(r.Stdout, cfg, "calendar confirm", data, nil, cal.Name(), func(w io.Writer) error {
		_, writeErr := fmt.Fprintf(w, "confirmed site business timezone: %s (source=%s)\n", cal.Name(), row.Source)
		return writeErr
	})
}
