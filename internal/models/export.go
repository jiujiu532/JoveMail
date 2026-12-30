package models

import "time"

// 导出任务、文件状态、对象用途与授权依据枚举常量（T16 唯一真源）。
const (
	ExportScopeApp   = "app"
	ExportScopeAdmin = "admin"

	ExportScopeModeMatching = "matching"
	ExportScopeModeSelected = "selected"

	ExportFormatXLSX = "xlsx"
	ExportFormatCSV  = "csv"

	ExportResourceAdminUsers           = "admin_users"
	ExportResourceAdminOrders          = "admin_orders"
	ExportResourceAdminTransactions    = "admin_transactions"
	ExportResourceAdminDonateLedgers   = "admin_donate_ledgers"
	ExportResourceAdminRemoteInventory = "admin_remote_inventory"
	ExportResourceAdminAuditLogs       = "admin_audit_logs"
	ExportResourceAppBatchResults      = "app_batch_results"

	ExportAuthScopeModule       = "module"
	ExportAuthScopeNonRootUsers = "non_root_users"
	ExportAuthScopeBatchTask    = "batch_task"

	ExportParentBatchTask = "batch_task"

	ExportStatusQueued        = "queued"
	ExportStatusClaimed       = "claimed"
	ExportStatusRunning       = "running"
	ExportStatusWaitingWorker = "waiting_worker"
	ExportStatusCompleted     = "completed"
	ExportStatusFailed        = "failed"
	ExportStatusStopped       = "stopped"
	ExportStatusInterrupted   = "interrupted"

	ExportFileStatusNone        = "none"
	ExportFileStatusReady       = "ready"
	ExportFileStatusExpired     = "expired"
	ExportFileStatusRevoked     = "revoked"
	ExportFileStatusUnavailable = "unavailable"

	ExportObjectPurposeSnapshot = "snapshot"
	ExportObjectPurposeArtifact = "artifact"
	ExportObjectPurposeTemp     = "temp"

	ExportObjectStateWriting       = "writing"
	ExportObjectStateActive        = "active"
	ExportObjectStatePendingDelete = "pending_delete"
	ExportObjectStateDeleted       = "deleted"

	ExportReasonPermissionRevoked     = "EXPORT_PERMISSION_REVOKED"
	ExportReasonScopeRevoked          = "EXPORT_SCOPE_REVOKED"
	ExportReasonParentDeleted         = "EXPORT_PARENT_DELETED"
	ExportReasonGenerationInterrupted = "EXPORT_GENERATION_INTERRUPTED"
	ExportReasonSnapshotCorrupted     = "EXPORT_SNAPSHOT_CORRUPTED"
	ExportReasonGenerationFailed      = "EXPORT_GENERATION_FAILED"
	ExportReasonFileExpired           = "EXPORT_FILE_EXPIRED"
)

// UserPermissionRevocation 按 (user_id, permission) 记录管理员单模块或导出权限的撤权代次。
// 撤销后即便立刻重新授予相同权限，revocation_gen 已单调递增，历史导出任务绝不复活。
type UserPermissionRevocation struct {
	UserID        uint      `gorm:"primaryKey;autoIncrement:false" json:"user_id"`
	Permission    string    `gorm:"primaryKey;size:64" json:"permission"`
	RevocationGen int64     `gorm:"not null;default:0" json:"revocation_gen"`
	RevokedAt     time.Time `gorm:"not null" json:"revoked_at"`
	UpdatedAt     time.Time `gorm:"not null" json:"updated_at"`
}

// ExportJob 记录后台快照导出任务与成品文件生命周期（任务终态与文件到期严格分离）。
type ExportJob struct {
	ID                           uint       `gorm:"primaryKey" json:"id"`
	Scope                        string     `gorm:"size:16;index;not null" json:"scope"` // app|admin
	InitiatorID                  uint       `gorm:"index;not null" json:"initiator_id"`
	Dataset                      string     `gorm:"size:64;index;not null" json:"dataset"`
	RequiredModule               string     `gorm:"size:64;not null;default:''" json:"required_module,omitempty"`
	RequestID                    string     `gorm:"size:128;not null" json:"request_id"`
	RequestFingerprint           string     `gorm:"size:64;not null" json:"-"`
	AcceptedAt                   time.Time  `gorm:"index;not null" json:"accepted_at"`
	QueuedAt                     time.Time  `gorm:"not null" json:"queued_at"`
	ScopeMode                    string     `gorm:"size:16;not null" json:"scope_mode"` // matching|selected
	Format                       string     `gorm:"size:16;not null" json:"format"`     // xlsx|csv
	ProjectionVersion            int        `gorm:"not null;default:1" json:"projection_version"`
	ColumnsJSON                  string     `gorm:"type:text;not null" json:"-"`
	RowCount                     int64      `gorm:"not null;default:0" json:"row_count"`
	WrittenRows                  int64      `gorm:"not null;default:0" json:"written_rows"`
	AcceptedModuleRevocationGen  int64      `gorm:"not null;default:0" json:"-"`
	AcceptedExportsRevocationGen int64      `gorm:"not null;default:0" json:"-"`
	InitiatorWasRoot             bool       `gorm:"not null;default:false" json:"-"`
	ParentResourceType           string     `gorm:"size:32;not null;default:''" json:"-"`
	ParentResourceID             *uint      `gorm:"index" json:"-"`
	AuthScopeKind                string     `gorm:"size:32;not null;default:module" json:"-"`
	Status                       string     `gorm:"size:32;index;not null;default:queued" json:"status"`
	GenerationStarted            bool       `gorm:"not null;default:false" json:"-"`
	StopRequested                bool       `gorm:"not null;default:false" json:"stop_requested"`
	ReasonCode                   string     `gorm:"size:80;not null;default:''" json:"reason_code,omitempty"`
	Revision                     int64      `gorm:"not null;default:1" json:"revision"`
	LeaseOwner                   string     `gorm:"size:128;not null;default:''" json:"-"`
	LeaseFence                   int64      `gorm:"not null;default:0" json:"-"`
	LeaseExpiresAt               *time.Time `gorm:"index" json:"-"`
	AvailableAt                  *time.Time `gorm:"index" json:"-"`
	StartedAt                    *time.Time `json:"started_at,omitempty"`
	FinishedAt                   *time.Time `json:"finished_at,omitempty"`
	SnapshotObjectID             *uint      `gorm:"index" json:"-"`
	ArtifactObjectID             *uint      `gorm:"index" json:"-"`
	FileStatus                   string     `gorm:"size:32;index;not null;default:none" json:"file_status"`
	ArtifactFilename             string     `gorm:"size:180;not null;default:''" json:"artifact_filename,omitempty"`
	ArtifactSizeBytes            int64      `gorm:"not null;default:0" json:"artifact_size_bytes"`
	ArtifactSHA256               string     `gorm:"size:64;not null;default:''" json:"-"`
	RetentionHours               int        `gorm:"not null;default:0" json:"retention_hours"`
	ExpiresAt                    *time.Time `gorm:"index" json:"expires_at,omitempty"`
	CompletionNotifiedAt         *time.Time `json:"-"`
	CreatedAt                    time.Time  `json:"created_at"`
	UpdatedAt                    time.Time  `json:"updated_at"`
}

// ExportJobScopeTarget 保存非 Root 管理员导出 admin_users 时的最小去重目标用户 ID 集合，
// 供发布与下载持续核对是否有目标升为管理员或站长，不依赖快照行正文。
type ExportJobScopeTarget struct {
	JobID    uint `gorm:"primaryKey;autoIncrement:false" json:"job_id"`
	TargetID uint `gorm:"primaryKey;autoIncrement:false" json:"target_id"`
}

// ExportObject 登记私有存储中的导出快照与成品文件引用，严禁向前端或日志暴露内部 object_key。
type ExportObject struct {
	ID           uint       `gorm:"primaryKey" json:"id"`
	ObjectKey    string     `gorm:"size:255;uniqueIndex;not null" json:"-"`
	Purpose      string     `gorm:"size:24;index;not null" json:"purpose"` // snapshot|artifact|temp
	JobID        *uint      `gorm:"index" json:"job_id,omitempty"`
	WriteGen     int64      `gorm:"not null;default:1" json:"-"`
	SizeBytes    int64      `gorm:"not null;default:0" json:"size_bytes"`
	SHA256       string     `gorm:"size:64;not null;default:''" json:"-"`
	ChunkCount   int        `gorm:"not null;default:0" json:"chunk_count"`
	ManifestJSON string     `gorm:"type:text;not null;default:''" json:"-"`
	State        string     `gorm:"size:24;index;not null;default:writing" json:"state"` // writing|active|pending_delete|deleted
	DeleteAfter  *time.Time `gorm:"index" json:"-"`
	LastError    string     `gorm:"size:200;not null;default:''" json:"-"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}
