import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { DateRangePicker, createPresetDateRange, type DateRangeValue } from '../../../components/shared';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useText } from '../../../locales';
import { queryKeys } from '../../../lib/queryKeys';
import { navigateViaRouter } from '../../../lib/routerBridge';
import type { DomainCheckRun } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { DashboardOverview } from '../components/DashboardOverview';
import { hasAdminPermission, isSiteRoot } from '../permissions';
import { fetchDomainCheckRuns, fetchDomainCheckSettings } from '../services/adminService';
import { configRisks } from '../utils/adminFormatting';
import {
  useAdminQuotaAlertsQuery,
  useAdminStatsQuery,
  useAdminTimeseriesQuery,
} from '../hooks/useAdminQueries';

export function AdminOverviewPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const sessionUser = useSessionUser();
  const isRoot = isSiteRoot(sessionUser);
  const canViewDomains = hasAdminPermission(sessionUser, 'domains');
  const [dateRange, setDateRange] = useState<DateRangeValue>(() => createPresetDateRange(30));
  const stats = useAdminStatsQuery();
  const timeseries = useAdminTimeseriesQuery(dateRange);
  const quotaAlerts = useAdminQuotaAlertsQuery(1, 8);
  const domainCheckSettings = useQuery({
    queryKey: queryKeys.admin.domainCheckSettings,
    queryFn: ({ signal }) => fetchDomainCheckSettings({ signal }),
    enabled: canViewDomains,
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) => (query.state.data?.last_run?.status === 'running' ? 5000 : false),
  });
  const domainCheckRuns = useQuery({
    queryKey: queryKeys.admin.domainCheckRuns(1, 10),
    queryFn: ({ signal }) => fetchDomainCheckRuns(1, 10, { signal }),
    enabled: canViewDomains,
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) =>
      query.state.data?.runs?.some((run: DomainCheckRun) => run.status === 'running') ? 5000 : false,
  });
  const risks = useMemo(() => (stats.data ? configRisks(stats.data) : []), [stats.data]);
  const runRows = canViewDomains
    ? domainCheckRuns.data?.runs || domainCheckSettings.data?.recent_runs || []
    : [];
  const lastRun = canViewDomains ? domainCheckSettings.data?.last_run : undefined;
  const hasRunningCheck =
    canViewDomains &&
    (runRows.some((run) => run.status === 'running') || lastRun?.status === 'running');
  const quotaAlertsError = quotaAlerts.isError;
  const dnsCheckError = canViewDomains && (domainCheckSettings.isError || domainCheckRuns.isError);
  const isRefreshing =
    stats.isFetching ||
    timeseries.isFetching ||
    quotaAlerts.isFetching ||
    (canViewDomains && (domainCheckSettings.isFetching || domainCheckRuns.isFetching));

  const refreshOverview = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.timeseriesRoot });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.quotaAlertsRoot });
    if (canViewDomains) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckSettings });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckRunsRoot });
    }
    if (isRoot) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.workersRoot });
    }
  };

  return (
    <AdminPageFrame
      title={text.page['admin-overview']}
      description={text.admin.dashboard.desc}
      actions={
        <div className="admin-overview-header-actions">
          <DateRangePicker
            value={dateRange}
            onChange={setDateRange}
            ariaLabel={text.admin.dashboard.rangeAria}
            align="end"
          />
          <button
            type="button"
            className="btn-secondary date-range-paired-btn"
            onClick={refreshOverview}
            disabled={isRefreshing}
            aria-label={text.admin.refresh}
          >
            <RefreshCw size={16} className={isRefreshing ? 'animate-spin' : ''} aria-hidden="true" />
            {text.admin.refresh}
          </button>
        </div>
      }
    >
      <DashboardOverview
        user={sessionUser}
        stats={stats.data}
        risks={risks}
        statsLoading={stats.isLoading}
        statsError={stats.isError}
        onRetryStats={() => stats.refetch()}
        timeseries={timeseries.data}
        timeseriesLoading={timeseries.isLoading}
        timeseriesError={timeseries.isError}
        onRetryTimeseries={() => timeseries.refetch()}
        dateRange={dateRange}
        quotaAlertsTotal={quotaAlertsError ? 0 : (quotaAlerts.data?.total ?? 0)}
        quotaAlertsError={quotaAlertsError}
        hasRunningCheck={dnsCheckError ? false : hasRunningCheck}
        dnsCheckError={dnsCheckError}
        onOpenPath={(path) => navigateViaRouter(path)}
      />
    </AdminPageFrame>
  );
}
