import { api, type PaginatedResponse } from '../../../api';
import type { AdminRemoteInventoryItem } from '../../remote-mailbox/remoteMailboxApi';

export type AdminRemoteInventorySummary = {
  total?: number;
  available?: number;
  assigned?: number;
  quarantined?: number;
  disabled?: number;
};

export type AdminRemoteInventorySortKey =
  | 'created_at'
  | 'email'
  | 'inventory_status'
  | 'access_generation'
  | 'id';

export type AdminRemoteInventoryDirection = 'asc' | 'desc';

export type AdminRemoteInventoryListParams = {
  page?: number;
  perPage?: number;
  family?: string;
  pool_id?: number;
  inventory_status?: string;
  user_id?: number;
  created_from?: string;
  created_before?: string;
  q?: string;
  sort?: AdminRemoteInventorySortKey;
  direction?: AdminRemoteInventoryDirection;
};

export type AdminRemoteInventoryListResponse = PaginatedResponse<AdminRemoteInventoryItem> & {
  summary?: AdminRemoteInventorySummary;
};

/** T06 站点库存分页列表查询键，前缀与 ['admin-remote-inventory'] 对齐以复用既有写入失效。 */
export function adminRemoteInventoryT06Key(
  accountScope: string,
  params: AdminRemoteInventoryListParams
) {
  return [
    'admin-remote-inventory',
    't06',
    accountScope,
    params.page ?? 1,
    params.perPage ?? 50,
    params.family ?? '',
    params.pool_id ?? null,
    params.inventory_status ?? '',
    params.user_id ?? null,
    params.created_from ?? '',
    params.created_before ?? '',
    params.q ?? '',
    params.sort ?? 'created_at',
    params.direction ?? 'desc',
  ] as const;
}

/** T06 站点库存分页列表（含服务端全集 summary、时间范围、搜索、排序与 50/200/500 分页）。 */
export function listAdminRemoteInventoryT06(
  params: AdminRemoteInventoryListParams = {},
  options?: { signal?: AbortSignal }
): Promise<AdminRemoteInventoryListResponse> {
  const search = new URLSearchParams();
  if (params.page) search.set('page', String(params.page));
  if (params.perPage) search.set('per_page', String(params.perPage));
  if (params.family) search.set('family', params.family);
  if (params.pool_id) search.set('pool_id', String(params.pool_id));
  if (params.inventory_status) search.set('inventory_status', params.inventory_status);
  if (params.user_id) search.set('user_id', String(params.user_id));
  if (params.created_from) search.set('created_from', params.created_from);
  if (params.created_before) search.set('created_before', params.created_before);
  if (params.q?.trim()) search.set('q', params.q.trim());
  if (params.sort) search.set('sort', params.sort);
  if (params.direction) search.set('direction', params.direction);
  const query = search.toString();
  return api<AdminRemoteInventoryListResponse>(
    `/api/admin/remote-inventory${query ? `?${query}` : ''}`,
    { signal: options?.signal }
  );
}
