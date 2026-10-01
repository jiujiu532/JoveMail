package models

import "time"

// RemoteMessageTombstone 记录「我的高级」用户主动删过的本站副本。
// 自动同步跳过这些 key；「拉取全部」才无视墓碑再导入。
type RemoteMessageTombstone struct {
	ID                 uint      `gorm:"primaryKey" json:"id"`
	RemoteConnectionID uint      `gorm:"uniqueIndex:idx_remote_tombstone_conn_key,priority:1;not null" json:"remote_connection_id"`
	ProviderMessageKey string    `gorm:"uniqueIndex:idx_remote_tombstone_conn_key,priority:2;size:500;not null" json:"provider_message_key"`
	CreatedAt          time.Time `json:"created_at"`
}

func (RemoteMessageTombstone) TableName() string {
	return "remote_message_tombstones"
}
