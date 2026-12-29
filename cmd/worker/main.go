package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/spool"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg := config.Load()
	database, err := db.Open(cfg)
	if err != nil {
		slog.Error("db open", "error", err)
		os.Exit(1)
	}
	if err := db.AutoMigrate(database); err != nil {
		slog.Error("migrate", "error", err)
		os.Exit(1)
	}
	// Q57：独立 Worker 同样执行 fail-closed 旧权益兼容性检查，发现不受支持的旧引用即拒绝启动。
	if err := db.CheckLegacyEntitlementCompatibility(database); err != nil {
		slog.Error("legacy entitlement compatibility check failed; aborting worker startup", "error", err)
		os.Exit(1)
	}
	// 独立 Worker 必须加载已确认且规则有效的站点业务时区，缺失或损坏一律 fail-closed 退出，绝不退回宿主 time.Local 或 UTC。
	cal, _, err := db.LoadSiteCalendar(database)
	if err != nil {
		if errors.Is(err, db.ErrSiteCalendarNotConfigured) {
			slog.Error("site business calendar is not configured; confirm site timezone via web setup or 'jovemail calendar confirm --timezone <IANA>' before starting worker")
		} else {
			slog.Error("site business calendar is invalid or unreadable; fix timezone rules before starting worker", "error", err)
		}
		os.Exit(1)
	}
	store, err := mailstore.New(cfg.MailStorageRoot)
	if err != nil {
		slog.Error("mailstore", "error", err)
		os.Exit(1)
	}
	calDB := db.WithCalendar(database, cal)
	hub := events.NewHub()
	processor := &spool.Processor{
		DB:                 calDB,
		Store:              store,
		Hub:                hub,
		Calendar:           cal,
		Retention:          cfg.MessageRetention,
		MaxMessageBytes:    cfg.MaxMessageBytes,
		MaxAttachmentBytes: cfg.MaxAttachmentBytes,
		EnqueueWebhook: func(tx *gorm.DB, msg models.Message) error {
			return webhook.EnqueueMessage(db.WithCalendar(tx, cal), cfg, msg)
		},
	}
	slog.Info("inbound spool worker running", "business_timezone", cal.Name())
	processor.Start(ctx)
	slog.Info("worker stopped")
}
