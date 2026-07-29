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
  label: string;
  hint: string;
  advanced?: boolean;
};

export type FamilyConfig = {
  family: RemoteFamily;
  pageTitle: string;
  pageDescription: string;
  providers: ProviderOption[];
  defaultProvider: ProviderKind;
  secretLabel: (providerKind: string) => string;
  addressPlaceholder: string;
  emptyLabel: string;
  supportsCredentialsUpdate: boolean;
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
export type RemoteRefreshJobStatus = 'pending' | 'running' | 'completed' | 'stopped' | 'failed' | string;

export type RemoteRefreshJob = {
  id: number;
  owner_id?: number;
  family?: RemoteFamily | string;
  status: RemoteRefreshJobStatus;
  total: number;
  succeeded: number;
  failed: number;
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
  only_failed?: boolean;
  concurrency?: number;
};

export type RemoteRefreshStreamEvent =
  | { event: 'job'; data: RemoteRefreshJob }
  | { event: 'log'; data: RemoteRefreshLog }
  | { event: 'done'; data: RemoteRefreshJob };

export const HEALTHY_STATUSES = new Set(['healthy', 'ok', 'ready', 'synced']);
export const REAUTH_STATUSES = new Set(['reauthorization_required', 'reauth_required']);
export const REFRESH_JOB_ACTIVE_STATUSES = new Set(['pending', 'running']);
export const REFRESH_JOB_STOPPABLE_STATUSES = new Set(['running']);
