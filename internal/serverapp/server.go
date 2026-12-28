package serverapp

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/billing"
	"jovemail/internal/cdk"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/domain"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/events"
	httpapi "jovemail/internal/http"
	"jovemail/internal/jobs"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"
	smtpserver "jovemail/internal/smtp"
	"jovemail/internal/spool"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
)

func RunWithSignals() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return Run(ctx)
}

func Run(ctx context.Context) error {
	cfg := config.Load()
	if validationErrs := cfg.Validate(); len(validationErrs) > 0 {
		return fmt.Errorf("invalid configuration: %w", errors.Join(validationErrs...))
	}
	if strings.Contains(cfg.DatabaseURL, "local-dev-only-change-me") {
		slog.Warn("DATABASE_URL contains the compose example password; set POSTGRES_PASSWORD or JOVEMAIL_DATABASE_URL before production use")
	}
	database, err := db.Open(cfg)
	if err != nil {
		return fmt.Errorf("database open failed: %w", err)
	}
	if err := db.AutoMigrate(database); err != nil {
		return fmt.Errorf("database migration failed: %w", err)
	}
	// 单站单 HTTP 进程重启后，旧刷新与导入作业没有可重放的目标清单，保留已有进度并明确结束。
	startupAt := time.Now()
	if err := jobs.CloseInterruptedRefreshes(database, startupAt); err != nil {
		return fmt.Errorf("recover interrupted remote refreshes: %w", err)
	}
	if err := jobs.CloseInterruptedImports(database, startupAt); err != nil {
		return fmt.Errorf("recover interrupted remote imports: %w", err)
	}
	quota.SetStorageAddOn(cdk.SumUnexpiredStorageExtra)
	var adminCount int64
	if err := database.Model(&models.User{}).Where("role = ? AND enabled = ?", models.UserRoleAdmin, true).Count(&adminCount).Error; err != nil {
		return fmt.Errorf("install status check failed: %w", err)
	}
	if err := cfg.ValidateSessionSecret(adminCount > 0); err != nil {
		return fmt.Errorf("insecure session configuration: %w", err)
	}
	if err := cfg.ValidateSecretEncryptionKey(adminCount > 0); err != nil {
		return fmt.Errorf("insecure credential configuration: %w", err)
	}

	runCtx, stop := context.WithCancel(ctx)
	defer stop()

	hub := events.NewHub()
	resolver := domain.Resolver{DB: database}
	checker := domain.DNSChecker{DB: database, Config: cfg, ProbeRunner: domain.MiekgDNSProbeRunner{}}
	store, storeErr := mailstore.New(cfg.MailStorageRoot)
	if storeErr != nil {
		return fmt.Errorf("mail storage init failed: %w", storeErr)
	}
	healthJob := jobs.NewDomainHealthJobWithStore(database, checker, hub, store)
	go (batchreview.Service{DB: database, Grace: cfg.BatchReviewGrace}).Run(runCtx)
	jobs.StartCleanupWithStore(runCtx, database, cfg, store)
	jobs.StartDomainHealthMonitor(runCtx, healthJob)
	jobs.StartMXAutoRetry(runCtx, checker)
	webhook.Start(runCtx, database, cfg)
	emaildelivery.Start(runCtx, database, nil, httpapi.EmailDeliverySuccessCallback(cfg))
	var secrets *secret.Cipher
	if strings.TrimSpace(cfg.SecretEncryptionKey) != "" {
		secrets, err = secret.New(cfg.SecretEncryptionKey)
		if err != nil {
			return fmt.Errorf("secret cipher init failed: %w", err)
		}
		secrets.SetRejectLegacyPlaintext(!cfg.DevMode)
	}
	billingOpener := &billing.RuntimeOpener{}
	if secrets != nil {
		billingOpener.Set(secrets)
	}
	jobs.StartBillingMaintenance(runCtx, database, billingOpener)
	processor := &spool.Processor{
		DB:                 database,
		Store:              store,
		Hub:                hub,
		Retention:          cfg.MessageRetention,
		MaxMessageBytes:    cfg.MaxMessageBytes,
		MaxAttachmentBytes: cfg.MaxAttachmentBytes,
		EnqueueWebhook: func(tx *gorm.DB, msg models.Message) error {
			return webhook.EnqueueMessage(tx, cfg, msg)
		},
	}
	go processor.Start(runCtx)

	var smtpReady atomic.Bool
	smtpServer := smtpserver.Start(runCtx, smtpserver.Service{
		Ready:     &smtpReady,
		Config:    cfg,
		DB:        database,
		Resolver:  resolver,
		Hub:       hub,
		MailStore: store,
	})
	auditLogger := httpapi.NewAuditLogger(database)

	handler := &httpapi.Handler{
		Config:        cfg,
		DB:            database,
		Resolver:      resolver,
		DNSChecker:    checker,
		APIKeys:       auth.APIKeyService{DB: database},
		Sessions:      auth.NewSessionService(cfg.SessionSecret, database),
		Hub:           hub,
		DomainHealth:  healthJob,
		RateLimiter:   ratelimit.New(),
		AuditLogger:   auditLogger,
		MailStore:     store,
		BillingOpener: billingOpener,
		ExportTokens:  auth.NewExportTokenStore(),
	}
	// 未安装时不把带类型的 nil 写进接口；同库安装后由安装流程同时注入两个依赖。
	if secrets != nil {
		handler.Secrets = secrets
	}
	server := &http.Server{
		BaseContext: func(net.Listener) context.Context {
			return httpapi.WithSMTPReadiness(context.Background(), smtpReady.Load)
		},
		Addr:              cfg.HTTPAddr,
		Handler:           httpapi.NewRouter(handler),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	listenErr := make(chan error, 1)
	go func() {
		slog.Info("http listening", "addr", cfg.HTTPAddr)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("http server stopped", "error", err)
			listenErr <- err
			stop()
			return
		}
		listenErr <- nil
	}()

	var serveErr error
	listenDone := false
	select {
	case serveErr = <-listenErr:
		listenDone = true
	case <-runCtx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	var shutdowns sync.WaitGroup
	shutdowns.Add(2)
	go func() {
		defer shutdowns.Done()
		if err := smtpServer.Shutdown(shutdownCtx); err != nil {
			slog.Warn("smtp shutdown failed", "error", err)
		}
	}()
	go func() {
		defer shutdowns.Done()
		if err := server.Shutdown(shutdownCtx); err != nil {
			slog.Warn("http shutdown failed", "error", err)
		}
	}()
	shutdowns.Wait()

	if !listenDone {
		serveErr = <-listenErr
	}

	auditShutdownCtx, cancelAuditShutdown := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelAuditShutdown()
	if err := auditLogger.Close(auditShutdownCtx); err != nil {
		slog.Warn("audit logger shutdown failed", "error", err)
	}
	return serveErr
}
