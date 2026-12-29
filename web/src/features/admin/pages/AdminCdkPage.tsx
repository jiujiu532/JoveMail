import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Copy,
  Download,
  Plus,
  SearchX,
  Ticket,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '../../../api';
import {
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimePicker,
  DateTimeRangePicker,
  DialogShell,
  IconButton,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  SegmentedTabs,
} from '../../../components/shared';
import type {
  DataTableColumn,
  DataTableRow,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { copy } from '../../../lib/clipboard';
import { relativeTime } from '../../../lib/display';
import { VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { money } from '../../billing/contracts';
import {
  createAdminCDKs,
  listAdminCDKPlanOptions,
  listAdminCDKs,
  voidAdminCDK,
} from '../../cdk/api';
import type {
  AdminCDKCreatedDTO,
  AdminCDKDTO,
  AdminCDKPlanOption,
  AdminCDKSortKey,
  CDKCodeType,
  CDKEffectiveStatus,
  CreateCDKPayload,
} from '../../cdk/types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

type TypeFilter = 'all' | CDKCodeType;
type StatusFilter = 'all' | CDKEffectiveStatus;

type AdminCDKFilters = {
  type: TypeFilter;
  status: StatusFilter;
};

const TYPE_FILTERS: readonly TypeFilter[] = ['all', 'balance', 'plan'];
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'active', 'void', 'exhausted', 'expired'];
const CDK_SORT_KEYS: readonly AdminCDKSortKey[] = [
  'created_at',
  'redeem_count',
  'max_uses',
  'expires_at',
  'id',
];

const SORT_KEY_TO_COLUMN_KEY: Record<AdminCDKSortKey, string> = {
  created_at: 'created',
  redeem_count: 'uses',
  max_uses: 'uses',
  expires_at: 'expires',
  id: 'prefix',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, AdminCDKSortKey> = {
  created: 'created_at',
  uses: 'redeem_count',
  expires: 'expires_at',
};

const DEFAULT_CDK_FILTERS: AdminCDKFilters = {
  type: 'all',
  status: 'all',
};

const CDK_FILTER_OPTIONS = {
  type: TYPE_FILTERS,
  status: STATUS_FILTERS,
} as const;

function defaultCDKSortDirection(sortKey: AdminCDKSortKey): 'asc' | 'desc' {
  if (sortKey === 'expires_at') return 'asc';
  return 'desc';
}

function downloadCodesTxt(items: AdminCDKCreatedDTO[]) {
  const content = items.map((item) => item.code).join('\n') + '\n';
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  anchor.download = `jovemail-cdks-${stamp}.txt`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function isCDKVersionConflictError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.httpStatus === 409 &&
    error.code === VERSION_CONFLICT_CODE
  );
}

function readLatestPlanOptionFromConflict(error: ApiError): AdminCDKPlanOption | null {
  const data = error.data;
  if (!data || typeof data !== 'object' || !('latest' in data)) return null;
  const raw = (data as { latest?: unknown }).latest;
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<AdminCDKPlanOption>;
  if (
    typeof candidate.id !== 'number' ||
    !Number.isFinite(candidate.id) ||
    candidate.id <= 0 ||
    typeof candidate.code !== 'string' ||
    typeof candidate.name !== 'string' ||
    typeof candidate.current_benefit_id !== 'number' ||
    !Number.isFinite(candidate.current_benefit_id) ||
    candidate.current_benefit_id <= 0 ||
    typeof candidate.current_benefit_version_no !== 'number' ||
    !Number.isFinite(candidate.current_benefit_version_no) ||
    candidate.current_benefit_version_no <= 0
  ) {
    return null;
  }
  return {
    id: candidate.id,
    code: candidate.code,
    name: candidate.name,
    current_benefit_id: candidate.current_benefit_id,
    current_benefit_version_no: candidate.current_benefit_version_no,
  };
}

function formatLockedSpec(row: AdminCDKDTO, isZh: boolean) {
  if (row.type === 'balance') {
    if (typeof row.amount_cents === 'number' && row.amount_cents > 0) {
      return (
        <span className="font-medium tabular-nums" data-cdk-spec={row.id}>
          {money(row.amount_cents)}
        </span>
      );
    }
    return <span className="text-xs text-[var(--muted)]">—</span>;
  }
  if (row.type !== 'plan') {
    return <span className="text-xs text-[var(--muted)]">—</span>;
  }
  const planTitle = row.plan_name || (row.plan_id ? `#${row.plan_id}` : '');
  const versionTag =
    row.benefit_version_no != null && row.benefit_version_no > 0
      ? `V${row.benefit_version_no}`
      : row.benefit_id != null && row.benefit_id > 0
        ? `#${row.benefit_id}`
        : '';
  let durationTag = '';
  if (row.term_kind === 'permanent' || row.duration_days === 0) {
    durationTag = isZh ? '永久' : 'Permanent';
  } else if (typeof row.duration_days === 'number' && row.duration_days > 0) {
    durationTag = isZh ? `${row.duration_days} 天` : `${row.duration_days}d`;
  }

  if (!planTitle && !versionTag && !durationTag) {
    return <span className="text-xs text-[var(--muted)]">—</span>;
  }
  return (
    <div className="flex flex-wrap items-center gap-1" data-cdk-spec={row.id}>
      {planTitle ? <span className="font-medium">{planTitle}</span> : null}
      {versionTag ? <span className="mail-inline-chip tabular-nums">{versionTag}</span> : null}
      {durationTag ? (
        <span className="text-xs text-[var(--muted)] tabular-nums">{durationTag}</span>
      ) : null}
    </div>
  );
}

export function AdminCdkPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const user = useSessionUser();
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';

  const urlState = useTableUrlState<AdminCDKFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_CDK_FILTERS,
    filterOptions: CDK_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: CDK_SORT_KEYS,
  });

  const typeFilter = urlState.filters.type;
  const statusFilter = urlState.filters.status;
  const cdkSortKey: AdminCDKSortKey = CDK_SORT_KEYS.includes(urlState.sort as AdminCDKSortKey)
    ? (urlState.sort as AdminCDKSortKey)
    : 'created_at';
  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[cdkSortKey],
      direction: urlState.direction,
    }),
    [cdkSortKey, urlState.direction]
  );

  const [issueOpen, setIssueOpen] = useState(false);
  const [voiding, setVoiding] = useState<number | null>(null);
  const [resetVersion, setResetVersion] = useState(0);

  const list = useQuery({
    queryKey: [
      ...queryKeys.admin.cdksRoot,
      accountScope,
      typeFilter,
      statusFilter,
      urlState.page,
      urlState.pageSize,
      urlState.search,
      urlState.createdFrom,
      urlState.createdBefore,
      cdkSortKey,
      urlState.direction,
    ],
    queryFn: ({ signal }) =>
      listAdminCDKs(
        {
          page: urlState.page,
          per_page: urlState.pageSize,
          type: typeFilter === 'all' ? undefined : typeFilter,
          status: statusFilter === 'all' ? undefined : statusFilter,
          created_from: urlState.createdFrom || undefined,
          created_before: urlState.createdBefore || undefined,
          q: urlState.search.trim() || undefined,
          sort: cdkSortKey,
          direction: urlState.direction,
        },
        { signal }
      ),
  });

  useEffect(() => {
    if (list.isFetching || list.isError || list.isPlaceholderData || !list.data) return;
    const lastValidPage = Math.max(1, list.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [list.data, list.isError, list.isFetching, list.isPlaceholderData, urlState]);

  const voidCode = useMutation({
    mutationFn: (id: number) => voidAdminCDK(id),
    onSuccess: () => {
      toast.success(text.adminCdk.voided);
      setVoiding(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.cdksRoot });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const typeBadge = (type: string) => {
    if (type === 'balance') {
      return <span className="status-pill status-ok">{text.adminCdk.typeBalance}</span>;
    }
    if (type === 'plan') {
      return <span className="status-pill status-warn">{text.adminCdk.typePlan}</span>;
    }
    return <span className="status-pill">{text.adminCdk.typeLegacy}</span>;
  };

  const statusBadge = (row: AdminCDKDTO) => {
    const effective = row.effective_status || row.status;
    if (effective === 'void') {
      return (
        <span className="status-pill status-bad" data-cdk-status="void">
          {text.adminCdk.statusVoid}
        </span>
      );
    }
    if (effective === 'exhausted') {
      return (
        <span className="status-pill status-warn" data-cdk-status="exhausted">
          {isZh ? '已用完' : 'Exhausted'}
        </span>
      );
    }
    if (effective === 'expired') {
      return (
        <span className="status-pill" data-cdk-status="expired">
          {isZh ? '已过期' : 'Expired'}
        </span>
      );
    }
    return (
      <span className="status-pill status-ok" data-cdk-status="active">
        {text.adminCdk.statusActive}
      </span>
    );
  };

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'prefix',
        header: text.adminCdk.colPrefix,
        minWidth: '12rem',
        hideable: false,
        mobileTitle: true,
      },
      { key: 'type', header: text.adminCdk.colType, width: '6.5rem' },
      {
        key: 'spec',
        header: isZh ? '锁定规格' : 'Locked spec',
        minWidth: '10.5rem',
        mobileSubtitle: true,
      },
      { key: 'status', header: text.adminCdk.colStatus, width: '6.5rem', mobileBadge: true },
      {
        key: 'uses',
        header: text.adminCdk.colUses,
        align: 'right',
        width: '9.5rem',
        sortable: true,
      },
      { key: 'batch', header: text.adminCdk.colBatch, width: '8.5rem' },
      {
        key: 'expires',
        header: text.adminCdk.colExpires,
        width: '8.5rem',
        sortable: true,
      },
      {
        key: 'created',
        header: text.adminCdk.colCreated,
        align: 'right',
        width: '8.5rem',
        sortable: true,
      },
      {
        key: 'actions',
        role: 'actions',
        header: text.adminCdk.colAction,
        align: 'right',
        width: '6.5rem',
        hideable: false,
      },
    ],
    [isZh, text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-cdks',
    mode: 'admin',
    userId: user?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'compact',
  });

  const items = list.data?.items || [];
  const summary = list.data?.summary;
  const statsUnavailable =
    list.isError || list.isPlaceholderData || (list.isLoading && !list.data);
  const isRefreshing = list.isFetching && !list.isLoading && Boolean(list.data);

  // T05 / T10：统计胶囊严禁对当前页 items 计数冒充全集；仅使用服务端全量 summary，缺失或失败显式渲染「—」
  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '总兑换码' : 'Total',
        value: statsUnavailable ? null : (summary?.total ?? list.data?.total ?? null),
        tone: 'neutral',
      },
      {
        key: 'active',
        label: isZh ? '有效' : 'Active',
        value: statsUnavailable || !summary ? null : summary.active,
        tone: 'good',
      },
      {
        key: 'void',
        label: isZh ? '已作废' : 'Void',
        value: statsUnavailable || !summary ? null : summary.void,
        tone: 'bad',
      },
      {
        key: 'exhausted',
        label: isZh ? '已用完' : 'Exhausted',
        value: statsUnavailable || !summary ? null : summary.exhausted,
        tone: 'warn',
      },
      {
        key: 'expired',
        label: isZh ? '已过期' : 'Expired',
        value: statsUnavailable || !summary ? null : summary.expired,
        tone: 'neutral',
      },
    ],
    [isZh, list.data?.total, statsUnavailable, summary]
  );

  const rows: DataTableRow[] = items.map((row) => {
    const ratio =
      row.max_uses > 0 ? Math.min(100, Math.round((row.redeem_count / row.max_uses) * 100)) : 0;
    return {
      key: row.id,
      cells: [
        <code key="prefix">{row.prefix}</code>,
        <span key="type">{typeBadge(row.type)}</span>,
        <span key="spec">{formatLockedSpec(row, isZh)}</span>,
        <span key="status">{statusBadge(row)}</span>,
        <span className="ops-cdk-progress" key="uses">
          <span className="ops-cdk-bar" aria-hidden="true">
            <span className="ops-cdk-bar-fill" style={{ width: `${ratio}%` }} />
          </span>
          <span className="tabular-nums">
            {row.redeem_count} / {row.max_uses}
          </span>
        </span>,
        row.batch ? (
          <span key="batch" className="mail-inline-chip">
            {row.batch}
          </span>
        ) : (
          '—'
        ),
        row.expires_at ? relativeTime(row.expires_at) : text.adminCdk.never,
        relativeTime(row.created_at),
        row.status === 'void' ? (
          '—'
        ) : (
          <button
            className="btn-ghost"
            type="button"
            onClick={() => setVoiding(row.id)}
            aria-label={text.adminCdk.void}
          >
            {text.adminCdk.void}
          </button>
        ),
      ],
    };
  });

  const hasActiveFilter =
    typeFilter !== 'all' ||
    statusFilter !== 'all' ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const handleSortSelect = (next: string) => {
    const nextKey: AdminCDKSortKey = CDK_SORT_KEYS.includes(next as AdminCDKSortKey)
      ? (next as AdminCDKSortKey)
      : 'created_at';
    urlState.setSort(nextKey, defaultCDKSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(cdkSortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = cdkSortKey !== 'created_at' || urlState.direction !== 'desc';
  const effectivePage = list.isError ? 1 : list.data?.page || urlState.page;
  const effectiveTotalPages = list.isError ? 1 : Math.max(1, list.data?.total_pages || 1);
  const effectiveTotalItems = list.isError ? undefined : summary?.total ?? list.data?.total;

  return (
    <AdminPageFrame title={text.page['admin-cdk']}>
      <div className="admin-ledger-stack dwb-workspace" id="admin-cdks">
        <DataWorkbenchToolbar
          ariaLabel={text.page['admin-cdk']}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={urlState.timeRange}
              onChange={(nextRange) => urlState.setTimeRange(nextRange)}
              ariaLabel={isZh ? '按兑换码创建时间筛选' : 'Filter by CDK creation time'}
            />
          }
          search={{
            value: urlState.search,
            onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
            resetVersion,
            placeholder: isZh ? '按前缀或批次搜索...' : 'Search by prefix or batch...',
            ariaLabel: isZh ? '按前缀或批次搜索兑换码' : 'Search redeem codes by prefix or batch',
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={
                  typeFilter !== 'all'
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={typeFilter}
                options={[
                  {
                    value: 'all',
                    label: isZh
                      ? `${text.adminCdk.type}：${text.adminCdk.filterAll}`
                      : `${text.adminCdk.type}: ${text.adminCdk.filterAll}`,
                  },
                  { value: 'balance', label: text.adminCdk.typeBalance },
                  { value: 'plan', label: text.adminCdk.typePlan },
                ]}
                onChange={(value) => urlState.setFilter('type', value as TypeFilter)}
                ariaLabel={text.adminCdk.type}
              />
              <SelectDropdown
                size="sm"
                className={
                  statusFilter !== 'all'
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={statusFilter}
                options={[
                  {
                    value: 'all',
                    label: isZh
                      ? `${text.adminCdk.status}：${text.adminCdk.filterAll}`
                      : `${text.adminCdk.status}: ${text.adminCdk.filterAll}`,
                  },
                  { value: 'active', label: text.adminCdk.statusActive },
                  { value: 'void', label: text.adminCdk.statusVoid },
                  { value: 'exhausted', label: isZh ? '已用完' : 'Exhausted' },
                  { value: 'expired', label: isZh ? '已过期' : 'Expired' },
                ]}
                onChange={(value) => urlState.setFilter('status', value as StatusFilter)}
                ariaLabel={text.adminCdk.status}
              />
            </>
          }
          hasActiveFilters={hasActiveFilter}
          onReset={handleResetAll}
          resetLabel={text.common.reset}
          primaryAction={
            <Button
              variant="primary"
              size="sm"
              leadingIcon={<Plus size={15} />}
              onClick={() => setIssueOpen(true)}
            >
              {text.adminCdk.issue}
            </Button>
          }
          stats={statItems}
          statsAriaLabel={isZh ? '兑换码统计摘要' : 'Redeem code summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '兑换码统计不可用' : 'CDK stats unavailable'}
          statsExtra={<InfoTip wide text={text.adminCdk.desc} />}
          refreshing={isRefreshing}
          sortControl={
            <div className="inline-flex items-center gap-1">
              <SelectDropdown
                size="sm"
                align="end"
                className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
                value={cdkSortKey}
                ariaLabel={isZh ? '兑换码排序方式' : 'Sort redeem codes'}
                onChange={handleSortSelect}
                options={[
                  { value: 'created_at', label: isZh ? '按创建时间' : 'By created time' },
                  { value: 'redeem_count', label: isZh ? '按已核销次数' : 'By redemptions' },
                  { value: 'max_uses', label: isZh ? '按可用上限' : 'By max uses' },
                  { value: 'expires_at', label: isZh ? '按过期时间' : 'By expiry' },
                  { value: 'id', label: isZh ? '按编号' : 'By ID' },
                ]}
              />
              <button
                type="button"
                data-sort-direction-toggle="true"
                data-direction={urlState.direction}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-[0.45rem] border bg-[var(--panel)] transition-colors hover:text-[var(--foreground)] ${
                  isNonDefaultSort
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-[var(--border)] text-[var(--muted)]'
                }`}
                title={
                  urlState.direction === 'asc'
                    ? isZh
                      ? '当前升序，点击切换为降序'
                      : 'Ascending — switch to descending'
                    : isZh
                      ? '当前降序，点击切换为升序'
                      : 'Descending — switch to ascending'
                }
                aria-label={
                  urlState.direction === 'asc'
                    ? isZh
                      ? '切换为降序'
                      : 'Switch sort order to descending'
                    : isZh
                      ? '切换为升序'
                      : 'Switch sort order to ascending'
                }
                onClick={handleToggleSortDirection}
              >
                {urlState.direction === 'asc' ? (
                  <ArrowUpNarrowWide size={14} aria-hidden="true" />
                ) : (
                  <ArrowDownWideNarrow size={14} aria-hidden="true" />
                )}
              </button>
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
              label={text.common.view}
              menuLabel={text.common.toggleColumns}
              emptyLabel={text.common.noToggleColumns}
            />
          }
          onRefresh={() => {
            void list.refetch();
          }}
          refreshDisabled={list.isLoading}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.page['admin-cdk']}
            density={viewPrefs.density}
            emptyLabel={
              hasActiveFilter
                ? isZh
                  ? '没有符合条件的兑换码'
                  : 'No matching redeem codes'
                : text.adminCdk.empty
            }
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveFilter ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Ticket size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveFilter
                ? isZh
                  ? '当前前缀/批次、类型、状态或创建时间筛选下没有匹配的兑换码。'
                  : 'No redeem codes match the current prefix/batch, type, status, or time filters.'
                : text.adminCdk.desc
            }
            emptyAction={
              hasActiveFilter ? (
                <button className="btn-ghost" type="button" onClick={handleResetAll}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={list.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={list.isError}
            errorLabel={list.error instanceof Error ? list.error.message : text.adminCdk.empty}
            retryLabel={text.common.retry}
            onRetry={() => {
              void list.refetch();
            }}
            retryPending={list.isFetching}
            columns={columns}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            sortState={tableSortState}
            onSortChange={(nextSort) => {
              const mappedSort = COLUMN_KEY_TO_SORT_KEY[nextSort.key];
              if (!mappedSort) return;
              const nextDirection =
                mappedSort === cdkSortKey
                  ? nextSort.direction
                  : defaultCDKSortDirection(mappedSort);
              urlState.setSort(mappedSort, nextDirection, { resetPage: true });
            }}
            rows={rows}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={effectivePage}
            totalPages={effectiveTotalPages}
            totalItems={effectiveTotalItems}
            disabled={list.isError}
            onPageChange={urlState.setPage}
            rowsPerPage={urlState.pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>

      <IssueCDKDialog
        open={issueOpen}
        onClose={() => setIssueOpen(false)}
        onCreated={() => {
          void queryClient.invalidateQueries({ queryKey: queryKeys.admin.cdksRoot });
        }}
      />
      <ConfirmModal
        open={voiding != null}
        title={text.adminCdk.voidTitle}
        description={text.adminCdk.voidDesc}
        confirmText={text.adminCdk.void}
        cancelText={text.common.cancel}
        danger
        confirmLoading={voidCode.isPending}
        onConfirm={() => {
          if (voiding != null) voidCode.mutate(voiding);
        }}
        onCancel={() => setVoiding(null)}
      />
    </AdminPageFrame>
  );
}

function IssueCDKDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [type, setType] = useState<CDKCodeType>('balance');
  const [cents, setCents] = useState('100');
  const [planID, setPlanID] = useState('');
  const [durationDays, setDurationDays] = useState('30');
  const [maxUses, setMaxUses] = useState('100');
  const [count, setCount] = useState('1');
  const [batch, setBatch] = useState('');
  const [expiresNever, setExpiresNever] = useState(true);
  const [expiresAt, setExpiresAt] = useState('');
  const [created, setCreated] = useState<AdminCDKCreatedDTO[]>([]);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const [issueError, setIssueError] = useState<string | null>(null);

  // T10.1 最小权限隔离：仅拉取 codes 权限可读的受限套餐选项接口，绝不请求 /api/admin/plans
  const plans = useQuery({
    queryKey: queryKeys.admin.cdkPlanOptions,
    queryFn: ({ signal }) => listAdminCDKPlanOptions({ signal }),
    enabled: open,
    staleTime: 60_000,
  });

  const planOptions = useMemo(
    () => (plans.data?.plans || []).filter((plan) => plan.code !== 'free'),
    [plans.data]
  );

  const selectedPlan = useMemo(
    () => planOptions.find((plan) => String(plan.id) === planID) ?? null,
    [planID, planOptions]
  );

  // 已选套餐在刷新后消失（如套餐已下架/停用）时显式提示并阻断提交，严禁用陈旧 plan_id 继续签发
  const staleSelectedPlan = Boolean(
    type === 'plan' &&
      planID &&
      !plans.isLoading &&
      !plans.isFetching &&
      !plans.isError &&
      selectedPlan === null
  );
  const planSubmitBlocked =
    type === 'plan' &&
    (plans.isLoading || plans.isFetching || plans.isError || selectedPlan === null);

  const yuanHint = useMemo(() => {
    const value = Number(cents);
    if (!Number.isInteger(value) || value < 1) return '';
    return text.adminCdk.amountYuanHint.replace('{yuan}', (value / 100).toFixed(2));
  }, [cents, text.adminCdk.amountYuanHint]);

  const resetForm = () => {
    setType('balance');
    setCents('100');
    setPlanID('');
    setDurationDays('30');
    setMaxUses('100');
    setCount('1');
    setBatch('');
    setExpiresNever(true);
    setExpiresAt('');
    setCreated([]);
    setCopiedIndex(null);
    setConflictNotice(null);
    setIssueError(null);
  };

  const buildPayload = (): CreateCDKPayload => {
    const uses = Number(maxUses);
    const howMany = Number(count);
    if (!Number.isInteger(uses) || uses < 1) throw new Error(text.adminCdk.payloadInvalid);
    if (!Number.isInteger(howMany) || howMany < 1 || howMany > 50) {
      throw new Error(text.adminCdk.payloadInvalid);
    }
    let payload: Record<string, unknown>;
    let expectedBenefitId: number | undefined;
    if (type === 'balance') {
      const value = Number(cents);
      if (!Number.isInteger(value) || value < 1) throw new Error(text.adminCdk.payloadInvalid);
      payload = { cents: value };
    } else {
      const id = Number(planID);
      const days = Number(durationDays);
      if (!Number.isInteger(id) || id < 1 || !Number.isInteger(days) || days < 0) {
        throw new Error(text.adminCdk.payloadInvalid);
      }
      payload = { plan_id: id, duration_days: days };
      if (selectedPlan?.current_benefit_id != null && selectedPlan.current_benefit_id > 0) {
        expectedBenefitId = selectedPlan.current_benefit_id;
      }
    }
    const body: CreateCDKPayload = {
      type,
      payload,
      max_uses: uses,
      count: howMany,
    };
    if (expectedBenefitId !== undefined) body.expected_benefit_id = expectedBenefitId;
    if (batch.trim()) body.batch = batch.trim();
    if (!expiresNever) {
      const date = new Date(expiresAt);
      if (!expiresAt || Number.isNaN(date.getTime())) throw new Error(text.adminCdk.payloadInvalid);
      body.expires_at = date.toISOString();
    }
    return body;
  };

  const issue = useMutation({
    mutationFn: () => createAdminCDKs(buildPayload()),
    onSuccess: (data) => {
      setCreated(data.items || []);
      setCopiedIndex(null);
      setConflictNotice(null);
      setIssueError(null);
      toast.success(text.adminCdk.created.replace('{count}', String(data.items?.length || 0)));
      onCreated();
    },
    onError: (error: Error) => {
      if (isCDKVersionConflictError(error)) {
        const latest = readLatestPlanOptionFromConflict(error);
        if (latest) {
          queryClient.setQueryData<{ plans: AdminCDKPlanOption[] }>(
            queryKeys.admin.cdkPlanOptions,
            (prev) => {
              const prevPlans = prev?.plans ?? [];
              const exists = prevPlans.some((plan) => plan.id === latest.id);
              const nextPlans = exists
                ? prevPlans.map((plan) => (plan.id === latest.id ? latest : plan))
                : [...prevPlans, latest];
              return { plans: nextPlans };
            }
          );
        }
        void queryClient.invalidateQueries({ queryKey: queryKeys.admin.cdkPlanOptions });
        const message = isZh
          ? '套餐权益版本已更新，已刷新最新套餐选项，请核对版本后重新确认签发。'
          : 'Plan benefit version changed. Plan options were refreshed; review the version and confirm again.';
        setIssueError(null);
        setConflictNotice(message);
        toast.error(message);
        return;
      }
      setConflictNotice(null);
      const message = error.message || text.adminCdk.payloadInvalid;
      setIssueError(message);
      toast.error(message);
    },
  });

  const handleClose = () => {
    if (issue.isPending) return;
    resetForm();
    onClose();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (issue.isPending || planSubmitBlocked) return;
    try {
      buildPayload();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : text.adminCdk.payloadInvalid);
      return;
    }
    setIssueError(null);
    issue.mutate();
  };

  if (!open) return null;

  return (
    <DialogShell
      open={open}
      className="modal-panel"
      titleId="issue-cdk-title"
      descriptionId="issue-cdk-desc"
      closeOnBackdrop={!issue.isPending && created.length === 0}
      closeOnEscape={!issue.isPending && created.length === 0}
      onClose={handleClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="issue-cdk-title">
            {created.length > 0 ? text.adminCdk.createdTitle : text.adminCdk.issueTitle}
          </h2>
          <p id="issue-cdk-desc">
            {created.length > 0 ? text.adminCdk.createdHint : text.adminCdk.issueDesc}
          </p>
        </div>
        <IconButton title={text.common.close} onClick={handleClose} disabled={issue.isPending}>
          <X size={16} />
        </IconButton>
      </div>
      {created.length > 0 ? (
        <div className="grid gap-3">
          {created.length > 1 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                leadingIcon={<Copy size={14} />}
                onClick={(event) => {
                  const all = created.map((item) => item.code).join('\n');
                  void copy(all, {
                    event,
                    toastMessage: text.adminCdk.copiedAll.replace(
                      '{count}',
                      String(created.length)
                    ),
                  });
                }}
              >
                {text.adminCdk.copyAll.replace('{count}', String(created.length))}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                leadingIcon={<Download size={14} />}
                onClick={() => downloadCodesTxt(created)}
              >
                {text.adminCdk.downloadTxt}
              </Button>
            </div>
          ) : null}
          <div className="grid max-h-80 gap-2.5 overflow-y-auto pr-1">
            {created.map((item, index) => (
              <div key={item.id} className="created-key-copy">
                <span>
                  <b>{item.prefix}</b>
                  <small>{typeLabelFor(item.type, text)}</small>
                </span>
                <Button
                  variant="secondary"
                  type="button"
                  leadingIcon={<Copy size={15} />}
                  onClick={(event) => {
                    void copy(item.code, {
                      celebrate: true,
                      event,
                      label: text.adminCdk.copied,
                      toastMessage: text.adminCdk.copied,
                    }).then((ok) => {
                      if (ok) setCopiedIndex(index);
                    });
                  }}
                >
                  {copiedIndex === index ? text.adminCdk.copied : text.adminCdk.copyCode}
                </Button>
                <Input
                  className="created-key-value"
                  value={item.code}
                  readOnly
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={text.adminCdk.copyCode}
                  onFocus={(event) => event.currentTarget.select()}
                  onClick={(event) => event.currentTarget.select()}
                />
              </div>
            ))}
          </div>
          <div className="confirm-modal-actions">
            <Button variant="primary" type="button" onClick={handleClose}>
              {text.common.close}
            </Button>
          </div>
        </div>
      ) : (
        <form className="grid gap-3" onSubmit={submit}>
          <div className="grid gap-1 text-sm">
            <span>{text.adminCdk.type}</span>
            <SegmentedTabs
              variant="solid"
              size="sm"
              fullWidth
              value={type}
              ariaLabel={text.adminCdk.type}
              items={[
                { value: 'balance', label: text.adminCdk.typeBalance },
                { value: 'plan', label: text.adminCdk.typePlan },
              ]}
              onValueChange={(value) => {
                setType(value as CDKCodeType);
                setConflictNotice(null);
                setIssueError(null);
              }}
            />
          </div>
          {type === 'balance' ? (
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.cents}</span>
              <Input
                type="number"
                min="1"
                step="1"
                value={cents}
                onChange={(event) => setCents(event.target.value)}
                required
              />
              {yuanHint ? (
                <span className="text-xs text-[var(--muted)] tabular-nums">{yuanHint}</span>
              ) : null}
            </label>
          ) : (
            <>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.plan}</span>
                <SelectDropdown
                  value={selectedPlan ? planID : ''}
                  onChange={(value) => {
                    setPlanID(value);
                    setConflictNotice(null);
                    setIssueError(null);
                  }}
                  ariaLabel={text.adminCdk.plan}
                  placeholder={text.adminCdk.plan}
                  options={planOptions.map((plan) => ({
                    value: String(plan.id),
                    label:
                      plan.current_benefit_version_no != null
                        ? `${plan.name || plan.code} · V${plan.current_benefit_version_no}`
                        : plan.name || plan.code,
                  }))}
                />
                {plans.isError ? (
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--bad)]" role="alert">
                    <span>
                      {isZh ? '受限套餐选项读取失败，请重试。' : 'Failed to load plan options.'}
                    </span>
                    <button
                      type="button"
                      className="btn-ghost text-xs"
                      onClick={() => {
                        void plans.refetch();
                      }}
                    >
                      {text.common.retry}
                    </button>
                  </div>
                ) : staleSelectedPlan ? (
                  <span className="text-xs text-[var(--bad)]" role="alert" data-testid="cdk-stale-plan-error">
                    {isZh
                      ? '当前所选套餐已不可签发，请重新选择'
                      : 'The selected plan is no longer issuable. Please select another plan.'}
                  </span>
                ) : selectedPlan?.current_benefit_id != null ? (
                  <span className="text-xs text-[var(--muted)] tabular-nums">
                    {isZh
                      ? `待锁定权益版本：${selectedPlan.current_benefit_version_no != null ? `V${selectedPlan.current_benefit_version_no} · ` : ''}#${selectedPlan.current_benefit_id}`
                      : `Locked benefit version: ${selectedPlan.current_benefit_version_no != null ? `V${selectedPlan.current_benefit_version_no} · ` : ''}#${selectedPlan.current_benefit_id}`}
                  </span>
                ) : null}
              </label>
              <label className="grid gap-1 text-sm">
                <span>{text.adminCdk.durationDays}</span>
                <Input
                  type="number"
                  min="0"
                  step="1"
                  value={durationDays}
                  onChange={(event) => setDurationDays(event.target.value)}
                  required
                />
              </label>
            </>
          )}
          <div className="grid grid-cols-2 gap-2.5">
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.maxUses}</span>
              <Input
                type="number"
                min="1"
                step="1"
                value={maxUses}
                onChange={(event) => setMaxUses(event.target.value)}
                required
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.count}</span>
              <Input
                type="number"
                min="1"
                max="50"
                step="1"
                value={count}
                onChange={(event) => setCount(event.target.value)}
                required
              />
            </label>
          </div>
          <label className="grid gap-1 text-sm">
            <span>{text.adminCdk.batch}</span>
            <Input value={batch} onChange={(event) => setBatch(event.target.value)} />
          </label>
          <div className="api-key-limit-grid">
            <label className="grid gap-1 text-sm">
              <span>{text.adminCdk.expiresAt}</span>
              <DateTimePicker
                value={expiresAt}
                disabled={expiresNever}
                onChange={setExpiresAt}
                ariaLabel={text.adminCdk.expiresAt}
                required={!expiresNever}
              />
            </label>
            <SegmentedTabs
              variant="solid"
              size="sm"
              fullWidth
              value={expiresNever ? 'never' : 'expires'}
              ariaLabel={text.adminCdk.expiresAt}
              items={[
                { value: 'expires', label: text.adminCdk.expires },
                { value: 'never', label: text.adminCdk.never },
              ]}
              onValueChange={(next) => {
                const never = next === 'never';
                setExpiresNever(never);
                if (never) setExpiresAt('');
              }}
            />
          </div>
          {conflictNotice ? (
            <p role="alert" className="field-error m-0" data-testid="cdk-version-conflict-alert">
              {conflictNotice}
            </p>
          ) : issueError ? (
            <p role="alert" className="field-error m-0" data-testid="cdk-issue-error-alert">
              {issueError}
            </p>
          ) : null}
          <div className="confirm-modal-actions">
            <Button variant="secondary" type="button" onClick={handleClose} disabled={issue.isPending}>
              {text.common.cancel}
            </Button>
            <Button
              variant="primary"
              type="submit"
              loading={issue.isPending}
              disabled={planSubmitBlocked}
            >
              {text.adminCdk.issue}
            </Button>
          </div>
        </form>
      )}
    </DialogShell>
  );
}

function typeLabelFor(type: string, text: ReturnType<typeof useText>) {
  if (type === 'balance') return text.adminCdk.typeBalance;
  if (type === 'plan') return text.adminCdk.typePlan;
  return text.adminCdk.typeLegacy;
}
