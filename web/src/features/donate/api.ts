import { api, postJSON } from '../../api';
import { requestId as generateRequestId } from '../billing/contracts';
import {
  internalOpenapiClient,
  unwrapInternalApiResult,
  type InternalApiSchema
} from '../../lib/openapiClient';
import type {
  AdminDonateLedgersResponse,
  AdminSiteDomainsResponse,
  AppDonationsPageResponse,
  DonateDrawResult,
  DonateMe,
  DonateRewardHistoryDetail,
  DonateRewardHistorySummary,
  DonateRewardSettings,
  DonateRewardSettingsUpdateInput,
  DonateUnblockExecuteResponse,
  DonateUnblockPreviewRequest,
  DonateUnblockPreviewResponse,
  DonationOffer,
} from './types';

export const appDonationsRootKey = ['app-donations'] as const;

export function fetchDonateMe(options?: { signal?: AbortSignal }) {
  return api<DonateMe>(
    '/api/donate-rewards/me',
    options?.signal ? { signal: options.signal } : undefined
  );
}

export function fetchAppDonations(params: URLSearchParams, options?: { signal?: AbortSignal }) {
  const qs = params.toString();
  return api<AppDonationsPageResponse>(
    qs ? `/api/app/donations?${qs}` : '/api/app/donations',
    options?.signal ? { signal: options.signal } : undefined
  );
}

export function previewDonation(id: number, options?: { signal?: AbortSignal }) {
  return api<{ domain_id: number; domain: string; offer: DonationOffer }>(
    `/api/donate-rewards/me?domain_id=${id}`,
    options?.signal ? { signal: options.signal } : undefined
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

export function listAdminSiteDomains(params: URLSearchParams, options?: { signal?: AbortSignal }) {
  return api<AdminSiteDomainsResponse>(
    `/api/admin/site-domains?${params.toString()}`,
    options?.signal ? { signal: options.signal } : undefined
  );
}

export function kickAdminSiteDomain(id: number) {
  return postJSON(`/api/admin/site-domains/${id}/kick`, {});
}

export async function fetchDonateRewardSettings(options?: {
  signal?: AbortSignal;
}): Promise<DonateRewardSettings> {
  return unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
    await internalOpenapiClient.GET(
      '/api/admin/donate-rewards/settings',
      options?.signal ? { signal: options.signal } : undefined
    )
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

export async function listDonateRewardSettingsHistory(options?: {
  signal?: AbortSignal;
}): Promise<{
  items: DonateRewardHistorySummary[];
}> {
  return unwrapInternalApiResult<InternalApiSchema<'EnvelopeConfigHistoryList'>>(
    await internalOpenapiClient.GET(
      '/api/admin/donate-rewards/settings/history',
      options?.signal ? { signal: options.signal } : undefined
    )
  );
}

export async function getDonateRewardSettingsHistoryVersion(
  version: number,
  options?: { signal?: AbortSignal }
): Promise<DonateRewardHistoryDetail> {
  return unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardHistoryDetail'>>(
    await internalOpenapiClient.GET('/api/admin/donate-rewards/settings/history/{version}', {
      params: { path: { version: String(version) } },
      ...(options?.signal ? { signal: options.signal } : {}),
    })
  );
}

export function listAdminDonateLedgers(params: URLSearchParams, options?: { signal?: AbortSignal }) {
  return api<AdminDonateLedgersResponse>(
    `/api/admin/donate-rewards/ledgers?${params.toString()}`,
    options?.signal ? { signal: options.signal } : undefined
  );
}

export function unblockDonateUser(id: number) {
  return postJSON<{
    unblocked: boolean;
    user_id: number;
    released_violations: number;
    exit_limit: number;
  }>(`/api/admin/donate-rewards/users/${id}/unblock`, {});
}

export function previewAdminDonateUnblock(payload: DonateUnblockPreviewRequest) {
  return postJSON<DonateUnblockPreviewResponse>('/api/admin/donate-rewards/unblock-preview', payload);
}

export function executeAdminDonateUnblock(previewToken: string) {
  return postJSON<DonateUnblockExecuteResponse>('/api/admin/donate-rewards/unblock', {
    preview_token: previewToken,
  });
}
