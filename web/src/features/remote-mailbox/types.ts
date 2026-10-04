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


/** Outlook password auto-auth bulk job (session management only). */
export type RemoteAutoAuthJobStatus = 'pending' | 'running' | 'completed' | 'stopped' | 'failed' | string;

export type RemoteAutoAuthItem = {
  id: number;
  job_id: number;
  owner_id?: number;
  email: string;
  client_id?: string;
  status: string;
  public_error?: string;
  remote_connection_id?: number | null;
  proxy_url_set?: boolean;
  created_at?: string;
  updated_at?: string;
};

export type RemoteAutoAuthJob = {
  id: number;
  owner_id?: number;
  family?: RemoteFamily | string;
  status: RemoteAutoAuthJobStatus;
  total: number;
  succeeded: number;
  failed: number;
  concurrency: number;
  stop_requested?: boolean;
  started_at?: string;
  finished_at?: string;
  created_at?: string;
  updated_at?: string;
  items?: RemoteAutoAuthItem[];
};

export type CreateRemoteAutoAuthItemInput = {
  email: string;
  mailbox_password: string;
  client_id?: string;
  proxy_url?: string;
};

export type CreateRemoteAutoAuthJobInput = {
  items: CreateRemoteAutoAuthItemInput[];
  concurrency?: number;
};
