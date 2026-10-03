import { api, postJSON, type PaginatedResponse } from '../../api';
import type { AdminCDKCreatedDTO, AdminCDKDTO, CDKRedemptionDTO, CreateCDKPayload } from './types';

export function redeemCDK(code: string) {
  return postJSON<CDKRedemptionDTO>('/api/cdk/redeem', { code });
}

export function listCDKRedemptions(page: number, perPage: number) {
  const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
  return api<PaginatedResponse<CDKRedemptionDTO>>(`/api/cdk/redemptions?${params.toString()}`);
}

export function listAdminCDKs(page: number, perPage: number, type = '', status = '') {
  const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
  if (type) params.set('type', type);
  if (status) params.set('status', status);
  return api<PaginatedResponse<AdminCDKDTO>>(`/api/admin/cdks?${params.toString()}`);
}

export function createAdminCDKs(body: CreateCDKPayload) {
  return postJSON<{ items: AdminCDKCreatedDTO[] }>('/api/admin/cdks', body);
}

export function voidAdminCDK(id: number) {
  return postJSON<AdminCDKDTO>(`/api/admin/cdks/${id}/void`, {});
}
