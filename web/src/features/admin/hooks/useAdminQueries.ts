import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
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
  type DomainCheckSettingsPayload,
  type DomainHealthFilters
} from '../services/adminService';

type MutationOptions<TData, TVariables> = UseMutationOptions<TData, Error, TVariables>;

export function useAdminStatsQuery() {
  return useQuery({
    queryKey: queryKeys.admin.stats,
    queryFn: fetchAdminStats,
    retry: false,
    staleTime: 30_000
  });
}

export function useAdminTimeseriesQuery(range: DateRangeValue) {
  const cacheKey = `${range.start}..${range.end}`;
  return useQuery({
    queryKey: queryKeys.admin.timeseries(cacheKey),
    queryFn: () => fetchAdminTimeseries(range),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000
  });
}

export function useAdminDomainHealthQuery(filters: DomainHealthFilters, search: string, page: number, perPage: number) {
  return useQuery({
    queryKey: queryKeys.admin.domainHealth(page, perPage, search, filters),
    queryFn: () => fetchAdminDomainHealth(filters, search, page, perPage),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000
  });
}

export function useAdminQuotaAlertsQuery(page: number, perPage: number) {
  return useQuery({
    queryKey: queryKeys.admin.quotaAlerts(page, perPage),
    queryFn: () => fetchAdminQuotaAlerts(page, perPage),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000
  });
}

export function useDomainCheckSettingsQuery() {
  return useQuery({
    queryKey: queryKeys.admin.domainCheckSettings,
    queryFn: fetchDomainCheckSettings,
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) => query.state.data?.last_run?.status === 'running' ? 5000 : false
  });
}

export function useDomainCheckRunsQuery(page: number, perPage: number) {
  return useQuery({
    queryKey: queryKeys.admin.domainCheckRuns(page, perPage),
    queryFn: () => fetchDomainCheckRuns(page, perPage),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) => query.state.data?.runs?.some((run: DomainCheckRun) => run.status === 'running') ? 5000 : false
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
