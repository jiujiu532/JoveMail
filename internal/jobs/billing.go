package jobs

import (
	"context"
	"log/slog"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/scheduler"

	"gorm.io/gorm"
)

const billingMaintenanceInterval = time.Minute

// StartBillingMaintenance 订单过期 + epay 对账。opener 为 AES-GCM 解封器（可为 nil，
// 届时对账自动跳过）。参照 domain health monitor 的 scheduler.Every 模式。
func StartBillingMaintenance(ctx context.Context, database *gorm.DB, opener billing.SecretOpener) {
	if database == nil {
		return
	}
	go scheduler.Every(ctx, "billing-maintenance", billingMaintenanceInterval, true, func(context.Context) {
		now := time.Now()
		if expired, err := billing.ExpireStalePendingOrders(database, now); err != nil {
			slog.Warn("billing order expiry failed", "error", err)
		} else if expired > 0 {
			slog.Info("expired pending billing orders", "count", expired)
		}
		if reconciled, err := billing.ReconcilePendingEpayOrders(database, now, opener); err != nil {
			slog.Warn("billing epay reconcile failed", "error", err)
		} else if reconciled > 0 {
			slog.Info("reconciled missed epay payments", "count", reconciled)
		}
	})
}
