import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ChevronRight, ListChecks, Plus, SearchX } from 'lucide-react';
import {
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  EmptyState,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
  type DataTableColumn,
  type DataTableRow,
  type DataTableSortState,
  type DataWorkbenchStatItem,
} from '../components/shared';
import { Badge, Button, PageHeader } from '../components/ui';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { useTableViewPreferences } from '../hooks/useTableViewPreferences';
import {
  appBatchTasksRootKey,
  fetchAppBatchTasks,
  taskKey,
} from '../features/batch-review/api';
import { useBatchReviewCopy } from '../features/batch-review/copy';
import { DraftForm } from '../features/batch-review/DraftForm';
import { openBatchReviewDetail } from '../features/batch-review/returnNavigation';
import { TaskDetail } from '../features/batch-review/TaskDetail';
import type { Mode, Task } from '../features/batch-review/types';
import { useReviewText } from '../features/batch-review/useReviewText';
import { getAppRouterBridge, navigateViaRouter } from '../lib/routerBridge';
import '../styles/admin.css';
import '../styles/automation.css';
import '../styles/data-workspace.css';

type Props = { userId: number; initialEmails?: string[] };
type View =
  | { type: 'list' }
  | { type: 'new'; emails: string[] }
  | { type: 'task'; id: number; created?: boolean };

type StatusFilter = 'all' | Task['status'];
type ModeFilter = 'all' | Mode;
type SortKey = 'created_at' | 'updated_at' | 'status' | 'id';

type BatchTaskFilters = {
  status: StatusFilter;
  mode: ModeFilter;
};

const DEFAULT_FILTERS: BatchTaskFilters = {
  status: 'all',
  mode: 'all',
};

const FILTER_OPTIONS = {
  status: ['all', 'draft', 'partial', 'running', 'checking', 'completed', 'stopped'] as const,
  mode: ['all', 'precise', 'quick'] as const,
};

const SORT_KEYS: readonly SortKey[] = ['created_at', 'updated_at', 'status', 'id'];

const COLUMN_TO_SORT: Record<string, SortKey> = {
  status: 'status',
  created: 'created_at',
};

const SORT_TO_COLUMN: Record<SortKey, string> = {
  created_at: 'created',
  updated_at: 'created',
  status: 'status',
  id: 'created',
};

export function BatchReviewPage(props: Props) {
  return <Workspace key={props.userId} {...props} />;
}

function Workspace({ userId, initialEmails }: Props) {
  const { t, title } = useReviewText();
  const client = useQueryClient();
  const [view, setView] = useState<View>(() =>
    initialEmails?.length ? { type: 'new', emails: initialEmails } : { type: 'list' }
  );
  const back = () => setView({ type: 'list' });
  const handleOpen = (next: View) => {
    // 挂在 TanStack Router 宿主下时直接走标准对象子页 D01/D02，保留列表历史条目与脱敏查询条件；未挂路由器时保持本地视图回退兼容既有单测
    if (getAppRouterBridge()) {
      if (next.type === 'new') {
        navigateViaRouter('/app/batch-review/new');
        return;
      }
      if (next.type === 'task') {
        openBatchReviewDetail(userId, next.id);
        return;
      }
    }
    setView(next);
  };
  return (
    <div className="grid min-w-0 content-start gap-4 text-sm [overflow-wrap:anywhere]">
      <PageHeader
        title={title}
        hint={t(
          '使用已建的域名邮箱逐址核对。离页后任务继续，可随时回来查看。',
          'Review existing domain mailboxes address by address. Tasks continue when you leave.'
        )}
      />
      {view.type === 'list' && <TaskList userId={userId} onOpen={handleOpen} />}
      {view.type === 'new' && (
        <DraftForm
          userId={userId}
          initialEmails={view.emails}
          onBack={back}
          onCreated={(task) => {
            client.setQueryData(taskKey(userId, task.id), task);
            void client.invalidateQueries({ queryKey: appBatchTasksRootKey(userId) });
            setView({ type: 'task', id: task.id, created: true });
          }}
        />
      )}
      {view.type === 'task' && (
        <TaskDetail
          key={view.id}
          userId={userId}
          id={view.id}
          created={view.created}
          onBack={back}
          onReuse={(emails) => setView({ type: 'new', emails })}
        />
      )}
    </div>
  );
}

function taskStatusVariant(status: string) {
  if (status === 'completed') return 'success' as const;
  if (status === 'running' || status === 'checking') return 'default' as const;
  if (status === 'stopped') return 'warning' as const;
  return 'secondary' as const;
}

function TaskList({ userId, onOpen }: { userId: number; onOpen: (view: View) => void }) {
  const { t, common, status, modeLabel, date, loadFailed } = useReviewText();
  const { copy } = useBatchReviewCopy();
  const workbenchCopy = useWorkbenchCopy();
  const [resetVersion, setResetVersion] = useState(0);

  const urlState = useTableUrlState<BatchTaskFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_FILTERS,
    filterOptions: FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: SORT_KEYS,
  });

  const sortKey: SortKey = SORT_KEYS.includes(urlState.sort as SortKey)
    ? (urlState.sort as SortKey)
    : 'created_at';

  const list = useQuery({
    queryKey: [
      ...appBatchTasksRootKey(userId),
      urlState.filters.status,
      urlState.filters.mode,
      urlState.search,
      urlState.createdFrom,
      urlState.createdBefore,
      sortKey,
      urlState.direction,
      urlState.page,
      urlState.pageSize,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(urlState.page),
        per_page: String(urlState.pageSize),
        sort: sortKey,
        direction: urlState.direction,
      });
      if (urlState.filters.status !== 'all') params.set('status', urlState.filters.status);
      if (urlState.filters.mode !== 'all') params.set('mode', urlState.filters.mode);
      if (urlState.search.trim()) params.set('q', urlState.search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return fetchAppBatchTasks(params, signal);
    },
    refetchOnMount: 'always',
    retry: false,
    gcTime: 0,
  });

  useEffect(() => {
    if (list.isFetching || list.isError || !list.data) return;
    const lastValidPage = Math.max(1, list.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [list.data, list.isError, list.isFetching, urlState]);

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'task',
        header: copy.colTask,
        viewLabel: copy.colTask,
        minWidth: '15rem',
        hideable: false,
        mobileTitle: true,
      },
      {
        key: 'mode',
        header: copy.colMode,
        viewLabel: copy.colMode,
        width: '8.5rem',
        mobileSubtitle: true,
      },
      {
        key: 'status',
        header: copy.colStatus,
        viewLabel: copy.colStatus,
        sortLabel: copy.colStatus,
        width: '9.5rem',
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'progress',
        header: copy.colProgress,
        viewLabel: copy.colProgress,
        minWidth: '12rem',
        mobilePriority: 1,
      },
      {
        key: 'created',
        header: copy.colCreated,
        viewLabel: copy.colCreated,
        sortLabel: copy.colCreated,
        minWidth: '10.5rem',
        sortable: true,
        mobilePriority: 2,
      },
      {
        key: 'actions',
        role: 'actions',
        header: copy.colActions,
        viewLabel: copy.colActions,
        align: 'right',
        width: '7rem',
        hideable: false,
      },
    ],
    [copy]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'app-batch-tasks',
    mode: 'workspace',
    userId,
    columns,
  });

  const hasActiveFilters =
    urlState.filters.status !== 'all' ||
    urlState.filters.mode !== 'all' ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    setResetVersion((v) => v + 1);
    urlState.resetAll({ keepPageSize: true });
  };

  const sortState: DataTableSortState = {
    key: SORT_TO_COLUMN[sortKey] ?? 'created',
    direction: urlState.direction,
  };

  const handleTableSortChange = (next: DataTableSortState) => {
    const mapped = COLUMN_TO_SORT[next.key];
    if (!mapped) return;
    urlState.setSort(mapped, next.direction, { resetPage: true });
  };

  const summary = list.data?.summary;
  const statsUnavailable = list.isLoading || list.isError;
  const inProgressCount =
    summary != null ? summary.running + summary.checking + summary.partial : undefined;

  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: copy.statAllTasks, value: summary?.total, tone: 'neutral' },
      { key: 'in_progress', label: copy.statInProgress, value: inProgressCount, tone: 'warn' },
      { key: 'completed', label: copy.statCompleted, value: summary?.completed, tone: 'good' },
      { key: 'draft', label: copy.statDraft, value: summary?.draft, tone: 'primary' },
      { key: 'stopped', label: copy.statStopped, value: summary?.stopped, tone: 'neutral' },
    ],
    [copy, inProgressCount, summary]
  );

  const tasks = useMemo(() => list.data?.items ?? [], [list.data?.items]);
  const totalPages = Math.max(1, list.data?.total_pages ?? 1);
  const totalItems = list.data?.total;

  const rows = useMemo<DataTableRow[]>(
    () =>
      tasks.map((task) => {
        const progressPct =
          task.total > 0 ? Math.min(100, Math.round((task.confirmed / task.total) * 100)) : 0;
        return {
          key: task.id,
          cells: [
            <button
              type="button"
              className="batch-task-row !w-full !justify-start !bg-transparent !p-0 text-left"
              aria-label={`${t('打开任务', 'Open task')} #${task.id}`}
              onClick={() => onOpen({ type: 'task', id: task.id })}
            >
              <span className="flex flex-wrap items-center gap-1.5">
                <strong className="font-semibold text-[var(--foreground)]">
                  {task.name}{' '}
                  <span className="font-mono text-xs font-normal text-[var(--muted)]">
                    #{task.id}
                  </span>
                </strong>
              </span>
            </button>,
            <span className="text-xs text-[var(--muted)]">{modeLabel(task.mode)}</span>,
            <Badge size="sm" variant={taskStatusVariant(task.status)}>
              {status[task.status]}
            </Badge>,
            <span className="inline-flex flex-wrap items-center gap-2 text-xs tabular-nums text-[var(--foreground)]">
              <span className="batch-row-progress" aria-hidden="true">
                <span
                  className="batch-row-progress-fill block"
                  style={{ width: `${progressPct}%` }}
                />
              </span>
              <span>
                {status.confirmed} {task.confirmed} / {task.total}
              </span>
              {task.pending > 0 ? (
                <span className="text-[var(--muted)]">
                  {status.pending} {task.pending}
                </span>
              ) : null}
            </span>,
            <span className="font-mono text-xs tabular-nums text-[var(--muted)]">
              {date(task.created_at)}
            </span>,
            <Button
              type="button"
              size="sm"
              variant="ghost"
              trailingIcon={<ChevronRight size={14} aria-hidden="true" />}
              onClick={() => onOpen({ type: 'task', id: task.id })}
            >
              {copy.openAction}
            </Button>,
          ],
        };
      }),
    [copy.openAction, date, modeLabel, onOpen, status, t, tasks]
  );

  return (
    <>
      <DataWorkbenchToolbar
        ariaLabel={copy.listToolbarAria}
        scopeNotice={
          urlState.missingSearchKeyword || urlState.queryScopeDegraded
            ? {
                missingSearchKeyword: urlState.missingSearchKeyword,
                queryScopeDegraded: urlState.queryScopeDegraded,
                onConfirmBroadenedScope: urlState.confirmBroadenedScope,
              }
            : undefined
        }
        timeRange={
          <DateTimeRangePicker
            value={urlState.timeRange}
            onChange={(range) => urlState.setTimeRange(range)}
          />
        }
        search={{
          value: urlState.search,
          onSubmit: (keyword) => urlState.setSearch(keyword),
          resetVersion,
          placeholder: copy.listSearchPlaceholder,
          ariaLabel: copy.listSearchAria,
        }}
        filters={
          <>
            <SelectDropdown
              size="sm"
              className={
                urlState.filters.status !== 'all'
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={urlState.filters.status}
              ariaLabel={copy.listStatusFilterAria}
              onChange={(next) => urlState.setFilter('status', next as StatusFilter)}
              options={[...copy.listStatusOptions]}
            />
            <SelectDropdown
              size="sm"
              className={
                urlState.filters.mode !== 'all'
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={urlState.filters.mode}
              ariaLabel={copy.listModeFilterAria}
              onChange={(next) => urlState.setFilter('mode', next as ModeFilter)}
              options={[...copy.listModeOptions]}
            />
          </>
        }
        hasActiveFilters={hasActiveFilters}
        onReset={handleResetAll}
        primaryAction={
          <Button
            variant="primary"
            size="sm"
            leadingIcon={<Plus size={15} />}
            onClick={() => onOpen({ type: 'new', emails: [] })}
          >
            {t('新建任务', 'New task')}
          </Button>
        }
        stats={statsItems}
        statsAriaLabel={t('任务概览统计', 'Task summary')}
        statsUnavailable={statsUnavailable}
        refreshing={list.isFetching && !list.isLoading}
        sortControl={
          <div className="inline-flex items-center gap-1">
            <SelectDropdown
              size="sm"
              align="end"
              value={sortKey}
              ariaLabel={copy.listSortAria}
              onChange={(next) => urlState.setSort(next, urlState.direction, { resetPage: true })}
              options={[...copy.listSortOptions]}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={
                urlState.direction === 'asc' ? copy.sortDirectionAsc : copy.sortDirectionDesc
              }
              title={urlState.direction === 'asc' ? copy.sortDirectionAsc : copy.sortDirectionDesc}
              onClick={() =>
                urlState.setSort(sortKey, urlState.direction === 'asc' ? 'desc' : 'asc', {
                  resetPage: true,
                })
              }
            >
              {urlState.direction === 'asc' ? (
                <ArrowUp size={13} aria-hidden="true" />
              ) : (
                <ArrowDown size={13} aria-hidden="true" />
              )}
            </Button>
          </div>
        }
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
            label={common.view}
            menuLabel={common.toggleColumns}
            resetLabel={workbenchCopy.resetDefaultView}
          />
        }
        onRefresh={() => void list.refetch()}
        refreshDisabled={list.isFetching}
      />

      <section className="domain-table-card">
        {list.isError ? (
          <EmptyState
            tone="error"
            label={loadFailed}
            action={
              <Button size="sm" variant="secondary" onClick={() => void list.refetch()}>
                {common.retry}
              </Button>
            }
          />
        ) : (
          <DataTable
            ariaLabel={copy.listTableAria}
            columns={columns}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            density={viewPrefs.density}
            sortState={sortState}
            onSortChange={handleTableSortChange}
            loading={list.isLoading}
            loadingLabel={common.loading}
            rows={rows}
            emptyIcon={
              hasActiveFilters ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <ListChecks size={18} strokeWidth={1.65} />
              )
            }
            emptyLabel={
              hasActiveFilters
                ? t('没有符合筛选条件的核对任务', 'No matching review tasks')
                : t('还没有核对任务', 'No tasks yet')
            }
            emptyDescription={
              hasActiveFilters
                ? t(
                    '尝试调整时间范围、搜索关键词、状态或模式筛选条件。',
                    'Try adjusting the time range, search query, status, or mode filters.'
                  )
                : t(
                    '批量监听一批域名邮箱是否按时收到目标邮件，自动核对结果并支持人工复核与任务专用只读 API。',
                    'Monitor a batch of domain mailboxes for expected emails, auto-verify results, and support manual review plus task-scoped read-only API access.'
                  )
            }
            emptyAction={
              hasActiveFilters ? (
                <Button size="sm" variant="secondary" onClick={handleResetAll}>
                  {common.reset}
                </Button>
              ) : undefined
            }
          />
        )}
      </section>

      <div className="domain-table-pager">
        <PaginationControls
          page={urlState.page}
          totalPages={totalPages}
          totalItems={list.isError || list.isLoading ? undefined : totalItems}
          rowsPerPage={urlState.pageSize}
          rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
          rowsPerPageLabel={common.rowsPerPage}
          disabled={list.isError || list.isLoading}
          onPageChange={(nextPage) => urlState.setPage(nextPage)}
          onRowsPerPageChange={(nextSize) => urlState.setPageSize(nextSize)}
        />
      </div>
    </>
  );
}
