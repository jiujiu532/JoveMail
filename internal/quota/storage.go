package quota

import (
	"errors"
	"fmt"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

// ExtraBytesFunc 把未到期存储加油包加到套餐上限上。nil = 不加。CDK 刀接线。
type ExtraBytesFunc func(db *gorm.DB, userID uint) int64

var storageAddOn ExtraBytesFunc

// SetStorageAddOn 注入加油包 ExtraBytes。测试结束应还原。
func SetStorageAddOn(fn ExtraBytesFunc) {
	storageAddOn = fn
}

// OccupiedOf 计算本站占用字节：有 EML 只计 EML，不把拆出附件再加一遍。
func OccupiedOf(rawStorageKey string, emlSize int64, text, html string, attachmentBytes int64) int64 {
	if rawStorageKey != "" {
		if emlSize < 0 {
			return 0
		}
		return emlSize
	}
	n := int64(len(text) + len(html))
	if attachmentBytes > 0 {
		n += attachmentBytes
	}
	if n < 0 {
		return 0
	}
	return n
}

// CountedStorageQuery 域名第一方 + 我的高级（非 pool；空 access_mode 当自绑）。本站高级 pool 不计。
func CountedStorageQuery(db *gorm.DB, userID uint) *gorm.DB {
	return db.Model(&models.Message{}).
		Where("owner_id = ?", userID).
		Where(`remote_connection_id IS NULL OR remote_connection_id IN (
			SELECT id FROM remote_connections WHERE owner_id = ? AND (access_mode IS NULL OR lower(trim(access_mode)) <> ?)
		)`, userID, models.RemoteAccessModePool)
}

// AccountingReady 报告该用户计入集合是否都已补完占用字节。
func AccountingReady(db *gorm.DB, userID uint) (bool, error) {
	var pending int64
	if err := CountedStorageQuery(db, userID).
		Where("occupied_bytes_ready = ?", false).
		Count(&pending).Error; err != nil {
		return false, fmt.Errorf("quota: storage accounting ready for user %d: %w", userID, err)
	}
	return pending == 0, nil
}

func countedUsedBytes(db *gorm.DB, userID uint) (int64, error) {
	var used int64
	if err := CountedStorageQuery(db, userID).
		Where("occupied_bytes_ready = ?", true).
		Select("COALESCE(SUM(occupied_bytes), 0)").
		Scan(&used).Error; err != nil {
		return 0, fmt.Errorf("quota: sum storage for user %d: %w", userID, err)
	}
	return used, nil
}

func extraStorageBytes(db *gorm.DB, userID uint) int64 {
	if storageAddOn == nil {
		return 0
	}
	extra := storageAddOn(db, userID)
	if extra < 0 {
		return 0
	}
	return extra
}

func storageLimit(ctx *resolutionContext, db *gorm.DB, userID uint) int64 {
	limit := dimensionLimit(ctx, DimStorageBytes)
	if limit <= 0 {
		return 0
	}
	return limit + extraStorageBytes(db, userID)
}

// AllowWrite 在计入写入前询问总存储闸。未补完占用字节时放行。
// extraBytes 是即将写入的占用；limit=0 表示无限。
func AllowWrite(db *gorm.DB, userID uint, extraBytes int64) error {
	if userID == 0 {
		return nil
	}
	if extraBytes < 0 {
		extraBytes = 0
	}
	ready, err := AccountingReady(db, userID)
	if err != nil {
		return err
	}
	if !ready {
		return nil
	}
	ctx, err := loadResolutionContext(db, userID, time.Now())
	if err != nil {
		return err
	}
	limit := storageLimit(ctx, db, userID)
	if limit <= 0 {
		return nil
	}
	used, err := countedUsedBytes(db, userID)
	if err != nil {
		return err
	}
	if used >= limit || used+extraBytes > limit {
		return &ErrQuotaExhausted{Dimension: DimStorageBytes, Used: used, Limit: limit}
	}
	return nil
}

// GateForConnection 供 remotesync.StorageGate：pool 放行，self_bound 走 AllowWrite。
func GateForConnection(db *gorm.DB, connectionID uint) error {
	if db == nil || connectionID == 0 {
		return nil
	}
	var conn models.RemoteConnection
	if err := db.Select("id", "owner_id", "access_mode").First(&conn, connectionID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return err
	}
	if conn.IsPoolAccess() {
		return nil
	}
	return AllowWrite(db, conn.OwnerID, 1)
}
