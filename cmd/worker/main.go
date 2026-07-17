package main

import (
	"context"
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
	store, err := mailstore.New(cfg.MailStorageRoot)
	if err != nil {
		slog.Error("mailstore", "error", err)
		os.Exit(1)
	}
	hub := events.NewHub()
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
	slog.Info("inbound spool worker running")
	processor.Start(ctx)
	slog.Info("worker stopped")
}
