import type { HelpBlock } from '../../lib/automationHelp';
import type { MessageDetail, MessageSummary } from '../../api';

export type RemoteFamily = 'gmail' | 'outlook';

export type ProviderKind = 'gmail_imap' | 'generic_imap' | 'microsoft_graph' | 'microsoft_imap';

export type RemoteConnectionTag = {
  id: number;
  owner_id: number;
  name: string;
  color?: string;
};

export type RemoteConnectionGroup = {
  id: number;
  owner_id: number;
  family: RemoteFamily;
  name: string;
  sort_order: number;
};

export type RemoteConnection = {
  id: number;
  owner_id?: number;
  access_mode?: 'self_bound' | 'pool' | string;
  provider_kind: string;
  address: string;
  display_name?: string;
  note?: string;
  group_id?: number | null;
  status: string;
  secret_kind?: string;
  scopes_json?: string;
  client_id?: string;
  resource?: string;
  last_sync_at?: string;
  last_error?: string;
  has_secret?: boolean;
  proxy_url_set?: boolean;
  proxy_url_display?: string;
  tags?: RemoteConnectionTag[];
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
};

export type BatchImportResult = {
  index: number;
  address: string;
  status: string;
  error?: string;
  connection?: RemoteConnection;
};

export type RemoteAlias = {
  id: number;
  remote_connection_id: number;
  owner_id: number;
  normalized_address: string;
  created_at?: string;
  updated_at?: string;
};

export type ProviderOption = {
  value: ProviderKind;
  advanced?: boolean;
};

export type LocalizedProviderOption = ProviderOption & {
  label: string;
  hint: string;
};

export type FamilyConfig = {
  family: RemoteFamily;
  providers: ProviderOption[];
  defaultProvider: ProviderKind;
  addressPlaceholder: string;
  supportsCredentialsUpdate: boolean;
};

export type LocalizedFamily = Omit<FamilyConfig, 'providers'> & {
  pageTitle: string;
  pageDescription: string;
  emptyLabel: string;
  providers: LocalizedProviderOption[];
  secretLabel: (providerKind: string) => string;
  help: HelpBlock;
};

export type CreateConnectionInput = {
  provider_kind: string;
  address: string;
  display_name?: string;
  note?: string;
  group_id?: number;
  tag_ids?: number[];
  secret: string;
  secret_kind?: string;
  scopes?: string;
  client_id?: string;
  resource?: string;
  /** Write-only outbound proxy URL template; may include {mail}. */
  proxy_url?: string;
};

export type RemoteMessageSummary = MessageSummary;
export type RemoteMessageDetail = MessageDetail;

/** Bulk fleet refresh job (backend RemoteRefreshJob). */
export type RemoteRefreshJobStatus =
  | 'queued'
  | 'waiting_worker'
  | 'pending'
  | 'running'
  | 'completed'
  | 'stopped'
  | 'failed'
  | string;

export type RemoteRefreshJob = {
  id: number;
  owner_id?: number;
  family?: RemoteFamily | string;
  request_id?: string;
  status: RemoteRefreshJobStatus;
  total: number;
  succeeded: number;
  failed: number;
  skipped?: number;
  unknown?: number;
  has_persisted_items?: boolean;
  revision?: number;
  reason_code?: string;
  concurrency: number;
  stop_requested?: boolean;
  started_at?: string;
  finished_at?: string;
  created_at?: string;
  updated_at?: string;
};

/** Per-connection attempt inside a refresh job (sanitized public error only). */
export type RemoteRefreshLog = {
  id: number;
  job_id: number;
  owner_id?: number;
  connection_id: number;
  address: string;
  status: string;
  imported: number;
  error?: string;
  source?: string;
  created_at?: string;
};

export type CreateRemoteRefreshJobInput = {
  family: RemoteFamily;
  connection_ids?: number[];
  preview_token?: string;
  only_failed?: boolean;
  concurrency?: number;
  request_id?: string;
};

export type CreateRemoteRefreshJobResponse = {
  job: RemoteRefreshJob;
  idempotent?: boolean;
};

export type ExternalRefreshPreviewRequest = {
  scope_mode: 'matching' | 'selected';
  connection_ids?: number[];
  family?: string;
  group_id?: number | null;
  ungrouped?: boolean;
  tag_id?: number | null;
  status?: string;
  only_failed?: boolean;
  q?: string;
  created_from?: string;
  created_before?: string;
};

export type ExternalRefreshPreviewGroup = {
  family: RemoteFamily;
  eligible_count: number;
  connection_ids: number[];
  exceeds_single_batch: boolean;
  target_hash?: string;
};

export type ExternalAccountsRefreshPreviewGroup = ExternalRefreshPreviewGroup;

export type ExternalRefreshPreviewResponse = {
  scope_mode: 'matching' | 'selected';
  total_matched: number;
  eligible_count: number;
  rejected_count: number;
  cross_page_execution_supported: boolean;
  max_batch_size: number;
  preview_token?: string;
  groups: ExternalRefreshPreviewGroup[];
};

export type ExternalAccountsRefreshPreview = ExternalRefreshPreviewResponse;

export type RemoteRefreshStreamEvent =
  | { event: 'job'; data: RemoteRefreshJob }
  | { event: 'log'; data: RemoteRefreshLog }
  | { event: 'done'; data: RemoteRefreshJob };

/** 后台批量导入任务状态与单行日志状态（与后端 RemoteImportJob / RemoteImportLog 对齐）。 */
export type RemoteImportJobStatus = 'pending' | 'running' | 'completed' | 'stopped' | 'failed' | string;

export type RemoteImportLogStatus =
  | 'created'
  | 'skipped'
  | 'rejected_invalid'
  | 'degraded'
  | 'storage_exhausted'
  | 'quota_exceeded'
  | 'error'
  | string;

export type RemoteImportJob = {
  id: number;
  owner_id?: number;
  family: RemoteFamily | string;
  status: RemoteImportJobStatus;
  verify_live: boolean;
  total: number;
  processed: number;
  created: number;
  skipped: number;
  rejected: number;
  degraded: number;
  failed: number;
  storage_stopped: number;
  concurrency: number;
  stop_requested?: boolean;
  started_at?: string;
  finished_at?: string;
  created_at?: string;
  updated_at?: string;
};

export type RemoteImportLog = {
  id: number;
  job_id: number;
  owner_id?: number;
  line: number;
  address: string;
  status: RemoteImportLogStatus;
  connection_id?: number;
  imported_messages: number;
  error?: string;
  created_at?: string;
};

export type CreateRemoteImportJobItem = CreateConnectionInput & { line?: number };

export type CreateRemoteImportJobInput = {
  family: RemoteFamily;
  verify_live: boolean;
  group_id?: number;
  tag_ids?: number[];
  note?: string;
  concurrency?: number;
  connections: CreateRemoteImportJobItem[];
};

export type RemoteImportJobStreamEvent =
  | { event: 'job'; data: RemoteImportJob }
  | { event: 'log'; data: RemoteImportLog }
  | { event: 'done'; data: RemoteImportJob };

export type BulkMetaRemoteConnectionsInput = {
  connection_ids: number[];
  group_id?: number;
  clear_group?: boolean;
  tag_mode?: 'keep' | 'add' | 'replace' | 'remove';
  tag_ids?: number[];
};

export type BulkMetaRemoteConnectionResult = {
  connection_id: number;
  status: string;
  error?: string;
};

export const HEALTHY_STATUSES = new Set(['healthy', 'ok', 'ready', 'synced']);
export const REAUTH_STATUSES = new Set(['reauthorization_required', 'reauth_required']);
export const REFRESH_JOB_ACTIVE_STATUSES = new Set(['queued', 'waiting_worker', 'pending', 'running']);
export const REFRESH_JOB_STOPPABLE_STATUSES = new Set(['queued', 'waiting_worker', 'pending', 'running']);
export const IMPORT_JOB_ACTIVE_STATUSES = new Set(['pending', 'running']);
export const IMPORT_JOB_STOPPABLE_STATUSES = new Set(['running']);
