import { api, patchJSON, postJSON, type PaginatedResponse } from '../../../api';
import type { DateRangeValue } from '../../../components/shared';
import type {
  AdminDomainHealth,
  AdminDomainHealthPage,
  AdminQuotaAlert,
  AdminStats,
  DomainCheckRun,
  DomainCheckRunsPage,
  DomainCheckSettings,
  TimeseriesStats
} from '../../../types';

export const DOMAIN_HEALTH_PAGE_SIZE_OPTIONS = [50, 200, 500] as const;
export const DOMAIN_HEALTH_MODE_OPTIONS = ['all', 'public', 'private'] as const;
export const DOMAIN_HEALTH_STATUS_OPTIONS = ['all', 'active', 'inactive'] as const;
export const DOMAIN_HEALTH_MX_OPTIONS = ['all', 'verified', 'failed', 'wildcard_failed', 'unchecked', 'stale'] as const;
export const DOMAIN_HEALTH_SEVERITY_OPTIONS = ['all', 'critical', 'warning', 'ok'] as const;
export const DOMAIN_HEALTH_SORT_OPTIONS = ['severity', 'domain', 'last_check', 'mailbox_count', 'expires_at', 'id'] as const;
export const ADMIN_TIMESERIES_RANGE_OPTIONS = [7, 30, 90] as const;

export type AdminTimeseriesRange = (typeof ADMIN_TIMESERIES_RANGE_OPTIONS)[number];
export type AdminTimeseriesRangeValue = `${AdminTimeseriesRange}`;

export type DomainHealthFilters = {
  mode: string;
  status: string;
  mx: string;
  severity: string;
};

export type DomainCheckSettingsPayload = {
  expected_version: number;
  enabled: boolean;
  interval_minutes: number;
  timeout_ms: number;
  max_concurrency: number;
  resolvers: string[];
  check_inactive: boolean;
  failure_threshold: number;
  recovery_threshold: number;
};

export const DEFAULT_DOMAIN_HEALTH_FILTERS: DomainHealthFilters = {
  mode: 'all',
  status: 'all',
  mx: 'all',
  severity: 'all'
};

export function fetchAdminStats(signal?: AbortSignal) {
  return signal ? api<AdminStats>('/api/admin/stats', { signal }) : api<AdminStats>('/api/admin/stats');
}

export function fetchAdminTimeseries(range: DateRangeValue | AdminTimeseriesRangeValue, signal?: AbortSignal) {
  const path =
    typeof range === 'string'
      ? `/api/admin/stats/timeseries?days=${range}`
      : `/api/admin/stats/timeseries?${new URLSearchParams({
          start: range.start,
          end: range.end
        }).toString()}`;
  return signal ? api<TimeseriesStats>(path, { signal }) : api<TimeseriesStats>(path);
}

export type DomainHealthQueryOptions = {
  sort?: string;
  direction?: 'asc' | 'desc';
  signal?: AbortSignal;
};

export function fetchAdminDomainHealth(
  filters: DomainHealthFilters,
  search: string,
  page: number,
  perPage: number,
  options?: DomainHealthQueryOptions
) {
  const path = `/api/admin/domain-health?${buildDomainHealthQuery(filters, search, page, perPage, options)}`;
  return options?.signal
    ? api<AdminDomainHealthPage>(path, { signal: options.signal })
    : api<AdminDomainHealthPage>(path);
}

export type AdminQuotaAlertsSummary = {
  total?: number;
  critical?: number;
  warning?: number;
  user?: number;
  api_key?: number;
};

export type AdminQuotaAlertsResponse = PaginatedResponse<AdminQuotaAlert> & {
  summary?: AdminQuotaAlertsSummary;
  eligible_counts?: Record<string, number>;
};

export type AdminQuotaAlertsQueryOptions = {
  q?: string;
  severity?: 'all' | 'critical' | 'warning' | (string & {});
  kind?: 'all' | 'user' | 'api_key' | (string & {});
  sort?: 'severity' | 'usage' | 'last-used' | 'target' | (string & {});
  direction?: 'asc' | 'desc';
  signal?: AbortSignal;
};

export function buildAdminQuotaAlertsQuery(
  page: number,
  perPage: number,
  options?: Omit<AdminQuotaAlertsQueryOptions, 'signal'>
) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage)
  });
  const q = options?.q?.trim();
  if (q) params.set('q', q);
  if (options?.severity && options.severity !== 'all') params.set('severity', options.severity);
  if (options?.kind && options.kind !== 'all') params.set('kind', options.kind);
  if (options?.sort) params.set('sort', options.sort);
  if (options?.direction) params.set('direction', options.direction);
  return params.toString();
}

export function fetchAdminQuotaAlerts(
  page: number,
  perPage: number,
  options?: AdminQuotaAlertsQueryOptions
) {
  const path = `/api/admin/quota-alerts?${buildAdminQuotaAlertsQuery(page, perPage, options)}`;
  return options?.signal
    ? api<AdminQuotaAlertsResponse>(path, { signal: options.signal })
    : api<AdminQuotaAlertsResponse>(path);
}

export function fetchDomainCheckSettings(options?: { signal?: AbortSignal }) {
  return api<DomainCheckSettings>(
    '/api/admin/domain-check-settings',
    options?.signal ? { signal: options.signal } : undefined
  );
}

export type DomainCheckRunsQueryOptions = {
  status?: string;
  trigger?: string;
  createdFrom?: string;
  createdBefore?: string;
  sort?: string;
  direction?: 'asc' | 'desc';
  signal?: AbortSignal;
};

export function fetchDomainCheckRuns(
  page: number,
  perPage: number,
  options?: DomainCheckRunsQueryOptions
) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage),
  });
  if (options?.status && options.status !== 'all') params.set('status', options.status);
  if (options?.trigger && options.trigger !== 'all') params.set('trigger', options.trigger);
  if (options?.createdFrom) params.set('created_from', options.createdFrom);
  if (options?.createdBefore) params.set('created_before', options.createdBefore);
  if (options?.sort) params.set('sort', options.sort);
  if (options?.direction) params.set('direction', options.direction);
  const path = `/api/admin/domain-check-runs?${params.toString()}`;
  return options?.signal
    ? api<DomainCheckRunsPage>(path, { signal: options.signal })
    : api<DomainCheckRunsPage>(path);
}

export function saveDomainCheckSettings(payload: DomainCheckSettingsPayload) {
  return patchJSON<DomainCheckSettings>('/api/admin/domain-check-settings', payload);
}

export function runDomainCheck() {
  return postJSON<{ run: DomainCheckRun; reused: boolean }>('/api/admin/domain-check-runs', {});
}


export function recheckDomain(domain: AdminDomainHealth) {
  return postJSON(`/api/admin/domains/${domain.id}/check-mx`, {});
}

export function updateDomainMode(domain: AdminDomainHealth, mode: AdminDomainHealth['mode']) {
  return patchJSON(`/api/admin/domains/${domain.id}`, { mode });
}

export async function deleteAdminDomain(domain: AdminDomainHealth) {
  await api(`/api/admin/domains/${domain.id}`, { method: 'DELETE' });
}

export function buildDomainHealthQuery(
  filters: DomainHealthFilters,
  search: string,
  page: number,
  perPage: number,
  options?: Pick<DomainHealthQueryOptions, 'sort' | 'direction'>
) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage)
  });
  if (search.trim()) params.set('q', search.trim());
  if (filters.mode !== 'all') params.set('mode', filters.mode);
  if (filters.status !== 'all') params.set('status', filters.status);
  if (filters.mx !== 'all') params.set('mx', filters.mx);
  if (filters.severity !== 'all') params.set('severity', filters.severity);
  if (options?.sort) params.set('sort', options.sort);
  if (options?.direction) params.set('direction', options.direction);
  return params.toString();
}
