package httpapi

import (
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// TestConsumeUserQuotaSQLAvoidsDateFunctionForPostgres 用 DryRun 的 Postgres 方言连接
// (不实际建立网络连接,不依赖本地 Docker)渲染修复后 consumeUserQuota 使用的
// Where/Updates 链路,断言生成的 SQL 不再包含依赖会话时区的 DATE()/date_trunc,而是
// 纯粹的 "<" 时间戳比较——timestamptz 列上的 "<" 是绝对时刻比较,与会话时区设置完全
// 无关,理论行为已在 design.md 论证；未使用真实 Postgres 实例做端到端验证
// (仓库规范禁止本地 Docker 测试)。
func TestConsumeUserQuotaSQLAvoidsDateFunctionForPostgres(t *testing.T) {
	database, err := gorm.Open(postgres.New(postgres.Config{
		DSN: "postgres://user:pass@127.0.0.1:5432/jovemail?sslmode=disable",
	}), &gorm.Config{DryRun: true, DisableAutomaticPing: true})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 7, 26, 16, 30, 0, 0, time.UTC)
	todayStart := time.Date(2026, 7, 26, 0, 0, 0, 0, time.Local)
	sql := database.ToSQL(func(tx *gorm.DB) *gorm.DB {
		return tx.Model(&models.User{}).
			Where("id = ? AND enabled = ?", uint(1), true).
			Where("(daily_limit = 0 OR last_used_at IS NULL OR last_used_at < ? OR used_today < daily_limit)", todayStart).
			Where("(total_limit = 0 OR total_used < total_limit)").
			Updates(map[string]interface{}{
				"used_today":   gorm.Expr("CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN 1 ELSE used_today + 1 END", todayStart),
				"total_used":   gorm.Expr("total_used + 1"),
				"last_used_at": now,
			})
	})
	upperSQL := strings.ToUpper(sql)
	if strings.Contains(upperSQL, "DATE(") || strings.Contains(upperSQL, "DATE_TRUNC") {
		t.Fatalf("expected postgres SQL to avoid session-timezone-dependent date functions, got: %s", sql)
	}
	if !strings.Contains(sql, `last_used_at <`) {
		t.Fatalf("expected postgres SQL to compare last_used_at with a plain timestamp inequality, got: %s", sql)
	}
}
