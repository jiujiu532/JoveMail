package models

import "time"

// BatchTask 持有任务范围和本轮共用条件，不存邮件或提取副本。
type BatchTask struct {
	ID              uint   `gorm:"primaryKey"`
	OwnerID         uint   `gorm:"index;not null"`
	Owner           User   `gorm:"foreignKey:OwnerID;constraint:OnDelete:CASCADE;"`
	Name            string `gorm:"size:160;not null"`
	Mode            string `gorm:"size:12;not null"`
	Sender          string `gorm:"size:320"`
	Subject         string `gorm:"size:512"`
	Contains        string `gorm:"size:512"`
	DurationMinutes int
	FirstStartedAt  *time.Time
	Status          string `gorm:"size:16;index"`
	Revision        uint   `gorm:"not null;default:0"`
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// 每轮开始后范围固定，接收截止和补核截止分别持久化。
type BatchRound struct {
	ID         uint      `gorm:"primaryKey"`
	TaskID     uint      `gorm:"index;not null"`
	Task       BatchTask `gorm:"foreignKey:TaskID;constraint:OnDelete:CASCADE;"`
	StartedAt  time.Time
	Deadline   time.Time
	CheckUntil time.Time
	EndedAt    *time.Time
	Status     string `gorm:"size:16;index"`
}

// MailboxID 是首次可用时的实体标识，不能因邮箱删除或同址重新注册而重新指向。
type BatchTarget struct {
	ID       uint      `gorm:"primaryKey"`
	TaskID   uint      `gorm:"uniqueIndex:idx_batch_target_email,priority:1;not null"`
	Task     BatchTask `gorm:"foreignKey:TaskID;constraint:OnDelete:CASCADE;"`
	Email    string    `gorm:"size:320;uniqueIndex:idx_batch_target_email,priority:2;not null"`
	Expected string    `gorm:"size:512"`
	// 修改逐址预期时，原目标的历史范围不再适用。
	EvidenceFrom   *time.Time
	MailboxID      uint   `gorm:"index"`
	RoundID        *uint  `gorm:"index"`
	Status         string `gorm:"size:16"`
	OriginalStatus string `gorm:"size:16"`
	// 结束和每次更正均推进版本，旧页面不得覆盖新结论。
	Revision  uint   `gorm:"not null;default:1"`
	MessageID string `gorm:"size:36"`
	Corrected bool
	Problem   string `gorm:"size:40"`
}

// 更正只记录引用和理由，不能复制信件正文、验证码或提取结果。
type BatchCorrection struct {
	ID         uint      `gorm:"primaryKey"`
	TaskID     uint      `gorm:"index;not null"`
	Task       BatchTask `gorm:"foreignKey:TaskID;constraint:OnDelete:CASCADE;"`
	TargetID   uint      `gorm:"index;not null"`
	ActorID    uint      `gorm:"not null"`
	PreviousID string    `gorm:"size:36"`
	MessageID  string    `gorm:"size:36"`
	Action     string    `gorm:"size:16"`
	Reason     string    `gorm:"size:512"`
	CreatedAt  time.Time
}
