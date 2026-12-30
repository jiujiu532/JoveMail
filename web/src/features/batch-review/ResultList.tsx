import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, SearchX } from 'lucide-react';
import { toast } from 'sonner';
import {
  BulkActionDock,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
  type DataTableColumn,
  type DataTableRow,
  type DataTableSortState,
  type DataWorkbenchStatItem,
} from '../../components/shared';
import { Badge, Button, Input, Panel } from '../../components/ui';
import { useSessionUser } from '../../hooks/useSessionUser';
import { useTableSelection } from '../../hooks/useTableSelection';
import { useTableUrlState } from '../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../hooks/useTableViewPreferences';
import { getAppRouterBridge } from '../../lib/routerBridge';
import { ExportHistoryDrawer, ExportSplitButton, useTableExport } from '../exports';
import { appBatchTaskItemsRootKey, fetchAppBatchTaskItems } from './api';
import { useBatchReviewCopy } from './copy';
import type { Target, Task } from './types';
import { useReviewText } from './useReviewText';

type Props = {
  userId: number;
  task: Task;
  editable: boolean;
  edits: Record<number, string>;
  disabled: boolean;
  onEdit: (id: number, value: string) => void;
  onReview: (target: Target) => void;
};

type ItemStatusFilter = 'all' | Target['status'];
type ItemCorrectedFilter = 'all' | 'true' | 'false';
type ItemSortKey = 'id' | 'email' | 'status';

type ItemFilters = {
  status: ItemStatusFilter;
  corrected: ItemCorrectedFilter;
  round_id: string;
};

const DEFAULT_ITEM_FILTERS: ItemFilters = {
  status: 'all',
  corrected: 'all',
  round_id: 'all',
};

const ITEM_FILTER_OPTIONS = {
  status: [
    'all',
    'pending',
    'waiting',
    'review',
    'confirmed',
    'missed',
    'incomplete',
    'stopped',
  ] as const,
  corrected: ['all', 'true', 'false'] as const,
};

const ITEM_FILTER_VALIDATORS = {
  round_id: (value: string) => value === 'all' || /^[1-9]\d*$/.test(value),
};

const ITEM_SORT_KEYS: readonly ItemSortKey[] = ['id', 'email', 'status'];

const COLUMN_TO_SORT_KEY: Partial<Record<string, ItemSortKey>> = {
  email: 'email',
  status: 'status',
};

/** D02 个人批量核对结果统一导出白名单映射：严禁导出 expected、邮件正文或操作列。 */
const BATCH_RESULT_EXPORT_COLUMN_MAP: Readonly<Record<string, string | null>> = {
  select: null,
  email: 'email',
  expected: null,
  status: 'status',
  original_status: 'original_status',
  problem: 'problem',
  round_id: 'round_id',
  corrected: 'corrected',
  message_available: 'message_available',
  actions: null,
};

type ResultListQueryState = {
  page: number;
  pageSize: number;
  search: string;
  filters: ItemFilters;
  sort: ItemSortKey;
  direction: 'asc' | 'desc';
  missingSearchKeyword: boolean;
  queryScopeDegraded: boolean;
  scopeActionsPaused: boolean;
  setPage: (next: number) => void;
  setPageSize: (next: number) => void;
  setSearch: (next: string) => void;
  setFilter: <K extends keyof ItemFilters>(key: K, value: ItemFilters[K]) => void;
  setSort: (sort: ItemSortKey, direction: 'asc' | 'desc') => void;
  resetAll: () => void;
  clampPage: (totalPages: number) => void;
  confirmBroadenedScope: () => void;
};

function variant(status: Target['status']) {
  if (status === 'confirmed') return 'success';
  if (status === 'review' || status === 'incomplete') return 'warning';
  return 'secondary';
}

function isDedicatedDetailRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const pathname = getAppRouterBridge()?.history.location.pathname ?? window.location.pathname;
  return /^\/app\/batch-review\/[1-9]\d*$/.test(pathname);
}

export function ResultList(props: Props) {
  if (isDedicatedDetailRoute()) {
    return <UrlSyncedResultList {...props} />;
  }
  return <LocalResultList {...props} />;
}

function UrlSyncedResultList(props: Props) {
  const urlState = useTableUrlState<ItemFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_ITEM_FILTERS,
    filterOptions: ITEM_FILTER_OPTIONS,
    filterValidators: ITEM_FILTER_VALIDATORS,
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'id',
    defaultDirection: 'asc',
    sortOptions: ITEM_SORT_KEYS,
  });

  const sort: ItemSortKey = ITEM_SORT_KEYS.includes(urlState.sort as ItemSortKey)
    ? (urlState.sort as ItemSortKey)
    : 'id';

  const queryState: ResultListQueryState = {
    page: urlState.page,
    pageSize: urlState.pageSize,
    search: urlState.search,
    filters: urlState.filters,
    sort,
    direction: urlState.direction,
    missingSearchKeyword: urlState.missingSearchKeyword,
    queryScopeDegraded: urlState.queryScopeDegraded,
    scopeActionsPaused: urlState.scopeActionsPaused,
    setPage: (next) => urlState.setPage(next),
    setPageSize: (next) => urlState.setPageSize(next),
    setSearch: (next) => urlState.setSearch(next),
    setFilter: (key, value) => urlState.setFilter(key, value),
    setSort: (nextSort, nextDir) => urlState.setSort(nextSort, nextDir, { resetPage: true }),
    resetAll: () => urlState.resetAll({ keepPageSize: true }),
    clampPage: urlState.clampPage,
    confirmBroadenedScope: urlState.confirmBroadenedScope,
  };

  return <ResultListContent {...props} queryState={queryState} />;
}

function LocalResultList(props: Props) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_STANDARD_PAGE_SIZE);
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<ItemFilters>(DEFAULT_ITEM_FILTERS);
  const [sort, setSortKey] = useState<ItemSortKey>('id');
  const [direction, setDirection] = useState<'asc' | 'desc'>('asc');

  const queryState: ResultListQueryState = {
    page,
    pageSize,
    search,
    filters,
    sort,
    direction,
    missingSearchKeyword: false,
    queryScopeDegraded: false,
    scopeActionsPaused: false,
    setPage,
    setPageSize: (next) => {
      setPageSize(next);
      setPage(1);
    },
    setSearch: (next) => {
      setSearch(next);
      setPage(1);
    },
    setFilter: (key, value) => {
      setFilters((prev) => ({ ...prev, [key]: value }));
      setPage(1);
    },
    setSort: (nextSort, nextDir) => {
      setSortKey(nextSort);
      setDirection(nextDir);
      setPage(1);
    },
    resetAll: () => {
      setSearch('');
      setFilters(DEFAULT_ITEM_FILTERS);
      setPage(1);
    },
    clampPage: (totalPages) => {
      const safe = Math.max(1, Math.floor(totalPages || 1));
      setPage((current) => (current > safe ? safe : current));
    },
    confirmBroadenedScope: () => {},
  };

  return <ResultListContent {...props} queryState={queryState} />;
}

function ResultListContent({
  userId,
  task,
  editable,
  edits,
  disabled,
  onEdit,
  onReview,
  queryState,
}: Props & { queryState: ResultListQueryState }) {
  const { t, common, date, status, problems } = useReviewText();
  const { copy } = useBatchReviewCopy();
  const workbenchCopy = useWorkbenchCopy();
  const sessionUser = useSessionUser();
  const canExportResults =
    sessionUser !== undefined ? Boolean(sessionUser && sessionUser.enabled) : userId > 0;
  const [resetVersion, setResetVersion] = useState(0);

  const itemsQuery = useQuery({
    queryKey: [
      ...appBatchTaskItemsRootKey(userId, task.id),
      queryState.filters.status,
      queryState.filters.corrected,
      queryState.filters.round_id,
      queryState.search,
      queryState.sort,
      queryState.direction,
      queryState.page,
      queryState.pageSize,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(queryState.page),
        per_page: String(queryState.pageSize),
        sort: queryState.sort,
        direction: queryState.direction,
      });
      if (queryState.filters.status !== 'all') params.set('status', queryState.filters.status);
      if (queryState.filters.corrected !== 'all') {
        params.set('corrected', queryState.filters.corrected);
      }
      if (queryState.filters.round_id !== 'all') {
        params.set('round_id', queryState.filters.round_id);
      }
      if (queryState.search.trim()) params.set('q', queryState.search.trim());
      return fetchAppBatchTaskItems(task.id, params, signal);
    },
    retry: false,
    gcTime: 0,
  });

  useEffect(() => {
    if (itemsQuery.isFetching || itemsQuery.isError || !itemsQuery.data) return;
    const lastValidPage = Math.max(1, itemsQuery.data.total_pages || 1);
    if (queryState.page > lastValidPage) {
      queryState.clampPage(lastValidPage);
    }
  }, [itemsQuery.data, itemsQuery.isError, itemsQuery.isFetching, queryState]);

  const ended = useMemo(
    () =>
      new Set(
        task.rounds
          ?.filter((round) => round.status === 'completed' || round.status === 'stopped')
          .map(({ id }) => id)
      ),
    [task.rounds]
  );

  const roundOptions = useMemo(() => {
    const options = [{ value: 'all', label: copy.allRounds }];
    for (const round of task.rounds ?? []) {
      options.push({ value: String(round.id), label: copy.roundOption(round.id) });
    }
    return options;
  }, [copy, task.rounds]);

  const hasActiveFilters =
    queryState.filters.status !== 'all' ||
    queryState.filters.corrected !== 'all' ||
    queryState.filters.round_id !== 'all' ||
    Boolean(queryState.search.trim()) ||
    queryState.missingSearchKeyword ||
    queryState.queryScopeDegraded;

  const handleResetAll = () => {
    setResetVersion((v) => v + 1);
    queryState.resetAll();
  };

  const summary = itemsQuery.data?.summary;
  const statsUnavailable = itemsQuery.isLoading || itemsQuery.isError;
  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: copy.statTotalTargets, value: summary?.total, tone: 'neutral' },
      { key: 'confirmed', label: copy.statConfirmed, value: summary?.confirmed, tone: 'good' },
      { key: 'review', label: copy.statReview, value: summary?.review, tone: 'warn' },
      { key: 'pending', label: copy.statPending, value: summary?.pending, tone: 'primary' },
      { key: 'waiting', label: copy.statWaiting, value: summary?.waiting, tone: 'neutral' },
      { key: 'corrected', label: copy.statCorrected, value: summary?.corrected, tone: 'primary' },
    ],
    [copy, summary]
  );

  const items = useMemo(() => itemsQuery.data?.items ?? [], [itemsQuery.data?.items]);
  const totalPages = Math.max(1, itemsQuery.data?.total_pages ?? 1);
  const totalItems = itemsQuery.data?.total;

  const pageItemIds = useMemo(() => items.map((row) => row.id), [items]);
  const selectionScopeKey = [
    `u${userId}`,
    `task${task.id}`,
    queryState.filters.status,
    queryState.filters.corrected,
    queryState.filters.round_id,
    queryState.search.trim(),
    queryState.sort,
    queryState.direction,
    queryState.page,
    queryState.pageSize,
  ].join('|');

  const resolvedMatchingCount = useMemo(() => {
    if (itemsQuery.isError || itemsQuery.isPlaceholderData || !itemsQuery.data) return null;
    return itemsQuery.data.total ?? itemsQuery.data.summary?.total ?? null;
  }, [itemsQuery.data, itemsQuery.isError, itemsQuery.isPlaceholderData]);

  const handleMembersInvalidated = useCallback(
    (clearedCount: number) => {
      toast.info(
        t(
          `当前页核对结果已变化，已清空 ${clearedCount} 条勾选`,
          `Current page results changed — cleared ${clearedCount} selected items`
        )
      );
    },
    [t]
  );

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: resolvedMatchingCount,
    scopeKey: selectionScopeKey,
    loading: itemsQuery.isLoading || itemsQuery.isFetching,
    error: itemsQuery.isError,
    isPlaceholderData: itemsQuery.isPlaceholderData,
    scopeActionsPaused: queryState.scopeActionsPaused,
    onMembersInvalidated: handleMembersInvalidated,
  });

  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selection.somePageSelected;
    }
  }, [selection.somePageSelected]);

  const selectionInputsDisabled =
    items.length === 0 ||
    itemsQuery.isLoading ||
    itemsQuery.isFetching ||
    itemsQuery.isPlaceholderData ||
    itemsQuery.isError ||
    queryState.scopeActionsPaused;

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'select',
        header: (
          <input
            ref={selectAllRef}
            type="checkbox"
            checked={selection.allPageSelected}
            disabled={selectionInputsDisabled}
            aria-label={
              selection.allPageSelected
                ? workbenchCopy.deselectCurrentPage
                : workbenchCopy.selectCurrentPage
            }
            onChange={() => selection.toggleAllOnPage()}
          />
        ),
        align: 'center',
        width: '2.5rem',
        hideable: false,
        lockedOrder: true,
        mobileHidden: true,
      },
      {
        key: 'email',
        header: t('目标地址', 'Address'),
        minWidth: '12rem',
        sortable: true,
        mobileTitle: true,
      },
      {
        key: 'expected',
        header: t('预期值', 'Expected'),
        minWidth: '9.5rem',
      },
      {
        key: 'status',
        header: t('状态', 'Status'),
        width: '7.5rem',
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'original_status',
        header: t('原结论', 'Original'),
        width: '7.5rem',
      },
      {
        key: 'problem',
        header: t('说明', 'Issue'),
        minWidth: '8rem',
      },
      {
        key: 'round_id',
        header: t('轮次', 'Round'),
        width: '5.5rem',
      },
      {
        key: 'corrected',
        header: t('更正', 'Corrected'),
        width: '5.5rem',
      },
      {
        key: 'message_available',
        header: t('原信状态', 'Original mail'),
        width: '7.5rem',
      },
      {
        key: 'actions',
        role: 'actions',
        header: t('操作', 'Actions'),
        align: 'right',
        width: '6.5rem',
        hideable: false,
      },
    ],
    [
      selection,
      selectionInputsDisabled,
      t,
      workbenchCopy.deselectCurrentPage,
      workbenchCopy.selectCurrentPage,
    ]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'app_batch_results',
    mode: 'workspace',
    userId,
    schemaVersion: 1,
    columns,
    defaultDensity: 'compact',
  });

  const getExportFilters = useCallback(() => {
    const next: Record<string, unknown> = {
      task_id: task.id,
    };
    if (queryState.filters.status !== 'all') next.status = queryState.filters.status;
    if (queryState.filters.corrected !== 'all') next.corrected = queryState.filters.corrected;
    if (queryState.filters.round_id !== 'all') {
      const roundIdNum = Number(queryState.filters.round_id);
      if (Number.isSafeInteger(roundIdNum) && roundIdNum > 0) {
        next.round_id = roundIdNum;
      }
    }
    if (queryState.search.trim()) next.q = queryState.search.trim();
    return next;
  }, [
    queryState.filters.corrected,
    queryState.filters.round_id,
    queryState.filters.status,
    queryState.search,
    task.id,
  ]);

  const effectivePage = itemsQuery.isError ? 1 : itemsQuery.data?.page || queryState.page;

  const getExportQueryMeta = useCallback(
    () => ({
      page: effectivePage,
      perPage: queryState.pageSize,
      sort: queryState.sort,
      direction: queryState.direction,
    }),
    [effectivePage, queryState.direction, queryState.pageSize, queryState.sort]
  );

  const exportModel = useTableExport({
    resource: 'app_batch_results',
    columnOrder: viewPrefs.columnOrder,
    hiddenColumnKeys: viewPrefs.hiddenColumnKeys,
    columnKeyMap: BATCH_RESULT_EXPORT_COLUMN_MAP,
    getFilters: getExportFilters,
    getQueryMeta: getExportQueryMeta,
    selectedIds: selection.selectedIds,
    matchingCount: selection.matchingCount,
    scopeActionsPaused: queryState.scopeActionsPaused,
    canExportOverride: canExportResults,
  });

  const tableSortState = useMemo<DataTableSortState | null>(
    () =>
      queryState.sort === 'email' || queryState.sort === 'status'
        ? { key: queryState.sort, direction: queryState.direction }
        : null,
    [queryState.direction, queryState.sort]
  );

  const rows: DataTableRow[] = items.map((row) => {
    const pending = row.status === 'pending' && !row.round_id;
    const canReview =
      task.mode === 'precise' &&
      !!row.round_id &&
      ended.has(row.round_id) &&
      row.status !== 'pending';
    const rowSelected = selection.isSelected(row.id);

    return {
      key: row.id,
      selected: rowSelected,
      cells: [
        <input
          key="select"
          type="checkbox"
          checked={rowSelected}
          disabled={selectionInputsDisabled}
          aria-label={workbenchCopy.selectRow(row.email)}
          onChange={(event) => {
            const native = event.nativeEvent as MouseEvent;
            selection.toggleRow(row.id, { shiftKey: Boolean(native.shiftKey) });
          }}
        />,
        <strong
          key="email"
          className="block min-w-0 truncate font-mono text-xs font-semibold text-[var(--foreground)]"
        >
          {row.email}
        </strong>,
        editable && pending ? (
          <Input
            key="expected-input"
            controlSize="sm"
            aria-label={`${t('预期值', 'Expected value')} ${row.email}`}
            placeholder={t('预期值（可选）', 'Expected value (optional)')}
            value={edits[row.id] ?? row.expected ?? ''}
            disabled={disabled}
            onChange={(e) => onEdit(row.id, e.target.value)}
          />
        ) : row.expected ? (
          <span key="expected-value" className="font-mono text-xs text-[var(--foreground)]">
            {row.expected}
          </span>
        ) : (
          <span key="expected-empty" className="text-xs text-[var(--muted)]">
            —
          </span>
        ),
        <Badge key="status" size="sm" variant={variant(row.status)}>
          {status[row.status]}
        </Badge>,
        row.original_status ? (
          <span key="original-status" className="text-xs text-[var(--muted)]">
            {status[row.original_status]}
          </span>
        ) : (
          <span key="original-status-empty" className="text-xs text-[var(--muted)]">
            —
          </span>
        ),
        row.problem ? (
          <span key="problem" className="text-xs text-[var(--muted)]">
            {problems[row.problem] ?? row.problem}
          </span>
        ) : (
          <span key="problem-empty" className="text-xs text-[var(--muted)]">
            —
          </span>
        ),
        row.round_id ? (
          <span key="round" className="font-mono text-xs text-[var(--muted)]">
            #{row.round_id}
          </span>
        ) : (
          <span key="round-empty" className="text-xs text-[var(--muted)]">
            —
          </span>
        ),
        row.corrected ? (
          <Badge key="corrected" size="sm" variant="outline">
            {t('已更正', 'Corrected')}
          </Badge>
        ) : (
          <span key="corrected-empty" className="text-xs text-[var(--muted)]">
            —
          </span>
        ),
        row.message_available === false &&
        (row.status === 'confirmed' || row.original_status === 'confirmed') ? (
          <span key="msg-unavail" className="text-xs text-[var(--muted)]">
            {t('原信已不可用', 'Original unavailable')}
          </span>
        ) : row.message_available === true ? (
          <span key="msg-avail" className="text-xs text-[var(--muted)]">
            {t('原信可用', 'Original available')}
          </span>
        ) : (
          <span key="msg-empty" className="text-xs text-[var(--muted)]">
            —
          </span>
        ),
        canReview ? (
          <Button
            key="review"
            size="sm"
            variant="secondary"
            disabled={disabled || !Number.isSafeInteger(row.revision) || row.revision < 1}
            aria-label={`${t('核对', 'Review')} ${row.email}`}
            onClick={() => onReview(row)}
          >
            {row.status === 'confirmed' ? t('更正', 'Correct') : t('核对', 'Review')}
          </Button>
        ) : null,
      ],
    };
  });

  const actions = {
    confirm: t('人工确认', 'Confirmed'),
    replace: t('替换证据', 'Replaced evidence'),
    withdraw: t('撤回确认', 'Withdrew confirmation'),
  };

  const names = useMemo(() => {
    const map = new Map<number, string>();
    for (const row of task.targets ?? []) {
      map.set(row.id, row.email);
    }
    for (const row of items) {
      map.set(row.id, row.email);
    }
    return map;
  }, [items, task.targets]);

  return (
    <>
      <section className="grid min-w-0 gap-3" aria-label={t('逐址结果', 'Results by address')}>
        <DataWorkbenchToolbar
          ariaLabel={copy.itemsToolbarAria}
          scopeNotice={
            queryState.missingSearchKeyword || queryState.queryScopeDegraded
              ? {
                  missingSearchKeyword: queryState.missingSearchKeyword,
                  queryScopeDegraded: queryState.queryScopeDegraded,
                  onConfirmBroadenedScope: queryState.confirmBroadenedScope,
                }
              : undefined
          }
          search={{
            value: queryState.search,
            onSubmit: (keyword) => queryState.setSearch(keyword),
            resetVersion,
            placeholder: copy.itemsSearchPlaceholder,
            ariaLabel: copy.itemsSearchAria,
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={
                  queryState.filters.status !== 'all'
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={queryState.filters.status}
                ariaLabel={copy.itemsStatusFilterAria}
                onChange={(next) => queryState.setFilter('status', next as ItemStatusFilter)}
                options={[...copy.itemsStatusOptions]}
              />
              <SelectDropdown
                size="sm"
                className={
                  queryState.filters.corrected !== 'all'
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={queryState.filters.corrected}
                ariaLabel={copy.itemsCorrectedFilterAria}
                onChange={(next) => queryState.setFilter('corrected', next as ItemCorrectedFilter)}
                options={[...copy.itemsCorrectedOptions]}
              />
              {roundOptions.length > 1 ? (
                <SelectDropdown
                  size="sm"
                  className={
                    queryState.filters.round_id !== 'all'
                      ? 'console-toolbar-select is-active'
                      : 'console-toolbar-select'
                  }
                  value={queryState.filters.round_id}
                  ariaLabel={copy.itemsRoundFilterAria}
                  onChange={(next) => queryState.setFilter('round_id', next)}
                  options={roundOptions}
                />
              ) : null}
            </>
          }
          hasActiveFilters={hasActiveFilters}
          onReset={handleResetAll}
          actions={<ExportSplitButton {...exportModel.toolbarButtonProps} />}
          stats={statsItems}
          statsAriaLabel={copy.itemsStatsAria}
          statsUnavailable={statsUnavailable}
          refreshing={itemsQuery.isFetching && !itemsQuery.isLoading}
          sortControl={
            <div className="inline-flex items-center gap-1">
              <SelectDropdown
                size="sm"
                align="end"
                value={queryState.sort}
                ariaLabel={copy.itemsSortAria}
                onChange={(next) => queryState.setSort(next as ItemSortKey, queryState.direction)}
                options={[...copy.itemsSortOptions]}
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={
                  queryState.direction === 'asc' ? copy.sortDirectionAsc : copy.sortDirectionDesc
                }
                title={
                  queryState.direction === 'asc' ? copy.sortDirectionAsc : copy.sortDirectionDesc
                }
                onClick={() =>
                  queryState.setSort(queryState.sort, queryState.direction === 'asc' ? 'desc' : 'asc')
                }
              >
                {queryState.direction === 'asc' ? (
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
              emptyLabel={common.noToggleColumns}
            />
          }
          onRefresh={() => void itemsQuery.refetch()}
          refreshDisabled={itemsQuery.isFetching}
        />

        <Panel className="grid min-w-0 gap-3">
          <div className="batch-result-header">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold">{t('逐址结果', 'Results by address')}</h2>
              <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                {itemsQuery.isSuccess ? itemsQuery.data.total : '—'}
              </Badge>
            </div>
          </div>

          <DataTable
            ariaLabel={t('逐址结果', 'Results by address')}
            density={viewPrefs.density}
            columns={columns}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            hiddenLabel={common.noColumnsSelected}
            showAllColumnsLabel={common.showAllColumns}
            sortState={tableSortState}
            onSortChange={(nextSort) => {
              const mapped = COLUMN_TO_SORT_KEY[nextSort.key];
              if (!mapped) return;
              queryState.setSort(mapped, nextSort.direction);
            }}
            loading={itemsQuery.isPending}
            refreshing={itemsQuery.isFetching && !itemsQuery.isLoading}
            loadingLabel={common.loading}
            error={itemsQuery.isError}
            errorLabel={copy.itemsLoadError}
            retryLabel={common.retry}
            retryPending={itemsQuery.isFetching}
            onRetry={() => void itemsQuery.refetch()}
            emptyLabel={hasActiveFilters ? copy.itemsEmptyFiltered : copy.itemsEmptyAll}
            emptyIcon={hasActiveFilters ? <SearchX size={18} strokeWidth={1.65} /> : undefined}
            emptyDescription={hasActiveFilters ? copy.itemsEmptyFilteredDesc : undefined}
            emptyAction={
              hasActiveFilters ? (
                <Button size="sm" variant="secondary" onClick={handleResetAll}>
                  {common.reset}
                </Button>
              ) : undefined
            }
            rows={rows}
          />
        </Panel>

        <div className="domain-table-pager">
          <PaginationControls
            page={queryState.page}
            totalPages={totalPages}
            totalItems={itemsQuery.isError || itemsQuery.isLoading ? undefined : totalItems}
            rowsPerPage={queryState.pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            rowsPerPageLabel={common.rowsPerPage}
            disabled={itemsQuery.isError || itemsQuery.isLoading}
            onPageChange={queryState.setPage}
            onRowsPerPageChange={queryState.setPageSize}
          />
        </div>

        <BulkActionDock
          count={itemsQuery.isError || itemsQuery.isPlaceholderData ? 0 : selection.selectedCount}
          onClear={selection.clearSelection}
          disabled={!selection.canRunSelectionAction}
          clearDisabled={false}
        >
          {exportModel.canExport ? (
            <ExportSplitButton
              {...exportModel.dockButtonProps}
              disabled={exportModel.dockButtonProps.disabled || !selection.canRunSelectionAction}
            />
          ) : (
            <span className="text-xs text-[var(--muted)] tabular-nums">
              {selection.matchingCount !== null
                ? workbenchCopy.matchingSummary(selection.matchingCount)
                : t('仅针对当前页已勾选记录', 'Current-page selection only')}
            </span>
          )}
        </BulkActionDock>

        <ExportHistoryDrawer {...exportModel.historyDrawerProps} />
      </section>

      {!!task.corrections?.length && (
        <Panel className="grid min-w-0 gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">{t('更正记录', 'Correction history')}</h2>
            <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
              {task.corrections.length}
            </Badge>
          </div>
          <ol className="batch-timeline">
            {task.corrections.map((entry, index) => (
              <li
                key={`${entry.target_id}-${entry.created_at}-${index}`}
                className="batch-timeline-item"
              >
                <span className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--muted)]">
                  <span className="font-mono tabular-nums">{date(entry.created_at)}</span>
                  <span>·</span>
                  <span className="font-mono text-[var(--foreground)]">
                    {names.get(entry.target_id)}
                  </span>
                  <span>·</span>
                  <Badge size="sm" variant="outline">
                    {actions[entry.action]}
                  </Badge>
                </span>
                <span className="text-sm text-[var(--foreground)]">{entry.reason}</span>
              </li>
            ))}
          </ol>
        </Panel>
      )}
    </>
  );
}
