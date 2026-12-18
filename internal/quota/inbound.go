package quota

import (
	"errors"
	"math"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

// InboundPolicy 是接收时的收件人限制。始终以原信字节检查单封上限，附件上限单独由解析器执行。
type InboundPolicy struct {
	MaxMessageBytes    int64         `json:"max_message_bytes"`
	MaxAttachmentBytes int64         `json:"max_attachment_bytes"`
	Retention          time.Duration `json:"-"`
}

// ResolveInbound 在接受邮件前按整档、覆盖和站点硬限制取较小的正值。
// 套餐缺键或 0 不增加限制，站点硬限制不能被角色或用户配置突破。
func ResolveInbound(db *gorm.DB, userID uint, site InboundPolicy, at time.Time) (InboundPolicy, error) {
	if site.MaxMessageBytes < 0 || site.MaxAttachmentBytes < 0 || site.Retention < 0 {
		return InboundPolicy{}, errors.New("invalid inbound limits")
	}
	if userID != 0 {
		var user models.User
		if err := db.First(&user, userID).Error; err != nil {
			return InboundPolicy{}, err
		}
		if !user.Enabled {
			return InboundPolicy{}, &ErrUserDisabled{UserID: userID}
		}
		if !IsRoot(&user) {
			limits, err := effectiveQuotaMap(db, &user, at)
			if err != nil {
				return InboundPolicy{}, err
			}
			mb, days := limits[DimMessageSizeMB], limits[DimMailboxRetentionDays]
			if mb < 0 || mb > math.MaxInt64/(1<<20) || days < 0 || days > math.MaxInt64/int64(24*time.Hour) {
				return InboundPolicy{}, errors.New("inbound limit out of range")
			}
			site.MaxMessageBytes = minPositive(site.MaxMessageBytes, mb*(1<<20))
			site.Retention = time.Duration(minPositive(int64(site.Retention), days*int64(24*time.Hour)))
		}
	}
	site.MaxAttachmentBytes = minPositive(site.MaxAttachmentBytes, site.MaxMessageBytes)
	return site, nil
}

// 到站时的期限由入站作业保存，不能因重试、队列等待或事后变更套餐重新起算。
func (p InboundPolicy) ExpiresAt(acceptedAt time.Time, mailboxExpiry *time.Time) *time.Time {
	if p.Retention <= 0 {
		return mailboxExpiry
	}
	limit := acceptedAt.Add(p.Retention)
	if mailboxExpiry != nil && mailboxExpiry.Before(limit) {
		return mailboxExpiry
	}
	return &limit
}
