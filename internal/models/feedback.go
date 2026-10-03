package models

import "time"

const (
	FeedbackStatusOpen   = "open"
	FeedbackStatusClosed = "closed"

	FeedbackAuthorUser  = "user"
	FeedbackAuthorAdmin = "admin"

	NotificationTypeFeedbackNew    = "FEEDBACK_NEW"
	NotificationTypeFeedbackReply  = "FEEDBACK_REPLY"
	NotificationTypeFeedbackClosed = "FEEDBACK_CLOSED"
)

// FeedbackTicket 是一对一工单头，不是公告行。
type FeedbackTicket struct {
	ID             uint       `gorm:"primaryKey" json:"id"`
	UserID         uint       `gorm:"index;not null" json:"user_id"`
	User           User       `gorm:"foreignKey:UserID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	Subject        string     `gorm:"size:200;not null" json:"subject"`
	Status         string     `gorm:"size:20;index;not null;default:open" json:"status"`
	LastMessageAt  *time.Time `json:"last_message_at,omitempty"`
	LastAuthorRole string     `gorm:"size:20;not null;default:user" json:"last_author_role"`
	ClosedAt       *time.Time `json:"closed_at,omitempty"`
	ClosedByID     *uint      `json:"closed_by_id,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
}

func (FeedbackTicket) TableName() string { return "feedback_tickets" }

// FeedbackMessage 是工单线程消息，只追加不改历史。
type FeedbackMessage struct {
	ID         uint           `gorm:"primaryKey" json:"id"`
	TicketID   uint           `gorm:"index;not null" json:"ticket_id"`
	Ticket     FeedbackTicket `gorm:"foreignKey:TicketID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	AuthorID   uint           `gorm:"not null" json:"author_id"`
	AuthorRole string         `gorm:"size:20;not null" json:"author_role"`
	Body       string         `gorm:"type:text;not null" json:"body"`
	CreatedAt  time.Time      `json:"created_at"`
}

func (FeedbackMessage) TableName() string { return "feedback_messages" }
