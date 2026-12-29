import { api, postJSON } from '../../api';
import type { PaginatedResponse } from '../../api';
import { requestId as generateRequestId } from '../billing/contracts';
import {
  internalOpenapiClient,
  unwrapInternalApiResult,
  type InternalApiSchema
} from '../../lib/openapiClient';
import type {
  AdminSiteDomainItem,
  DonateDrawResult,
  DonateMe,
  DonateRewardHistoryDetail,
  DonateRewardHistorySummary,
  DonateRewardSettings,
  DonateRewardSettingsUpdateInput,
  DonateLedger,
  DonationOffer,
} from './types';

export function fetchDonateMe() {
  return api<DonateMe>('/api/donate-rewards/me');
}

export function previewDonation(id: number) {
  return api<{ domain_id: number; domain: string; offer: DonationOffer }>(
    `/api/donate-rewards/me?domain_id=${id}`
  );
}

export function donateDomain(id: number, offer: DonationOffer) {
  return postJSON(`/api/domains/${id}/donate`, { offer });
}

export function leavePoolDomain(id: number, ledgerId: number) {
  return postJSON(`/api/domains/${id}/leave-pool`, { ledger_id: ledgerId });
}

export function drawDonateReward(requestId?: string) {
  const id = requestId?.trim() || generateRequestId();
  return postJSON<DonateDrawResult>('/api/donate-rewards/draws', { request_id: id });
}

export function listAdminSiteDomains(params: URLSearchParams) {
  return api<PaginatedResponse<AdminSiteDomainItem>>(
    `/api/admin/site-domains?${params.toString()}`
  );
}

export function kickAdminSiteDomain(id: number) {
  return postJSON(`/api/admin/site-domains/${id}/kick`, {});
}

export async function fetchDonateRewardSettings(): Promise<DonateRewardSettings> {
  return unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
    await internalOpenapiClient.GET('/api/admin/donate-rewards/settings')
  );
}

export async function saveDonateRewardSettings(
  body: DonateRewardSettingsUpdateInput
): Promise<DonateRewardSettings> {
  return unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
    await internalOpenapiClient.PUT('/api/admin/donate-rewards/settings', {
      body
    })
  );
}

export async function listDonateRewardSettingsHistory(): Promise<{
  items: DonateRewardHistorySummary[];
}> {
  return unwrapInternalApiResult<InternalApiSchema<'EnvelopeConfigHistoryList'>>(
    await internalOpenapiClient.GET('/api/admin/donate-rewards/settings/history')
  );
}

export async function getDonateRewardSettingsHistoryVersion(
  version: number
): Promise<DonateRewardHistoryDetail> {
  return unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardHistoryDetail'>>(
    await internalOpenapiClient.GET('/api/admin/donate-rewards/settings/history/{version}', {
      params: { path: { version: String(version) } }
    })
  );
}

export function listAdminDonateLedgers(params: URLSearchParams) {
  return api<PaginatedResponse<DonateLedger>>(
    `/api/admin/donate-rewards/ledgers?${params.toString()}`
  );
}

export function unblockDonateUser(id: number) {
  return postJSON(`/api/admin/donate-rewards/users/${id}/unblock`, {});
}
