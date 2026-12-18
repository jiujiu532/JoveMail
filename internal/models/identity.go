package models

import (
	"slices"
	"time"
)

// 管理权和角色随用户行一起读写。只接受明确列出的业务权限，不支持通配符。
type AdminPermissions []string

const (
	AdminOverview      = "overview"
	AdminUsers         = "users"
	AdminDomains       = "domains"
	AdminDNS           = "dns"
	AdminSupply        = "supply"
	AdminInventory     = "inventory"
	AdminDonations     = "donations"
	AdminPlans         = "plans"
	AdminOrders        = "orders"
	AdminCodes         = "codes"
	AdminFeedback      = "feedback"
	AdminAnnouncements = "announcements"
	AdminShares        = "shares"
	AdminWebhooks      = "webhooks"
	AdminAudit         = "audit"
)

func ValidAdminPermission(permission string) bool {
	switch permission {
	case AdminOverview, AdminUsers, AdminDomains, AdminDNS, AdminSupply, AdminInventory, AdminDonations,
		AdminPlans, AdminOrders, AdminCodes, AdminFeedback, AdminAnnouncements, AdminShares, AdminWebhooks, AdminAudit:
		return true
	}
	return false
}

func (u *User) IsSiteRoot() bool {
	return u != nil && u.Enabled && u.Role == UserRoleAdmin && u.IsRoot
}

func (u *User) HasAdminPermission(permission string) bool {
	return u != nil && u.Enabled && u.Role == UserRoleAdmin && ValidAdminPermission(permission) &&
		(u.IsRoot || slices.Contains(u.AdminPermissions, permission))
}

// ExpiredAt 到期时立即终止实体地址的访问权，无须等待清理任务。
func (m Mailbox) ExpiredAt(now time.Time) bool {
	return m.ExpiresAt != nil && !m.ExpiresAt.After(now)
}

// PurchaseConsent 仅记录本人对该类自动化购买的知情确认，不授予操作权限或扣费权限。
type PurchaseConsent struct {
	UserID     uint      `gorm:"primaryKey;autoIncrement:false"`
	User       User      `gorm:"foreignKey:UserID;constraint:OnDelete:CASCADE" json:"-"`
	Category   string    `gorm:"primaryKey;size:32"`
	Version    string    `gorm:"size:64;not null"`
	AcceptedAt time.Time `gorm:"not null"`
}
