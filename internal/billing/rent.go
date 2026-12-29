package billing

import (
	"encoding/json"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

// RentalOrder 只接受类型、数量和用户已确认的报价。租期由站点配置决定。
type RentalOrder struct {
	UserID           uint
	Family           string
	Count            int
	RequestID        string
	ExpectedCents    int64
	ExpectedHours    int
	LeaseForNewOrder func(*gorm.DB) (time.Duration, error)
}

// RentInventory 与库存分配使用同一事务。响应丢失后重试只允许取回原租约。
func RentInventory(tx *gorm.DB, in RentalOrder, assign func(time.Duration) ([]models.RemotePoolAssignment, error)) ([]models.RemotePoolAssignment, error) {
	return RentInventoryAt(tx, in, time.Now(), assign)
}

// RentInventoryAt 使用单次采样时刻 asOf 贯穿检查、消费与回读，彻底消除跨站点午夜分裂。
func RentInventoryAt(tx *gorm.DB, in RentalOrder, asOf time.Time, assign func(time.Duration) ([]models.RemotePoolAssignment, error)) ([]models.RemotePoolAssignment, error) {
	if asOf.IsZero() {
		asOf = time.Now()
	}
	user, err := quota.BilledUser(tx, in.UserID)
	if err != nil {
		return nil, err
	}
	if !user.Enabled {
		return nil, &quota.ErrUserDisabled{UserID: in.UserID}
	}
	op, fresh, err := operation(tx, in.UserID, "rental", in.RequestID, []any{in.Family, in.Count, in.ExpectedCents, in.ExpectedHours})
	if err != nil {
		return nil, err
	}
	if !fresh {
		var ids []uint
		if op.Status != statusDelivered || json.Unmarshal([]byte(op.ResultIDs), &ids) != nil || len(ids) != in.Count {
			return nil, ErrUnconfirmed
		}
		var rows []models.RemotePoolAssignment
		if err := models.ScopeActivePoolAssignments(tx, asOf).Where("user_id = ? AND id IN ?", in.UserID, ids).Order("id").Find(&rows).Error; err != nil {
			return nil, err
		}
		if len(rows) != in.Count {
			return nil, ErrUnconfirmed
		}
		return rows, nil
	}
	if in.LeaseForNewOrder == nil {
		return nil, ErrInvalidAmount
	}
	lease, err := in.LeaseForNewOrder(tx)
	if err != nil {
		return nil, err
	}
	if in.Count < 1 || lease <= 0 || in.ExpectedCents <= 0 || in.ExpectedHours != int(lease/time.Hour) {
		return nil, ErrPriceChanged
	}
	if _, err := quota.CheckPurchase(tx, user, quota.PlaneAdvancedSite, int64(in.Count), asOf); err != nil {
		return nil, err
	}
	quote, err := QuoteRentalAt(tx, in.UserID, in.Family, in.Count, asOf)
	if err != nil {
		return nil, err
	}
	if quote.AmountCents != in.ExpectedCents {
		return nil, ErrPriceChanged
	}
	if !quota.IsRoot(user) {
		if err := quota.ConsumeWithCalendar(tx, nil, in.UserID, quota.DimAdvancedLeaseDaily, int64(in.Count), asOf); err != nil {
			return nil, err
		}
	}
	rows, err := assign(lease)
	if err != nil {
		return nil, err
	}
	if len(rows) != in.Count {
		return nil, ErrUnconfirmed
	}
	ids := make([]uint, len(rows))
	for i, row := range rows {
		if row.ID == 0 || row.UserID != in.UserID || !row.IsActiveAt(row.AssignedAt) || !row.ExpiresAt.After(asOf) {
			return nil, ErrUnconfirmed
		}
		ids[i] = row.ID
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	op.ResultIDs = string(encoded)
	op.Quantity = int64(in.Count)
	op.PaidUnits = op.Quantity
	op.UnitCents = quote.AmountCents / op.Quantity
	op.Cents = -quote.AmountCents
	if err := record(tx, &op); err != nil {
		return nil, err
	}
	return rows, nil
}
