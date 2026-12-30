package models

import (
	"slices"
	"strings"
	"time"
)

// 可选独立 Worker 职责、运行模式、实例状态、存储身份与跨进程事件常量（T17 唯一真源）。
const (
	WorkerRoleInbound = "inbound"
	WorkerRoleRefresh = "refresh"
	WorkerRoleReview  = "review"
	WorkerRoleExport  = "export"

	WorkerModeLocal    = "local"
	WorkerModeExternal = "external"

	WorkerInstanceStatusReady    = "ready"
	WorkerInstanceStatusDraining = "draining"
	WorkerInstanceStatusStopped  = "stopped"

	StorageKindMail   = "mail"
	StorageKindExport = "export"

	RuntimeEventTopicMessage      = "message"
	RuntimeEventTopicTask         = "task"
	RuntimeEventTopicNotification = "notification"
)

// AllWorkerRoles 返回 4 类可拆执行职责的固定顺序清单。
func AllWorkerRoles() []string {
	return []string{
		WorkerRoleInbound,
		WorkerRoleRefresh,
		WorkerRoleReview,
		WorkerRoleExport,
	}
}

// ValidWorkerRole 校验职责名称是否属于 4 类受支持的可拆执行职责。
func ValidWorkerRole(role string) bool {
	return slices.Contains(AllWorkerRoles(), strings.ToLower(strings.TrimSpace(role)))
}

// NormalizeWorkerMode 将职责运行模式规范化为 local 或 external。
func NormalizeWorkerMode(raw string) string {
	if strings.EqualFold(strings.TrimSpace(raw), WorkerModeExternal) {
		return WorkerModeExternal
	}
	return WorkerModeLocal
}

// StorageIdentity 记录由唯一 Server 登记的私有存储目录身份（mail / export），
// 独立 Worker 启动时必须核对本地挂载卷与该身份完全一致，杜绝容器挂错孤立卷。
type StorageIdentity struct {
	Kind      string    `gorm:"primaryKey;size:32" json:"kind"`
	StorageID string    `gorm:"size:64;not null" json:"storage_id"`
	UpdatedAt time.Time `gorm:"not null" json:"updated_at"`
}

// WorkerRoleState 记录每类可拆职责的当前运行模式、配置代次（用于拆分回退一体隔离旧节点）
// 以及可选的扫描型职责选主租约（例如 review 多副本防重复全表扫描）。
type WorkerRoleState struct {
	Role           string     `gorm:"primaryKey;size:32" json:"role"`
	Mode           string     `gorm:"size:16;not null;default:local" json:"mode"`
	ConfigEpoch    int64      `gorm:"not null;default:1" json:"config_epoch"`
	LeaseHolder    string     `gorm:"size:128;not null;default:''" json:"-"`
	LeaseFence     int64      `gorm:"not null;default:0" json:"-"`
	LeaseExpiresAt *time.Time `gorm:"index" json:"-"`
	UpdatedAt      time.Time  `gorm:"not null" json:"updated_at"`
}

// WorkerInstance 记录独立 Worker 实例的职责、版本、配置代次与心跳，供站长观测拆出职责在线状态。
// 严禁向个人视角或普通管理员暴露节点实例明细、主机名或拓扑。
type WorkerInstance struct {
	WorkerID        string     `gorm:"primaryKey;size:128" json:"worker_id"`
	Roles           string     `gorm:"size:120;not null" json:"roles"`
	Hostname        string     `gorm:"size:255;not null;default:''" json:"hostname"`
	AppVersion      string     `gorm:"size:64;not null;default:''" json:"app_version"`
	SchemaVersion   int64      `gorm:"not null;default:0" json:"schema_version"`
	ConfigEpochJSON string     `gorm:"type:text;not null;default:'{}'" json:"-"`
	Status          string     `gorm:"size:24;index;not null;default:ready" json:"status"`
	StartedAt       time.Time  `gorm:"not null" json:"started_at"`
	LastHeartbeatAt time.Time  `gorm:"index;not null" json:"last_heartbeat_at"`
	StoppedAt       *time.Time `json:"stopped_at,omitempty"`
	UpdatedAt       time.Time  `gorm:"not null" json:"updated_at"`
}

// RuntimeEvent 是基于共享数据库的轻量跨进程事件发件箱，供独立 Worker 向唯一 Server 的本地 Hub 桥接
// 脱敏增量提示（新邮件提示、任务摘要修订与完成通知），严禁存储邮件正文、密钥、凭据或内部存储路径。
type RuntimeEvent struct {
	ID               uint      `gorm:"primaryKey" json:"id"`
	SourceInstanceID string    `gorm:"size:128;index;not null" json:"source_instance_id"`
	Topic            string    `gorm:"size:24;index;not null" json:"topic"`
	ChannelKeys      string    `gorm:"type:text;not null" json:"channel_keys"`
	PayloadJSON      string    `gorm:"type:text;not null" json:"payload_json"`
	CreatedAt        time.Time `gorm:"index;not null" json:"created_at"`
}
