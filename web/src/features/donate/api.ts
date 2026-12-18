import { api, postJSON } from '../../api';
import type { PaginatedResponse } from '../../api';
import type {
  AdminSiteDomainItem,
  DonateDrawResult,
  DonateMe,
  DonateRewardSettings,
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

export function drawDonateReward() {
  return postJSON<DonateDrawResult>('/api/donate-rewards/draws', {});
}

export function listAdminSiteDomains(params: URLSearchParams) {
  return api<PaginatedResponse<AdminSiteDomainItem>>(
    `/api/admin/site-domains?${params.toString()}`
  );
}

export function kickAdminSiteDomain(id: number) {
  return postJSON(`/api/admin/site-domains/${id}/kick`, {});
}

export function fetchDonateRewardSettings() {
  return api<DonateRewardSettings>('/api/admin/donate-rewards/settings');
}

export function saveDonateRewardSettings(body: DonateRewardSettings) {
  return api<DonateRewardSettings>('/api/admin/donate-rewards/settings', {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export function listAdminDonateLedgers(params: URLSearchParams) {
  return api<PaginatedResponse<DonateLedger>>(
    `/api/admin/donate-rewards/ledgers?${params.toString()}`
  );
}

export function unblockDonateUser(id: number) {
  return postJSON(`/api/admin/donate-rewards/users/${id}/unblock`, {});
}
