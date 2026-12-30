import { useQueryClient } from '@tanstack/react-query';
import { Activity, ChevronRight, Clock3, Loader2, Play, SearchX, SlidersHorizontal } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
} from '../../../components/shared';
import type {
  DataTableColumn,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { Button } from '../../../components/ui';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { relativeTime } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { DomainCheckRunDialog } from '../components/DomainCheckRunDialog';
import { SeverityPill } from '../components/SeverityPill';
import {
  useDomainCheckRunsQuery,
  useDomainCheckSettingsQuery,
  useRunDomainCheckMutation,
} from '../hooks/useAdminQueries';
import {
  domainCheckDuration,
  domainCheckStatusLabel,
  domainCheckTriggerLabel,
  queryErrorMessage,
} from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

type RunStatusFilter = 'all' | 'running' | 'success' | 'failed' | 'canceled';
type RunTriggerFilter = 'all' | 'manual' | 'schedule';
type RunSortKey = 'started_at' | 'finished_at' | 'failed' | 'total';

type CheckRunFilters = {
  status: RunStatusFilter;
  trigger: RunTriggerFilter;
};

const DEFAULT_CHECK_RUN_FILTERS: CheckRunFilters = {
  status: 'all',
  trigger: 'all',
};

const CHECK_RUN_FILTER_OPTIONS = {
  status: ['all', 'running', 'success', 'failed', 'canceled'] as const,
  trigger: ['all', 'manual', 'schedule'] as const,
};

const CHECK_RUN_SORT_KEYS: readonly RunSortKey[] = ['started_at', 'finished_at', 'failed', 'total'];

const SORT_KEY_TO_COLUMN_KEY: Record<RunSortKey, string> = {
  started_at: 'started-at',
  finished_at: 'duration',
  failed: 'failed',
  total: 'progress',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, RunSortKey> = {
  'started-at': 'started_at',
  failed: 'failed',
  progress: 'total',
  duration: 'finished_at',
};

/** A07 域名巡检记录页（独立工作台，不再常驻策略配置表单；配置已拆分至 A08）。 */
export function AdminDnsPage() {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const navigatePath = useAppStore((state) => state.navigatePath);
  const user = useSessionUser();
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';
  const queryClient = useQueryClient();

  const runButtonRef = useRef<HTMLButtonElement | null>(null);
  const [detailRunId, setDetailRunId] = useState<number | null>(null);

  const dnsRunsUrlState = useTableUrlState<CheckRunFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    pageParam: 'dnsPage',
    pageSizeParam: 'dnsPageSize',
    defaultFilters: DEFAULT_CHECK_RUN_FILTERS,
    filterParams: {
      status: 'runStatus',
      trigger: 'runTrigger',
    },
    filterOptions: CHECK_RUN_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'started_at',
    defaultDirection: 'desc',
    sortOptions: CHECK_RUN_SORT_KEYS,
  });

  const sortKey: RunSortKey = CHECK_RUN_SORT_KEYS.includes(dnsRunsUrlState.sort as RunSortKey)
    ? (dnsRunsUrlState.sort as RunSortKey)
    : 'started_at';

  const domainCheckSettings = useDomainCheckSettingsQuery();
  const domainCheckRuns = useDomainCheckRunsQuery(dnsRunsUrlState.page, dnsRunsUrlState.pageSize, {
    status: dnsRunsUrlState.filters.status,
    trigger: dnsRunsUrlState.filters.trigger,
    createdFrom: dnsRunsUrlState.createdFrom,
    createdBefore: dnsRunsUrlState.createdBefore,
    sort: sortKey,
    direction: dnsRunsUrlState.direction,
    accountScope,
  });

  useEffect(() => {
    if (domainCheckRuns.isFetching || domainCheckRuns.isError || !domainCheckRuns.data) return;
    const lastValidPage = Math.max(1, domainCheckRuns.data.total_pages || 1);
    if (dnsRunsUrlState.page > lastValidPage) {
      dnsRunsUrlState.clampPage(lastValidPage);
    }
  }, [domainCheckRuns.data, domainCheckRuns.isError, domainCheckRuns.isFetching, dnsRunsUrlState]);

  const invalidateDnsQueries = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckSettings });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckRunsRoot });
  };

  const runCheck = useRunDomainCheckMutation({
    onSuccess: (result) => {
      invalidateDnsQueries();
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
      notifySuccess(
        result.reused ? text.admin.dnsCheck.alreadyRunning : text.admin.dnsCheck.started,
        { origin: runButtonRef.current }
      );
    },
    onError: (error) => toast.error(error.message),
  });

  const runsPage = domainCheckRuns.data;
  const runRows = runsPage?.runs ?? runsPage?.items ?? [];
  const lastRun = domainCheckSettings.data?.last_run;
  const hasRunningCheck =
    runRows.some((run) => run.status === 'running') || lastRun?.status === 'running';

  const columns = useMemo<DataTableColumn[]>(
    () => [
      { key: 'started-at', header: text.admin.dnsCheck.colTime, minWidth: '10.5rem', hideable: false, sortable: true },
      { key: 'trigger', header: text.admin.dnsCheck.colTrigger, width: '6.5rem' },
      { key: 'status', header: text.admin.dnsCheck.colStatus, align: 'center', width: '7rem' },
      { key: 'progress', header: text.admin.dnsCheck.colProgress, align: 'center', width: '6rem', sortable: true },
      { key: 'passed', header: text.admin.dnsCheck.colPassed, align: 'right', width: '5rem' },
      { key: 'failed', header: text.admin.dnsCheck.colFailed, align: 'right', width: '5rem', sortable: true },
      { key: 'duration', header: text.admin.dnsCheck.colDuration, align: 'right', width: '6rem', sortable: true },
      { key: 'note', header: isZh ? '备注 / 中断提示' : 'Note', minWidth: '12rem' },
    ],
    [isZh, text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-domain-check-runs',
    mode: 'admin',
    userId: user?.id ?? null,
    columns,
    defaultDensity: 'compact',
  });

  const summary = runsPage?.summary;
  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: isZh ? '总计' : 'Total', value: summary?.total ?? null, tone: 'neutral' },
      { key: 'running', label: isZh ? '巡检中' : 'Running', value: summary?.running ?? null, tone: 'warn' },
      { key: 'success', label: isZh ? '成功' : 'Completed', value: summary?.success ?? null, tone: 'good' },
      { key: 'failed', label: isZh ? '失败' : 'Failed', value: summary?.failed ?? null, tone: 'bad' },
      { key: 'canceled', label: isZh ? '中断' : 'Interrupted', value: summary?.canceled ?? null, tone: 'warn' },
    ],
    [isZh, summary]
  );

  const hasActiveFilters =
    dnsRunsUrlState.filters.status !== 'all' ||
    dnsRunsUrlState.filters.trigger !== 'all' ||
    Boolean(dnsRunsUrlState.timeRange);

  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: dnsRunsUrlState.direction,
    }),
    [dnsRunsUrlState.direction, sortKey]
  );

  const handleSortChange = (next: DataTableSortState) => {
    const mapped = COLUMN_KEY_TO_SORT_KEY[next.key];
    if (!mapped) return;
    dnsRunsUrlState.setSort(mapped, next.direction, { resetPage: true });
  };

  return (
    <AdminPageFrame title={text.page['admin-dns']}>
      <div className="admin-ledger-stack" id="admin-dns-check">
        <DataWorkbenchToolbar
          ariaLabel={text.admin.dnsCheck.title}
          scopeNotice={{
            missingSearchKeyword: dnsRunsUrlState.missingSearchKeyword,
            queryScopeDegraded: dnsRunsUrlState.queryScopeDegraded,
            onConfirmBroadenedScope: dnsRunsUrlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={dnsRunsUrlState.timeRange}
              onChange={(range) => dnsRunsUrlState.setTimeRange(range)}
              ariaLabel={isZh ? '按巡检开始时间筛选' : 'Filter by started time'}
            />
          }
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${dnsRunsUrlState.filters.status !== 'all' ? ' is-active' : ''}`}
                value={dnsRunsUrlState.filters.status}
                ariaLabel={text.admin.dnsCheck.colStatus}
                onChange={(value) => dnsRunsUrlState.setFilter('status', value as RunStatusFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部状态' : 'All statuses' },
                  { value: 'running', label: domainCheckStatusLabel('running') },
                  { value: 'success', label: domainCheckStatusLabel('success') },
                  { value: 'failed', label: domainCheckStatusLabel('failed') },
                  { value: 'canceled', label: domainCheckStatusLabel('canceled') },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${dnsRunsUrlState.filters.trigger !== 'all' ? ' is-active' : ''}`}
                value={dnsRunsUrlState.filters.trigger}
                ariaLabel={text.admin.dnsCheck.colTrigger}
                onChange={(value) => dnsRunsUrlState.setFilter('trigger', value as RunTriggerFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部触发方式' : 'All triggers' },
                  { value: 'manual', label: domainCheckTriggerLabel('manual') },
                  { value: 'schedule', label: domainCheckTriggerLabel('schedule') },
                ]}
              />
            </>
          }
          hasActiveFilters={hasActiveFilters}
          onReset={() => dnsRunsUrlState.resetAll()}
          actions={
            <Button
              size="sm"
              variant="secondary"
              type="button"
              leadingIcon={<SlidersHorizontal size={14} aria-hidden="true" />}
              onClick={() => navigatePath('/admin/domains/inspections/settings')}
            >
              {isZh ? '巡检配置' : 'Check settings'}
            </Button>
          }
          primaryAction={
            <Button
              ref={runButtonRef}
              size="sm"
              variant="primary"
              type="button"
              onClick={() => runCheck.mutate()}
              disabled={runCheck.isPending || hasRunningCheck}
              aria-label={text.admin.dnsCheck.run}
              aria-busy={runCheck.isPending ? 'true' : undefined}
              leadingIcon={
                runCheck.isPending ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Play size={14} aria-hidden="true" />
                )
              }
            >
              {hasRunningCheck ? (isZh ? '巡检运行中' : 'Check running') : text.admin.dnsCheck.run}
            </Button>
          }
          stats={statsItems}
          statsAriaLabel={isZh ? '巡检执行统计' : 'Inspection run summary'}
          statsUnavailable={domainCheckRuns.isError}
          statsExtra={
            domainCheckSettings.data?.next_run_at ? (
              <span className="dwb-stat-pill">
                <Clock3 size={12} aria-hidden="true" />
                <span>{text.admin.dnsCheck.nextRun}</span>
                <strong className="dwb-stat-value">
                  {relativeTime(domainCheckSettings.data.next_run_at)}
                </strong>
              </span>
            ) : null
          }
          refreshing={domainCheckRuns.isFetching && !domainCheckRuns.isLoading}
          viewOptions={
            <DataTableViewOptions
              size="sm"
              columns={columns}
              hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
              onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
              columnOrder={viewPrefs.columnOrder}
              onMoveColumn={viewPrefs.moveColumn}
              columnWidths={viewPrefs.columnWidths}
              onColumnWidthChange={viewPrefs.setColumnWidth}
              density={viewPrefs.density}
              onDensityChange={viewPrefs.setDensity}
              isCustomized={viewPrefs.isCustomized}
              onResetView={viewPrefs.resetView}
              label={text.common.view}
              menuLabel={text.common.toggleColumns}
              resetLabel={text.common.reset}
              emptyLabel={text.common.noToggleColumns}
            />
          }
          onRefresh={invalidateDnsQueries}
          refreshDisabled={domainCheckRuns.isFetching}
          refreshLabel={text.admin.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.dnsCheck.title}
            density={viewPrefs.density}
            emptyLabel={
              hasActiveFilters
                ? isZh
                  ? '当前条件下没有匹配的巡检记录'
                  : 'No matching inspection runs'
                : text.admin.dnsCheck.empty
            }
            emptyTone="neutral"
            emptyIcon={
              hasActiveFilters ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Activity size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveFilters
                ? isZh
                  ? '可调整时间或状态筛选条件后重试。'
                  : 'Adjust time or status filters and try again.'
                : isZh
                  ? '点击右上角「立即检测」或等待定时巡检即可生成记录。'
                  : 'Click "Run now" above or wait for the scheduled check to generate records.'
            }
            emptyAction={
              hasActiveFilters ? (
                <button
                  className="btn-ghost"
                  type="button"
                  onClick={() => dnsRunsUrlState.resetAll()}
                >
                  {workbenchCopy.resetAll}
                </button>
              ) : undefined
            }
            loading={domainCheckRuns.isLoading}
            refreshing={domainCheckRuns.isFetching && !domainCheckRuns.isLoading}
            loadingLabel={text.common.loading}
            error={domainCheckRuns.isError}
            errorLabel={queryErrorMessage(domainCheckRuns.error, text.admin.dnsCheck.empty)}
            retryLabel={text.common.retry}
            onRetry={() => void domainCheckRuns.refetch()}
            retryPending={domainCheckRuns.isFetching}
            columns={columns}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            sortState={tableSortState}
            onSortChange={handleSortChange}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={runRows.map((run) => {
              const interrupted =
                run.error_message === 'domain check interrupted by service restart';
              const note = interrupted
                ? isZh
                  ? '服务重启中断，仅保留已落库结果'
                  : 'Interrupted by service restart; partial results saved'
                : run.error_message || '—';
              return {
                key: run.id,
                cells: [
                  <button
                    key="detail"
                    className="inline-flex items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--accent)_28%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--panel))] px-2 py-1 text-xs font-medium text-[var(--foreground)] transition-colors hover:border-[var(--accent)] hover:bg-[color-mix(in_srgb,var(--accent)_13%,var(--panel))]"
                    type="button"
                    aria-label={`${isZh ? '查看巡检详情' : 'View check details'} #${run.id}`}
                    onClick={() => setDetailRunId(run.id)}
                  >
                    <span className="tabular-nums text-[var(--muted)]">
                      {relativeTime(run.started_at)}
                    </span>
                    <span className="inline-flex items-center gap-0.5 font-semibold text-[var(--accent)]">
                      {isZh ? '详情' : 'Details'}
                      <ChevronRight size={13} aria-hidden="true" />
                    </span>
                  </button>,
                  domainCheckTriggerLabel(run.trigger),
                  <SeverityPill
                    key="status"
                    severity={
                      run.status === 'failed'
                        ? 'critical'
                        : run.status === 'running' || run.status === 'canceled'
                          ? 'warning'
                          : 'ok'
                    }
                  >
                    {domainCheckStatusLabel(run.status)}
                  </SeverityPill>,
                  <span key="progress" className="tabular-nums">
                    {run.checked}/{run.total}
                  </span>,
                  <span key="passed" className="tabular-nums">
                    {run.passed}
                  </span>,
                  <span key="failed" className="tabular-nums">
                    {run.failed}
                  </span>,
                  <span key="duration" className="tabular-nums">
                    {domainCheckDuration(run)}
                  </span>,
                  <span key="note" className="text-xs text-[var(--muted)]">
                    {note}
                  </span>,
                ],
              };
            })}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={runsPage?.page || dnsRunsUrlState.page}
            totalPages={runsPage?.total_pages || 1}
            totalItems={runsPage?.total}
            onPageChange={dnsRunsUrlState.setPage}
            rowsPerPage={dnsRunsUrlState.pageSize}
            rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={dnsRunsUrlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>

      {detailRunId !== null ? (
        <DomainCheckRunDialog
          key={detailRunId}
          runId={detailRunId}
          onClose={() => setDetailRunId(null)}
        />
      ) : null}
    </AdminPageFrame>
  );
}
