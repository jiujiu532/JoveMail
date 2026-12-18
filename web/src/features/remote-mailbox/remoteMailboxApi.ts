import {
  api,
  postJSON,
  type AdvancedCatalogItem,
  type AdvancedPurchaseResult,
  type MessageSummary,
  type PaginatedResponse
} from '../../api';
import type { ApiSchema } from '../../lib/openapiClient';
import { currentText } from '../../locales';
import { streamRemoteRefreshJob, type StreamRemoteRefreshJobHandlers } from './refreshJobStream';
import {
  assertRefreshJobFamily,
  filterRefreshJobsByFamily
} from './refreshJobHelpers';
import type {
  BatchImportResult,
  CreateConnectionInput,
  CreateRemoteAutoAuthJobInput,
  CreateRemoteRefreshJobInput,
  RemoteAlias,
  RemoteAutoAuthJob,
  RemoteConnection,
  RemoteConnectionGroup,
  RemoteConnectionTag,
  RemoteFamily,
  RemoteRefreshJob,
  RemoteRefreshLog
} from './types';

export const remoteMailboxKeys = {
  connections: (family: RemoteFamily, filters?: { groupId?: number | null; tagId?: number | null; q?: string }) =>
    ['remote-connections', family, filters?.groupId ?? null, filters?.tagId ?? null, filters?.q ?? ''] as const,
  groups: (family: RemoteFamily) => ['remote-connection-groups', family] as const,
  tags: () => ['remote-connection-tags'] as const,
  messages: (connectionId: number) => ['remote-connection-messages', connectionId] as const,
  message: (connectionId: number, messageId: string) =>
    ['remote-connection-message', connectionId, messageId] as const,
  aliases: (connectionId: number) => ['remote-connection-aliases', connectionId] as const,
  refreshJobs: (family: RemoteFamily) => ['remote-refresh-jobs', family] as const,
  refreshJob: (family: RemoteFamily, jobId: number) => ['remote-refresh-job', family, jobId] as const,
  refreshLogs: (family: RemoteFamily, jobId: number) => ['remote-refresh-logs', family, jobId] as const,
  autoAuthJobs: (family: RemoteFamily) => ['remote-auto-auth-jobs', family] as const,
  autoAuthJob: (family: RemoteFamily, jobId: number) => ['remote-auto-auth-job', family, jobId] as const,
  adminPools: (family: RemoteFamily, page: number) => ['admin-remote-pools', family, page] as const,
  adminInventory: (filters?: { family?: string; page?: number; perPage?: number; pool_id?: number }) =>
    ['admin-remote-inventory', filters?.family ?? '', filters?.page ?? 1, filters?.perPage ?? 20, filters?.pool_id ?? null] as const,
  adminInventoryMessages: (connectionId: number, page?: number) =>
    ['admin-remote-inventory-messages', connectionId, page ?? 1] as const
};

function jsonHeaders(): HeadersInit {
  return { 'Content-Type': 'application/json' };
}

export function listRemoteConnections(
  family: RemoteFamily,
  filters?: { groupId?: number | null; tagId?: number | null; q?: string }
) {
  const params = new URLSearchParams({ family });
  if (filters?.groupId) params.set('group_id', String(filters.groupId));
  if (filters?.tagId) params.set('tag_id', String(filters.tagId));
  if (filters?.q) params.set('q', filters.q);
  return api<RemoteConnection[]>(`/api/remote-connections?${params.toString()}`);
}

export function createRemoteConnection(family: RemoteFamily, body: CreateConnectionInput) {
  return postJSON<RemoteConnection>(`/api/remote-connections?family=${encodeURIComponent(family)}`, body);
}

export function batchImportRemoteConnections(family: RemoteFamily, connections: CreateConnectionInput[]) {
  return postJSON<{ results: BatchImportResult[] }>(
    `/api/remote-connections/batch?family=${encodeURIComponent(family)}`,
    { connections }
  );
}

export function bulkSyncRemoteConnections(family: RemoteFamily, connectionIds: number[]) {
  return postJSON<{ results: Array<{ connection_id: number; status: string; error?: string; imported?: number }> }>(
    `/api/remote-connections/bulk-sync?family=${encodeURIComponent(family)}`,
    { connection_ids: connectionIds }
  );
}

export function bulkDeleteRemoteConnections(family: RemoteFamily, connectionIds: number[]) {
  return postJSON<{ results: Array<{ connection_id: number; status: string; error?: string }> }>(
    `/api/remote-connections/bulk-delete?family=${encodeURIComponent(family)}`,
    { connection_ids: connectionIds }
  );
}

export function verifyRemoteExportPassword(password: string) {
  return postJSON<{ verify_token: string; expires_in: number; expires_at?: string }>(
    '/api/remote-connections/export/verify',
    { login_password: password }
  );
}

/** Session-only plaintext credential export. Returns raw text/plain body (not JSON envelope). */
export async function exportSelectedRemoteConnections(
  family: RemoteFamily,
  ids: number[],
  verifyToken: string
): Promise<string> {
  const response = await fetch(
    `/api/remote-connections/export-selected?family=${encodeURIComponent(family)}`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, verify_token: verifyToken })
    }
  );
  const raw = await response.text();
  if (!response.ok) {
    let message = `${currentText().remoteMailbox.exportFailed} (HTTP ${response.status})`;
    try {
      const envelope = JSON.parse(raw) as { error?: unknown; success?: boolean };
      if (envelope && envelope.error != null) {
        message = String(envelope.error);
      }
    } catch {
      // non-JSON error body
    }
    throw new Error(message);
  }
  return raw;
}

export function listRemoteGroups(family: RemoteFamily) {
  return api<RemoteConnectionGroup[]>(`/api/remote-connection-groups?family=${encodeURIComponent(family)}`);
}

export function createRemoteGroup(family: RemoteFamily, name: string) {
  return postJSON<RemoteConnectionGroup>('/api/remote-connection-groups', { family, name });
}

export function deleteRemoteGroup(id: number) {
  return api<{ ok: boolean }>(`/api/remote-connection-groups/${id}`, { method: 'DELETE' });
}

export function listRemoteTags() {
  return api<RemoteConnectionTag[]>('/api/remote-connection-tags');
}

export function createRemoteTag(name: string, color?: string) {
  return postJSON<RemoteConnectionTag>('/api/remote-connection-tags', { name, color });
}

export function deleteRemoteTag(id: number) {
  return api<{ ok: boolean }>(`/api/remote-connection-tags/${id}`, { method: 'DELETE' });
}

export function patchRemoteConnectionMeta(
  family: RemoteFamily,
  id: number,
  body: {
    display_name?: string;
    note?: string;
    group_id?: number;
    clear_group?: boolean;
    tag_ids?: number[];
    proxy_url?: string;
    clear_proxy?: boolean;
  }
) {
  return api<RemoteConnection>(`/api/remote-connections/${id}?family=${encodeURIComponent(family)}`, {
    method: 'PATCH',
    headers: jsonHeaders(),
    body: JSON.stringify(body)
  });
}

export function deleteRemoteConnection(family: RemoteFamily, id: number) {
  return api<{ ok: boolean }>(`/api/remote-connections/${id}?family=${encodeURIComponent(family)}`, {
    method: 'DELETE'
  });
}

export function syncRemoteConnection(family: RemoteFamily, id: number) {
  return postJSON<ApiSchema<'RemoteSyncResult'>>(`/api/remote-connections/${id}/sync?family=${encodeURIComponent(family)}`, {});
}

export function listRemoteMessages(
  family: RemoteFamily,
  connectionId: number,
  filters?: { q?: string; from?: string; subject?: string; page?: number; perPage?: number },
  signal?: AbortSignal
) {
  const params = new URLSearchParams({ family });
  if (filters?.q) params.set('q', filters.q);
  if (filters?.from) params.set('from', filters.from);
  if (filters?.subject) params.set('subject', filters.subject);
  if (filters?.page) params.set('page', String(filters.page));
  if (filters?.perPage) params.set('per_page', String(filters.perPage));
  return api<MessageSummary[] | { items: MessageSummary[]; page: number; per_page: number; total: number; total_pages: number }>(
    `/api/remote-connections/${connectionId}/messages?${params.toString()}`, { signal }
  );
}

export type LiveRemoteMessage = {
  provider_message_id: string;
  subject: string;
  from_address: string;
  from_name?: string;
  preview: string;
  received_at?: string;
  is_read: boolean;
  folder: string;
  has_attachments: boolean;
  body_html?: string;
  body_text?: string;
  /** Present on live list responses as graph | imap when available. */
  source?: string;
};

export function listRemoteLiveMessages(
  family: RemoteFamily,
  connectionId: number,
  filters?: { folder?: string; q?: string; from?: string; subject?: string; skip?: number; top?: number },
  signal?: AbortSignal
) {
  const params = new URLSearchParams({ family });
  if (filters?.folder) params.set('folder', filters.folder);
  if (filters?.q) params.set('q', filters.q);
  if (filters?.from) params.set('from', filters.from);
  if (filters?.subject) params.set('subject', filters.subject);
  if (filters?.skip != null) params.set('skip', String(filters.skip));
  if (filters?.top != null) params.set('top', String(filters.top));
  return api<{ connection_id: number; folder: string; source: string; messages: LiveRemoteMessage[] }>(
    `/api/remote-connections/${connectionId}/live-messages?${params.toString()}`, { signal }
  );
}

export function bulkMarkRemoteMessagesRead(family: RemoteFamily, connectionId: number, messageIds: string[]) {
  return postJSON<ApiSchema<'RemoteBulkReadResult'>>(
    `/api/remote-connections/${connectionId}/messages/bulk-read?family=${encodeURIComponent(family)}`,
    { message_ids: messageIds }
  );
}

export function getRemoteMessage(family: RemoteFamily, connectionId: number, messageId: string, signal?: AbortSignal) {
  return api<ApiSchema<'RemoteCopyDetail'>>(
    `/api/remote-connections/${connectionId}/messages/${encodeURIComponent(messageId)}?family=${encodeURIComponent(family)}`, { signal }
  );
}

export function markRemoteMessageRead(family: RemoteFamily, connectionId: number, messageId: string) {
  return postJSON<{ id: string; seen: boolean }>(
    `/api/remote-connections/${connectionId}/messages/${encodeURIComponent(messageId)}/read?family=${encodeURIComponent(family)}`,
    {}
  );
}

export function markRemoteLiveMessageRead(family: RemoteFamily, connectionId: number, providerMessageId: string) {
  return postJSON<{ ok?: boolean }>(
    `/api/remote-connections/${connectionId}/live-messages/${encodeURIComponent(providerMessageId)}/read?family=${encodeURIComponent(family)}`,
    {}
  );
}

export type RemoteLiveAttachment = {
  id: string;
  name: string;
  contentType?: string;
  content_type?: string;
  size: number;
  isInline?: boolean;
  is_inline?: boolean;
};

export function listRemoteLiveAttachments(family: RemoteFamily, connectionId: number, providerMessageId: string, signal?: AbortSignal) {
  return api<{ attachments?: RemoteLiveAttachment[]; items?: RemoteLiveAttachment[] } | RemoteLiveAttachment[]>(
    `/api/remote-connections/${connectionId}/live-messages/${encodeURIComponent(providerMessageId)}/attachments?family=${encodeURIComponent(family)}`, { signal }
  );
}

export function remoteLiveAttachmentUrl(
  family: RemoteFamily,
  connectionId: number,
  providerMessageId: string,
  attachmentId: string
) {
  return `/api/remote-connections/${connectionId}/live-messages/${encodeURIComponent(providerMessageId)}/attachments/${encodeURIComponent(attachmentId)}?family=${encodeURIComponent(family)}`;
}

export function remoteLiveRawUrl(family: RemoteFamily, connectionId: number, providerMessageId: string) {
  return `/api/remote-connections/${connectionId}/live-messages/${encodeURIComponent(providerMessageId)}/raw?family=${encodeURIComponent(family)}`;
}

export function remoteMessageRawUrl(family: RemoteFamily, connectionId: number, messageId: string) {
  return `/api/remote-connections/${connectionId}/messages/${encodeURIComponent(messageId)}/raw?family=${encodeURIComponent(family)}`;
}

export function remoteMessageAttachmentUrl(
  family: RemoteFamily,
  connectionId: number,
  messageId: string,
  attachmentId: string
) {
  return `/api/remote-connections/${connectionId}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}?family=${encodeURIComponent(family)}`;
}

export function remoteMessageAttachmentsZipUrl(family: RemoteFamily, connectionId: number, messageId: string) {
  return `/api/remote-connections/${connectionId}/messages/${encodeURIComponent(messageId)}/attachments/download-all?family=${encodeURIComponent(family)}`;
}

export function deleteRemoteMessage(family: RemoteFamily, connectionId: number, messageId: string) {
  return api<{ ok: boolean }>(
    `/api/remote-connections/${connectionId}/messages/${encodeURIComponent(messageId)}?family=${encodeURIComponent(family)}`,
    { method: 'DELETE' }
  );
}

// 租金由服务端按会员计算，缺价、零价或缺少固定租期均不能确认。
export function validRentalQuote(row: AdvancedCatalogItem) {
  return [row.unit_cents, row.amount_cents, row.lease_hours].every((value) => Number.isSafeInteger(value) && value > 0) &&
    Number.isSafeInteger(row.discount_bps) && row.discount_bps >= 0 && row.discount_bps < 10_000 &&
    row.amount_cents <= row.unit_cents && (row.discount_bps > 0 || row.amount_cents === row.unit_cents);
}

export type AdvancedPurchase = {
  family: 'outlook';
  count: number;
  terms_version: string;
  request_id: string;
  expected_cents: number;
  expected_hours: number;
};

export function purchaseAdvancedCatalog({ family, count, terms_version, request_id, expected_cents, expected_hours }: AdvancedPurchase) {
  // 仅提交类型、数量和本次确认依据，不允许指定地址、号池或历史租约。
  return postJSON<AdvancedPurchaseResult>('/api/advanced-catalog/purchase', {
    family, count, terms_version, request_id, expected_cents, expected_hours
  });
}

export type PullAllRemoteMessagesResult = ApiSchema<'RemotePullAllResult'>;

export function pullAllRemoteMessages(family: RemoteFamily, connectionId: number) {
  return postJSON<PullAllRemoteMessagesResult>(
    `/api/remote-connections/${connectionId}/pull-all?family=${encodeURIComponent(family)}`,
    {}
  );
}

export type AdminRemotePool = {
  id: number;
  family: string;
  name: string;
  enabled: boolean;
};

export function listAdminRemotePools(family: RemoteFamily, page: number) {
  const params = new URLSearchParams({ family, page: String(page), per_page: '20' });
  return api<PaginatedResponse<AdminRemotePool>>(`/api/admin/remote-pools?${params}`);
}

export function createAdminRemotePool(family: 'outlook', name: string) {
  return postJSON<AdminRemotePool>('/api/admin/remote-pools', { family, name, enabled: true });
}

export type AdminRemoteInventoryItem = {
  id: number;
  pool_id: number;
  family: string;
  provider_kind: string;
  address: string;
  display_name?: string;
  status: string;
  inventory_status: string;
  access_mode: string;
  access_generation: number;
  has_secret: boolean;
  last_sync_at?: string | null;
  last_error?: string;
  assignee_user_id?: number | null;
  assignment_id?: number | null;
  assignment_status?: string;
  assigned_at?: string | null;
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
};

export function listAdminRemoteInventory(filters?: {
  family?: string;
  pool_id?: number;
  inventory_status?: string;
  user_id?: number;
  page?: number;
  perPage?: number;
}) {
  const params = new URLSearchParams();
  if (filters?.family) params.set('family', filters.family);
  if (filters?.pool_id) params.set('pool_id', String(filters.pool_id));
  if (filters?.inventory_status) params.set('inventory_status', filters.inventory_status);
  if (filters?.user_id) params.set('user_id', String(filters.user_id));
  if (filters?.page) params.set('page', String(filters.page));
  if (filters?.perPage) params.set('per_page', String(filters.perPage));
  const query = params.toString();
  return api<PaginatedResponse<AdminRemoteInventoryItem>>(
    `/api/admin/remote-inventory${query ? `?${query}` : ''}`
  );
}

export type InventoryAction = 'return' | 'revoke' | 'release';

export function updateAdminRemoteInventory(
  row: Pick<AdminRemoteInventoryItem, 'id' | 'access_generation'>,
  action: InventoryAction
) {
  const body = { access_generation: row.access_generation };
  return postJSON<AdminRemoteInventoryItem>(`/api/admin/remote-inventory/${row.id}/${action}`, body);
}

export function listAdminRemoteInventoryMessages(
  connectionId: number,
  filters?: { page?: number; perPage?: number }
) {
  const params = new URLSearchParams();
  if (filters?.page) params.set('page', String(filters.page));
  if (filters?.perPage) params.set('per_page', String(filters.perPage));
  const query = params.toString();
  return api<PaginatedResponse<MessageSummary> | MessageSummary[]>(
    `/api/admin/remote-inventory/${connectionId}/messages${query ? `?${query}` : ''}`
  );
}

export function deleteAdminRemoteInventoryMessage(
  connectionId: number,
  messageId: string,
  body: { delete_provider: boolean }
) {
  return api<{ freed: boolean }>(
    `/api/admin/remote-inventory/${connectionId}/messages/${encodeURIComponent(messageId)}`,
    {
      method: 'DELETE',
      headers: jsonHeaders(),
      body: JSON.stringify(body)
    }
  );
}

export function listRemoteAliases(family: RemoteFamily, connectionId: number) {
  return api<RemoteAlias[]>(
    `/api/remote-connections/${connectionId}/aliases?family=${encodeURIComponent(family)}`
  );
}

export function replaceRemoteAliases(family: RemoteFamily, connectionId: number, aliases: string[]) {
  return api<RemoteAlias[]>(
    `/api/remote-connections/${connectionId}/aliases?family=${encodeURIComponent(family)}`,
    {
      method: 'PUT',
      headers: jsonHeaders(),
      body: JSON.stringify({ aliases })
    }
  );
}

export function updateRemoteCredentials(
  family: RemoteFamily,
  connectionId: number,
  body: { client_id: string; refresh_token: string; scopes?: string; resource?: string }
) {
  return postJSON<RemoteConnection>(
    `/api/remote-connections/${connectionId}/credentials?family=${encodeURIComponent(family)}`,
    body
  );
}

/** Always send family so the job is scoped to the active Gmail/Outlook console. */
export function createRemoteRefreshJob(input: CreateRemoteRefreshJobInput) {
  const body: CreateRemoteRefreshJobInput = {
    family: input.family,
    only_failed: Boolean(input.only_failed),
    concurrency: input.concurrency
  };
  // 显式选择为空时也要交给服务端校验，不能改写为全量刷新。
  if (input.connection_ids !== undefined) {
    body.connection_ids = input.connection_ids;
  }
  return postJSON<RemoteRefreshJob>('/api/remote-connections/refresh-jobs', body).then((job) => {
    const matched = assertRefreshJobFamily(job, input.family);
    if (!matched) {
      throw new Error('refresh job family mismatch');
    }
    return matched;
  });
}

function familyQuery(family: RemoteFamily, extra?: Record<string, string | number | undefined | null>) {
  const params = new URLSearchParams({ family });
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined || value === null || value === '') continue;
      params.set(key, String(value));
    }
  }
  return params;
}

/** List is server-filtered by family before limit; still client-filter for cache safety. */
export function listRemoteRefreshJobs(family: RemoteFamily, limit = 20) {
  const params = familyQuery(family, { limit: limit > 0 ? limit : undefined });
  return api<RemoteRefreshJob[]>(`/api/remote-connections/refresh-jobs?${params.toString()}`).then((rows) =>
    filterRefreshJobsByFamily(rows, family)
  );
}

export function getRemoteRefreshJob(family: RemoteFamily, jobId: number) {
  const params = familyQuery(family);
  return api<RemoteRefreshJob>(`/api/remote-connections/refresh-jobs/${jobId}?${params.toString()}`).then(
    (job) => {
      const matched = assertRefreshJobFamily(job, family);
      if (!matched) {
        throw new Error('refresh job not found');
      }
      return matched;
    }
  );
}

export function stopRemoteRefreshJob(family: RemoteFamily, jobId: number) {
  const params = familyQuery(family);
  return postJSON<{ ok: boolean; stop_requested: boolean }>(
    `/api/remote-connections/refresh-jobs/${jobId}/stop?${params.toString()}`,
    {}
  );
}

export function listRemoteRefreshLogs(
  family: RemoteFamily,
  filters?: { jobId?: number; status?: string; limit?: number; beforeId?: number },
  signal?: AbortSignal
) {
  const params = familyQuery(family, {
    job_id: filters?.jobId,
    status: filters?.status,
    before_id: filters?.beforeId,
    limit: filters?.limit
  });
  return api<RemoteRefreshLog[]>(`/api/remote-connections/refresh-logs?${params.toString()}`, { signal });
}

export function subscribeRemoteRefreshJobStream(
  family: RemoteFamily,
  jobId: number,
  handlers: StreamRemoteRefreshJobHandlers,
  options?: { signal?: AbortSignal }
) {
  return streamRemoteRefreshJob(family, jobId, handlers, options);
}



/** Outlook-only password auto-auth queue (session management). */
export function createRemoteAutoAuthJob(input: CreateRemoteAutoAuthJobInput) {
  return postJSON<RemoteAutoAuthJob>(
    '/api/remote-connections/auto-auth-jobs?family=outlook',
    input
  );
}

export function listRemoteAutoAuthJobs(limit = 20) {
  const params = familyQuery('outlook', { limit: limit > 0 ? limit : undefined });
  return api<RemoteAutoAuthJob[]>(`/api/remote-connections/auto-auth-jobs?${params.toString()}`);
}

export function getRemoteAutoAuthJob(jobId: number) {
  const params = familyQuery('outlook');
  return api<RemoteAutoAuthJob>(
    `/api/remote-connections/auto-auth-jobs/${jobId}?${params.toString()}`
  );
}

export function stopRemoteAutoAuthJob(jobId: number) {
  const params = familyQuery('outlook');
  return postJSON<{ ok: boolean; stop_requested: boolean }>(
    `/api/remote-connections/auto-auth-jobs/${jobId}/stop?${params.toString()}`,
    {}
  );
}

export { streamRemoteRefreshJob } from './refreshJobStream';
export type { StreamRemoteRefreshJobHandlers } from './refreshJobStream';
export {
  assertRefreshJobFamily,
  filterRefreshJobsByFamily,
  isRefreshJobActive,
  isRefreshJobStoppable,
  refreshJobProgress,
  refreshJobStatusLabel,
  refreshLogStatusLabel
} from './refreshJobHelpers';
