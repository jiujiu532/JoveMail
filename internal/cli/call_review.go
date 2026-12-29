package cli

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"golang.org/x/term"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

const callReviewUsage = `jovemail call-review list --root-id ID --inactive-before RFC3339 --confirm-drained
  jovemail call-review resolve --root-id ID --inactive-before RFC3339 --confirm-drained
      --user-id ID --hold-id ID --result accepted|not-accepted --evidence REF
  Use the server's database configuration and enter the site Root password on a TTY.
  Stop and drain all instances first. Use the verified drain time, never a timeout.
  Confirm each completed/accepted request as accepted. Use not-accepted only if
  neither completed nor accepted. Leave unknown outcomes pending. REF is a ticket
  ID only. Never include credentials, addresses or request content.`

type callReview struct {
	rootID, userID           uint
	before                   time.Time
	holdID, result, evidence string
}

func parseCallReview(args []string) (callReview, *ExitError) {
	var req callReview
	usage := &ExitError{Code: ExitConfig, Message: callReviewUsage}
	if len(args) == 0 || (args[0] != "list" && args[0] != "resolve") {
		return req, usage
	}
	fs := newFlagSet("call-review")
	root := fs.String("root-id", "", "site Root user ID")
	before := fs.String("inactive-before", "", "verified drain time")
	drained := fs.Bool("confirm-drained", false, "all instances stopped and drained")
	var user string
	if args[0] == "resolve" {
		fs.StringVar(&user, "user-id", "", "billed user ID")
		fs.StringVar(&req.holdID, "hold-id", "", "pending hold ID")
		fs.StringVar(&req.result, "result", "", "accepted or not-accepted")
		fs.StringVar(&req.evidence, "evidence", "", "ticket ID")
	}
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() != 0 {
		return req, usage
	}
	// 拒绝重复参数，避免后一个账号、结论或时点悄悄覆盖前一个。
	flags := 0
	for _, arg := range args[1:] {
		if strings.HasPrefix(arg, "-") {
			flags++
		}
	}
	if flags != fs.NFlag() {
		return req, usage
	}
	rootID, err := strconv.ParseUint(*root, 10, strconv.IntSize)
	if err != nil || rootID == 0 {
		return req, usage
	}
	req.rootID = uint(rootID)
	req.before, err = time.Parse(time.RFC3339Nano, *before)
	if err != nil || req.before.IsZero() || req.before.After(time.Now()) {
		return req, &ExitError{Code: ExitConfig, Message: "--inactive-before must be a verified, non-future RFC3339 time"}
	}
	if !*drained {
		return req, &ExitError{Code: ExitDangerous, Message: "stop and drain all instances before using --confirm-drained"}
	}
	if args[0] == "resolve" {
		userID, err := strconv.ParseUint(user, 10, strconv.IntSize)
		if err != nil || userID == 0 || req.holdID == "" || req.evidence == "" ||
			strings.Contains(strings.ToLower(req.evidence), "key-jovemail-") || (req.result != "accepted" && req.result != "not-accepted") {
			return req, usage
		}
		req.userID = uint(userID)
	}
	return req, nil
}

func (r Runner) runCallReview(ctx context.Context, cfg ResolvedConfig, args []string) (int, error) {
	req, invalid := parseCallReview(args)
	if invalid != nil {
		return invalid.Code, invalid
	}
	in, ok := r.Stdin.(*os.File)
	if !ok || !term.IsTerminal(int(in.Fd())) {
		return ExitDangerous, &ExitError{Code: ExitDangerous, Message: "call-review requires an interactive terminal"}
	}
	database, err := openCallReviewDB(config.Load(), req.result == "")
	if err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: "cannot open the existing server database"}
	}
	sqlDB, err := database.DB()
	if err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: "cannot access the server database"}
	}
	defer func() { _ = sqlDB.Close() }()
	if _, err := fmt.Fprint(r.Stderr, "Site Root password: "); err != nil {
		return ExitServer, &ExitError{Code: ExitServer, Message: "cannot prompt for site Root password"}
	}
	password, err := term.ReadPassword(int(in.Fd()))
	_, _ = fmt.Fprintln(r.Stderr)
	defer clear(password)
	if err != nil || len(password) == 0 {
		return ExitAuth, &ExitError{Code: ExitAuth, Message: "site Root password required"}
	}
	return req.run(database.WithContext(ctx), password, r, cfg)
}

func (req callReview) run(database *gorm.DB, password []byte, r Runner, cfg ResolvedConfig) (int, error) {
	// 核对与补结算强依赖站点业务时区归桶；未确认或损坏时必须 fail-closed 拒绝执行，绝不猜测或回退 time.Local。
	cal, _, calErr := appdb.LoadSiteCalendar(database)
	if calErr != nil {
		if errors.Is(calErr, appdb.ErrSiteCalendarNotConfigured) {
			return ExitConfig, &ExitError{Code: ExitConfig, Message: "site business calendar is not configured; confirm timezone with 'jovemail calendar confirm --timezone <IANA>' first"}
		}
		return ExitServer, &ExitError{Code: ExitServer, Message: "site business calendar is invalid or unreadable; restore valid timezone rules before call-review"}
	}
	var actor models.User
	err := database.Select("id", "role", "is_root", "enabled", "password_hash").First(&actor, req.rootID).Error
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return ExitServer, &ExitError{Code: ExitServer, Message: "cannot verify the site Root"}
	}
	if !actor.IsSiteRoot() || !auth.VerifySecret(actor.PasswordHash, string(password)) {
		return ExitAuth, &ExitError{Code: ExitAuth, Message: "site Root authentication failed"}
	}
	if req.result == "" {
		var holds []struct {
			ID        string    `json:"hold_id"`
			UserID    uint      `json:"user_id"`
			CreatedAt time.Time `json:"created_at"`
		}
		if err := database.Model(&models.APICallHold{}).Select("id", "user_id", "created_at").Order("created_at, id").Find(&holds).Error; err != nil {
			return ExitServer, &ExitError{Code: ExitServer, Message: "cannot list pending calls"}
		}
		// SQLite 的时间可能带不同偏移，和核对服务一样按实际时刻严格比较。
		pending := holds[:0]
		for _, h := range holds {
			if h.CreatedAt.Before(req.before) {
				pending = append(pending, h)
			}
		}
		return ExitOK, writeLocalResult(r.Stdout, cfg, "call-review list", pending, nil, "", nil)
	}
	accepted := req.result == "accepted"
	err = billing.ReviewInterruptedCallWithCalendar(database, cal, req.userID, req.rootID, req.holdID, req.before, &accepted, req.evidence)
	switch {
	case err == nil:
		return ExitOK, writeLocalResult(r.Stdout, cfg, "call-review resolve", map[string]string{"result": req.result}, nil, "", nil)
	case errors.Is(err, billing.ErrCallPending), errors.Is(err, billing.ErrUnconfirmed):
		return ExitDangerous, &ExitError{Code: ExitDangerous, Message: "request may be in flight, leave it pending"}
	case errors.Is(err, billing.ErrReplayConflict):
		return ExitDangerous, &ExitError{Code: ExitDangerous, Message: "conflicting review already recorded"}
	case errors.Is(err, gorm.ErrRecordNotFound):
		return ExitNotFound, &ExitError{Code: ExitNotFound, Message: "review target unavailable"}
	case errors.Is(err, billing.ErrInvalidAmount):
		return ExitConfig, &ExitError{Code: ExitConfig, Message: "invalid hold or evidence reference"}
	default:
		return ExitServer, &ExitError{Code: ExitServer, Message: "cannot confirm review, check the audit log before retrying"}
	}
}

// 运维核对不能走启动建库、旧文件重命名或迁移流程。连接错误和 SQL 也不得打印。
func openCallReviewDB(cfg config.Config, list bool) (*gorm.DB, error) {
	options := &gorm.Config{Logger: logger.Discard}
	dsn := cfg.DatabaseURL
	if cfg.DatabaseDriver == "postgres" || cfg.DatabaseDriver == "postgresql" || strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://") {
		return gorm.Open(postgres.Open(dsn), options)
	}
	if cfg.DatabaseDriver != "sqlite" && cfg.DatabaseDriver != "sqlite3" && cfg.DatabaseDriver != "" {
		return nil, errors.New("unsupported database driver")
	}
	// 与服务端的双默认库冲突检查保持一致，单独存在的旧库也不自动迁移。
	var previous string
	switch filepath.Clean(dsn) {
	case filepath.Clean(config.DefaultSQLiteDatabaseURL):
		previous = config.PreviousDefaultSQLiteDatabaseURL
	case filepath.Clean(config.DefaultDockerSQLiteDatabaseURL):
		previous = config.PreviousDefaultDockerSQLiteDatabaseURL
	}
	if previous != "" {
		if _, err := os.Stat(previous); !errors.Is(err, os.ErrNotExist) {
			return nil, errors.New("check previous default database before review")
		}
	}
	if strings.HasPrefix(dsn, "file:") {
		dsn, _, _ = strings.Cut(dsn, "#")
	}
	path, query, _ := strings.Cut(dsn, "?")
	if !strings.HasPrefix(path, "file:") {
		path = "file:" + (&url.URL{Path: filepath.ToSlash(path)}).EscapedPath()
	}
	params, err := url.ParseQuery(query)
	if err != nil {
		return nil, err
	}
	if list || params.Get("mode") == "ro" {
		params.Set("mode", "ro")
	} else {
		params.Set("mode", "rw")
	}
	params.Add("_pragma", "foreign_keys(ON)")
	return gorm.Open(sqlite.Open(path+"?"+params.Encode()), options)
}
