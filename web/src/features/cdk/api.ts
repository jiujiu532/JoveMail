import { api, postJSON, type PaginatedResponse } from '../../api';
import type {
  AdminCDKCreatedDTO,
  AdminCDKDTO,
  AdminCDKListParams,
  AdminCDKListResponse,
  AdminCDKPlanOption,
  CDKRedemptionDTO,
  CreateCDKPayload,
} from './types';

export function redeemCDK(code: string) {
  return postJSON<CDKRedemptionDTO>('/api/cdk/redeem', { code });
}

export function listCDKRedemptions(page: number, perPage: number) {
  const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
  return api<PaginatedResponse<CDKRedemptionDTO>>(`/api/cdk/redemptions?${params.toString()}`);
}

export function listAdminCDKPlanOptions(options?: { signal?: AbortSignal }) {
  return api<{ plans: AdminCDKPlanOption[] }>('/api/admin/cdks/plan-options', {
    signal: options?.signal,
  });
}

export function listAdminCDKs(
  params: AdminCDKListParams,
  options?: { signal?: AbortSignal }
) {
  const query = new URLSearchParams({
    page: String(params.page),
    per_page: String(params.per_page),
  });
  if (params.type) query.set('type', params.type);
  if (params.status) query.set('status', params.status);
  if (params.created_from) query.set('created_from', params.created_from);
  if (params.created_before) query.set('created_before', params.created_before);
  if (params.q) query.set('q', params.q);
  if (params.sort) query.set('sort', params.sort);
  if (params.direction) query.set('direction', params.direction);
  return api<AdminCDKListResponse>(`/api/admin/cdks?${query.toString()}`, {
    signal: options?.signal,
  });
}

export function createAdminCDKs(body: CreateCDKPayload) {
  return postJSON<{ items: AdminCDKCreatedDTO[] }>('/api/admin/cdks', body);
}

export function voidAdminCDK(id: number) {
  return postJSON<AdminCDKDTO>(`/api/admin/cdks/${id}/void`, {});
}
