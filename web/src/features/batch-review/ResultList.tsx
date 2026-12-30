import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, SearchX } from 'lucide-react';
import {
  DEFAULT_STANDARD_PAGE_SIZE,
  DataWorkbenchToolbar,
  EmptyState,
  LoadingState,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  type DataWorkbenchStatItem,
} from '../../components/shared';
import { Badge, Button, Input, Panel } from '../../components/ui';
import { useTableUrlState } from '../../hooks/useTableUrlState';
import { getAppRouterBridge } from '../../lib/routerBridge';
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

type ResultListQueryState = {
  page: number;
  pageSize: number;
  search: string;
  filters: ItemFilters;
  sort: ItemSortKey;
  direction: 'asc' | 'desc';
  missingSearchKeyword: boolean;
  queryScopeDegraded: boolean;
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

          {itemsQuery.isPending ? (
            <LoadingState label={common.loading} />
          ) : itemsQuery.isError ? (
            <EmptyState
              variant="quiet"
              tone="error"
              label={copy.itemsLoadError}
              action={
                <Button size="sm" variant="secondary" onClick={() => void itemsQuery.refetch()}>
                  {common.retry}
                </Button>
              }
            />
          ) : !items.length ? (
            <EmptyState
              variant="quiet"
              icon={hasActiveFilters ? <SearchX size={18} strokeWidth={1.65} /> : undefined}
              label={hasActiveFilters ? copy.itemsEmptyFiltered : copy.itemsEmptyAll}
              description={hasActiveFilters ? copy.itemsEmptyFilteredDesc : undefined}
              action={
                hasActiveFilters ? (
                  <Button size="sm" variant="secondary" onClick={handleResetAll}>
                    {common.reset}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {items.map((row) => {
                const pending = row.status === 'pending' && !row.round_id;
                const canReview =
                  task.mode === 'precise' &&
                  !!row.round_id &&
                  ended.has(row.round_id) &&
                  row.status !== 'pending';
                return (
                  <li key={row.id} className="batch-result-row">
                    <div className="grid min-w-0 gap-1.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <strong className="min-w-0 truncate font-mono text-xs font-semibold text-[var(--foreground)]">
                          {row.email}
                        </strong>
                        {row.round_id && (
                          <span className="font-mono text-xs text-[var(--muted)]">
                            {t('轮次', 'Round')} #{row.round_id}
                          </span>
                        )}
                      </div>
                      {editable && pending ? (
                        <Input
                          controlSize="sm"
                          aria-label={`${t('预期值', 'Expected value')} ${row.email}`}
                          placeholder={t('预期值（可选）', 'Expected value (optional)')}
                          value={edits[row.id] ?? row.expected ?? ''}
                          disabled={disabled}
                          onChange={(e) => onEdit(row.id, e.target.value)}
                        />
                      ) : (
                        row.expected && (
                          <span className="text-xs text-[var(--muted)]">
                            {t('预期值', 'Expected')} ·{' '}
                            <span className="font-mono text-[var(--foreground)]">
                              {row.expected}
                            </span>
                          </span>
                        )
                      )}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                      <Badge size="sm" variant={variant(row.status)}>
                        {status[row.status]}
                      </Badge>
                      {row.corrected && (
                        <Badge size="sm" variant="outline">
                          {t('已更正', 'Corrected')}
                        </Badge>
                      )}
                      {row.problem && (
                        <span className="text-[var(--muted)]">
                          {problems[row.problem] ?? row.problem}
                        </span>
                      )}
                      {row.original_status && (
                        <span className="text-[var(--muted)]">
                          {t('原结论', 'Original')} · {status[row.original_status]}
                        </span>
                      )}
                      {row.message_available === false &&
                        (row.status === 'confirmed' || row.original_status === 'confirmed') && (
                          <span className="text-[var(--muted)]">
                            {t('原信已不可用', 'Original unavailable')}
                          </span>
                        )}
                      {row.message_available === true && (
                        <span className="text-[var(--muted)]">
                          {t('原信可用', 'Original available')}
                        </span>
                      )}
                    </div>
                    <div className="md:w-24 md:text-right">
                      {canReview && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={
                            disabled || !Number.isSafeInteger(row.revision) || row.revision < 1
                          }
                          aria-label={`${t('核对', 'Review')} ${row.email}`}
                          onClick={() => onReview(row)}
                        >
                          {row.status === 'confirmed' ? t('更正', 'Correct') : t('核对', 'Review')}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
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
