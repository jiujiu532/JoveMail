package quota

import (
	"time"

	"jovemail/internal/localday"

	"gorm.io/gorm"
)

// UsageItem 是 /api/quota/usage 的单维度用量条目。
type UsageItem struct {
	Name string `json:"name"`
	Used int64  `json:"used"`
	// Limit 为 0 表示无上限。
	Limit int64 `json:"limit"`
	// Remaining 为 -1 表示无上限。
	Remaining int64      `json:"remaining"`
	ResetAt   *time.Time `json:"reset_at,omitempty"`
	// AccountingReady 仅 storage_bytes：false 表示旧信占用字节还在补。
	AccountingReady *bool `json:"accounting_ready,omitempty"`
}

// UsageSnapshot 汇总全部维度的 {name, used, limit, remaining, reset_at}，
// 供前端配额仪表盘直接渲染。
func UsageSnapshot(db *gorm.DB, userID uint) ([]UsageItem, error) {
	return UsageSnapshotWithCalendar(db, nil, userID, time.Now())
}

// UsageSnapshotWithCalendar 使用显式站点业务日历与单次采样 asOf 汇总配额用量。
func UsageSnapshotWithCalendar(db *gorm.DB, cal *localday.Calendar, userID uint, asOf time.Time) ([]UsageItem, error) {
	effective, err := ResolveWithCalendar(db, cal, userID, asOf)
	if err != nil {
		return nil, err
	}
	ready, err := AccountingReady(db, userID)
	if err != nil {
		return nil, err
	}
	items := make([]UsageItem, 0, len(effective))
	for _, eff := range effective {
		item := UsageItem{
			Name:      string(eff.Dimension),
			Used:      eff.Used,
			Limit:     eff.Limit,
			Remaining: eff.Remaining,
		}
		if !eff.ResetAt.IsZero() {
			resetAt := eff.ResetAt
			item.ResetAt = &resetAt
		}
		if eff.Dimension == DimStorageBytes {
			value := ready
			item.AccountingReady = &value
		}
		items = append(items, item)
	}
	return items, nil
}
