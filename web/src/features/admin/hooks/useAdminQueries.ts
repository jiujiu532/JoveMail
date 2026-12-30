import { useMutation, useQuery } from '@tanstack/react-query';
import type { UseMutationOptions } from '@tanstack/react-query';
import type {
  AdminDomainHealth,
  DomainCheckRun,
  DomainCheckSettings
} from '../../../types';
import { queryKeys } from '../../../lib/queryKeys';
import type { DateRangeValue } from '../../../components/shared';
import {
  deleteAdminDomain,
  fetchAdminDomainHealth,
  fetchAdminQuotaAlerts,
  fetchAdminStats,
  fetchAdminTimeseries,
  fetchDomainCheckRuns,
  fetchDomainCheckSettings,
  recheckDomain,
  runDomainCheck,
  saveDomainCheckSettings,
  updateDomainMode,
  type DomainCheckRunsQueryOptions,
  type DomainCheckSettingsPayload,
  type DomainHealthFilters,
  type DomainHealthQueryOptions
} from '../services/adminService';

type MutationOptions<TData, TVariables> = UseMutationOptions<TData, Error, TVariables>;

export function useAdminStatsQuery() {
  return useQuery({
    queryKey: queryKeys.admin.stats,
    queryFn: ({ signal }) => fetchAdminStats(signal),
    retry: false,
    staleTime: 30_000
  });
}

export function useAdminTimeseriesQuery(range: DateRangeValue) {
  const cacheKey = `${range.start}..${range.end}`;
  return useQuery({
    queryKey: queryKeys.admin.timeseries(cacheKey),
    queryFn: ({ signal }) => fetchAdminTimeseries(range, signal),
    retry: false,
    staleTime: 30_000
  });
}

export function useAdminDomainHealthQuery(
  filters: DomainHealthFilters,
  search: string,
  page: number,
  perPage: number,
  options?: Pick<DomainHealthQueryOptions, 'sort' | 'direction'> & { accountScope?: string }
) {
  const sort = options?.sort ?? 'severity';
  const direction = options?.direction ?? 'desc';
  const accountScope = options?.accountScope ?? 'default';
  return useQuery({
    queryKey: [
      ...queryKeys.admin.domainHealth(page, perPage, search, filters),
      sort,
      direction,
      accountScope,
    ],
    queryFn: ({ signal }) =>
      fetchAdminDomainHealth(filters, search, page, perPage, { sort, direction, signal }),
    retry: false,
    staleTime: 30_000
  });
}

export function useAdminQuotaAlertsQuery(page: number, perPage: number) {
  return useQuery({
    queryKey: queryKeys.admin.quotaAlerts(page, perPage),
    queryFn: ({ signal }) => fetchAdminQuotaAlerts(page, perPage, { signal }),
    retry: false,
    staleTime: 30_000
  });
}

export function useDomainCheckSettingsQuery() {
  return useQuery({
    queryKey: queryKeys.admin.domainCheckSettings,
    queryFn: ({ signal }) => fetchDomainCheckSettings({ signal }),
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) => query.state.data?.last_run?.status === 'running' ? 5000 : false
  });
}

export function useDomainCheckRunsQuery(
  page: number,
  perPage: number,
  options?: Omit<DomainCheckRunsQueryOptions, 'signal'> & { accountScope?: string }
) {
  const status = options?.status ?? 'all';
  const trigger = options?.trigger ?? 'all';
  const createdFrom = options?.createdFrom ?? '';
  const createdBefore = options?.createdBefore ?? '';
  const sort = options?.sort ?? 'started_at';
  const direction = options?.direction ?? 'desc';
  const accountScope = options?.accountScope ?? 'default';
  return useQuery({
    queryKey: [
      ...queryKeys.admin.domainCheckRuns(page, perPage),
      status,
      trigger,
      createdFrom,
      createdBefore,
      sort,
      direction,
      accountScope,
    ],
    queryFn: ({ signal }) =>
      fetchDomainCheckRuns(page, perPage, {
        status,
        trigger,
        createdFrom,
        createdBefore,
        sort,
        direction,
        signal,
      }),
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) =>
      query.state.data?.runs?.some((run: DomainCheckRun) => run.status === 'running') ? 5000 : false
  });
}

export function useSaveDomainCheckSettingsMutation(options?: MutationOptions<DomainCheckSettings, DomainCheckSettingsPayload>) {
  return useMutation({
    mutationFn: saveDomainCheckSettings,
    ...options
  });
}

export function useRunDomainCheckMutation(options?: MutationOptions<{ run: DomainCheckRun; reused: boolean }, void>) {
  return useMutation({
    mutationFn: runDomainCheck,
    ...options
  });
}


export function useRecheckDomainMutation(options?: MutationOptions<unknown, AdminDomainHealth>) {
  return useMutation({
    mutationFn: recheckDomain,
    ...options
  });
}

export function useUpdateDomainModeMutation(options?: MutationOptions<unknown, { domain: AdminDomainHealth; mode: AdminDomainHealth['mode'] }>) {
  return useMutation({
    mutationFn: ({ domain, mode }) => updateDomainMode(domain, mode),
    ...options
  });
}

export function useDeleteAdminDomainMutation(options?: MutationOptions<void, AdminDomainHealth>) {
  return useMutation({
    mutationFn: deleteAdminDomain,
    ...options
  });
}
