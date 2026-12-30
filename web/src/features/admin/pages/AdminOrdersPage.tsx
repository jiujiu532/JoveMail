import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDownWideNarrow,
  ArrowLeftRight,
  ArrowUpNarrowWide,
  CheckCircle2,
  CircleX,
  Info,
  Receipt,
  SearchX,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, type PaginatedResponse } from '../../../api';
import { Button } from '../../../components/ui';
import { money, providerLabel } from '../../billing/contracts';
import { hasAdminPermission, isSiteRoot } from '../permissions';
import {
  OrderActionDialog,
  type AdminOrderActionTarget,
  type OrderAction,
} from '../components/OrderActionDialog';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { queryKeys } from '../../../lib/queryKeys';
import { relativeTime } from '../../../lib/display';
import { matchesTimeRange } from '../../../lib/timeRange';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableSelection } from '../../../hooks/useTableSelection';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import {
  BulkActionDock,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  InfoTip,
  OrderStatusPill,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
} from '../../../components/shared';
import type {
  DataTableColumn,
  DataTableRow,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { ExportHistoryDrawer, ExportSplitButton, useTableExport } from '../../exports';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

type StatusFilter = 'all' | 'manual_review' | 'pending' | 'paid' | 'expired' | 'cancelled';
type KindFilter = 'all' | 'plan' | 'topup';
type ProviderFilter = 'all' | 'manual' | 'epay' | 'epusdt' | 'wallet';
type OrderSortKey = 'created_at' | 'amount_cents' | 'status' | 'order_no';

type AdminOrderFilters = {
  status: StatusFilter;
  kind: KindFilter;
  provider: ProviderFilter;
};

type AdminOrdersResponse = PaginatedResponse<AdminOrderActionTarget> & {
  summary?: {
    total?: number;
    manual_review?: number;
    paid?: number;
    pending?: number;
    expired?: number;
    cancelled?: number;
  };
  eligible_counts?: {
    manual_review?: number;
    compensatable?: number;
  };
};

const STATUS_FILTERS: readonly StatusFilter[] = [
  'all',
  'manual_review',
  'pending',
  'paid',
  'expired',
  'cancelled',
];

const KIND_FILTERS: readonly KindFilter[] = ['all', 'plan', 'topup'];

const PROVIDER_FILTERS: readonly ProviderFilter[] = ['all', 'manual', 'epay', 'epusdt', 'wallet'];

const ORDER_SORT_KEYS: readonly OrderSortKey[] = ['created_at', 'amount_cents', 'status', 'order_no'];

const SORT_KEY_TO_COLUMN_KEY: Record<OrderSortKey, string> = {
  created_at: 'created',
  amount_cents: 'amount',
  status: 'status',
  order_no: 'order_no',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, OrderSortKey> = {
  created: 'created_at',
  amount: 'amount_cents',
  status: 'status',
  order_no: 'order_no',
};

const ORDER_EXPORT_COLUMN_KEY_MAP: Readonly<Record<string, string | null>> = {
  select: null,
  order_no: 'order_no',
  user: 'user_email',
  plan: 'plan_name',
  amount: 'amount_cents',
  status: 'status',
  provider: 'provider',
  created: 'created_at',
  actions: null,
};

const DEFAULT_ORDER_FILTERS: AdminOrderFilters = {
  status: 'all',
  kind: 'all',
  provider: 'all',
};

const ORDER_FILTER_OPTIONS = {
  status: STATUS_FILTERS,
  kind: KIND_FILTERS,
  provider: PROVIDER_FILTERS,
} as const;

function formatOrderProvider(provider: string, isZh: boolean, epusdtLabel?: string): string {
  if (provider === 'epusdt') return epusdtLabel || 'USDT';
  return providerLabel(provider, !isZh);
}

/** 订单各排序字段的语义默认方向（时间/金额默认降序，状态/单号默认升序） */
function defaultOrderSortDirection(sortKey: OrderSortKey): 'asc' | 'desc' {
  if (sortKey === 'status' || sortKey === 'order_no') return 'asc';
  return 'desc';
}

export function AdminOrdersPage() {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const navigatePath = useAppStore((state) => state.navigatePath);
  const user = useSessionUser();
  const root = Boolean(user && isSiteRoot(user));
  const canViewTransactions = Boolean(user && hasAdminPermission(user, 'transactions'));
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';

  const urlState = useTableUrlState<AdminOrderFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_ORDER_FILTERS,
    filterOptions: ORDER_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: ORDER_SORT_KEYS,
  });

  const statusFilter = urlState.filters.status;
  const kindFilter = urlState.filters.kind;
  const providerFilter = urlState.filters.provider;
  const orderSortKey: OrderSortKey = ORDER_SORT_KEYS.includes(urlState.sort as OrderSortKey)
    ? (urlState.sort as OrderSortKey)
    : 'created_at';
  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[orderSortKey],
      direction: urlState.direction,
    }),
    [orderSortKey, urlState.direction]
  );

  const [action, setAction] = useState<OrderAction | null>(null);
  const [resetVersion, setResetVersion] = useState(0);

  // 同键手动刷新由 TanStack Query 原生保留 orders.data；不使用跨条件 placeholderData，防止跨范围/跨账号数据残留与过渡帧误选
  const orders = useQuery({
    queryKey: [
      ...queryKeys.admin.ordersRoot,
      accountScope,
      statusFilter,
      kindFilter,
      providerFilter,
      urlState.page,
      urlState.pageSize,
      urlState.search,
      urlState.createdFrom,
      urlState.createdBefore,
      orderSortKey,
      urlState.direction,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(urlState.page),
        per_page: String(urlState.pageSize),
        sort: orderSortKey,
        direction: urlState.direction,
      });
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (kindFilter !== 'all') params.set('kind', kindFilter);
      if (providerFilter !== 'all') params.set('provider', providerFilter);
      if (urlState.search.trim()) params.set('q', urlState.search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return api<AdminOrdersResponse>(`/api/admin/orders?${params.toString()}`, { signal });
    },
  });

  // 越界页码自动用 replace 纠回最后有效页（排除占位过渡态）
  useEffect(() => {
    if (orders.isFetching || orders.isError || orders.isPlaceholderData || !orders.data) return;
    const lastValidPage = Math.max(1, orders.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [orders.data, orders.isError, orders.isFetching, orders.isPlaceholderData, urlState]);

  const statusOptions = useMemo(
    () =>
      STATUS_FILTERS.map((status) => ({
        value: status,
        label:
          status === 'all'
            ? isZh
              ? '全部状态'
              : 'All statuses'
            : text.billing.statusLabels[status] || status,
      })),
    [isZh, text]
  );

  const kindOptions = useMemo(
    () =>
      KIND_FILTERS.map((kind) => ({
        value: kind,
        label:
          kind === 'all'
            ? isZh
              ? '全部类型'
              : 'All types'
            : kind === 'plan'
              ? isZh
                ? '套餐购买'
                : 'Plan'
              : isZh
                ? '余额充值'
                : 'Wallet top-up',
      })),
    [isZh]
  );

  const providerOptions = useMemo(
    () =>
      PROVIDER_FILTERS.map((provider) => ({
        value: provider,
        label:
          provider === 'all'
            ? isZh
              ? '全部渠道'
              : 'All channels'
            : formatOrderProvider(provider, isZh, text.billing.providerLabels.epusdt),
      })),
    [isZh, text]
  );

  const rawItems = useMemo(() => orders.data?.items ?? [], [orders.data?.items]);
  const hasServerSummary = Boolean(orders.data?.summary);
  const normalizedSearch = urlState.search.trim().toLowerCase();
  const hasLocalFallbackCondition =
    Boolean(normalizedSearch) ||
    Boolean(urlState.timeRange) ||
    kindFilter !== 'all' ||
    providerFilter !== 'all';
  // 仅当旧 mock 未返回 summary 时执行本页诚实兜底过滤；T06 真实后端恒返回 summary，100% 信任服务端明细与统计
  const usesLocalFallbackFilter = !hasServerSummary && hasLocalFallbackCondition;
  const showMultiPageLocalNotice =
    usesLocalFallbackFilter && !orders.isError && (orders.data?.total_pages ?? 1) > 1;

  const items = useMemo(() => {
    if (!usesLocalFallbackFilter) return rawItems;
    return rawItems.filter((order) => {
      if (kindFilter !== 'all' && order.kind !== kindFilter) {
        return false;
      }
      if (providerFilter !== 'all' && order.provider !== providerFilter) {
        return false;
      }
      if (urlState.timeRange && !matchesTimeRange(order.created_at, urlState.timeRange)) {
        return false;
      }
      if (!normalizedSearch) return true;
      return (
        order.order_no.toLowerCase().includes(normalizedSearch) ||
        (order.user_email || '').toLowerCase().includes(normalizedSearch) ||
        String(order.user_id).includes(normalizedSearch) ||
        (order.provider_trade_no || '').toLowerCase().includes(normalizedSearch)
      );
    });
  }, [kindFilter, normalizedSearch, providerFilter, rawItems, urlState.timeRange, usesLocalFallbackFilter]);

  const isCompleteSinglePageDataset = Boolean(
    orders.data &&
      !orders.isError &&
      !orders.isPlaceholderData &&
      (orders.data.page || urlState.page) === 1 &&
      (orders.data.total_pages || 1) <= 1 &&
      rawItems.length === orders.data.total
  );

  const pageItemIds = useMemo(() => items.map((item) => item.id), [items]);
  const selectionScopeKey = [
    accountScope,
    urlState.page,
    urlState.pageSize,
    statusFilter,
    kindFilter,
    providerFilter,
    urlState.search,
    urlState.createdFrom,
    urlState.createdBefore,
    orderSortKey,
    urlState.direction,
  ].join('|');

  const resolvedMatchingCount = useMemo(() => {
    if (orders.isError || orders.isPlaceholderData || !orders.data) return null;
    if (usesLocalFallbackFilter) {
      return isCompleteSinglePageDataset ? items.length : null;
    }
    if (hasServerSummary && orders.data.summary?.total !== undefined) {
      return orders.data.summary.total;
    }
    return orders.data.total;
  }, [
    hasServerSummary,
    isCompleteSinglePageDataset,
    items.length,
    orders.data,
    orders.isError,
    orders.isPlaceholderData,
    usesLocalFallbackFilter,
  ]);

  const handleMembersInvalidated = useCallback(
    (clearedCount: number) => {
      toast.info(
        isZh
          ? `当前页订单已变化，已清空 ${clearedCount} 条勾选`
          : `Current page orders changed — cleared ${clearedCount} selected items`
      );
    },
    [isZh]
  );

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: resolvedMatchingCount,
    scopeKey: selectionScopeKey,
    loading: orders.isLoading || orders.isFetching,
    error: orders.isError,
    isPlaceholderData: orders.isPlaceholderData,
    scopeActionsPaused: urlState.scopeActionsPaused,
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
    orders.isLoading ||
    orders.isFetching ||
    orders.isPlaceholderData ||
    orders.isError ||
    urlState.scopeActionsPaused;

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
        mobileHidden: true,
      },
      {
        key: 'order_no',
        header: text.billing.colOrderNo,
        minWidth: '11rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      { key: 'user', header: text.admin.orders.colUser, minWidth: '10.5rem', mobileSubtitle: true },
      { key: 'plan', header: isZh ? '项目' : 'Item', width: '7.5rem' },
      { key: 'amount', header: text.billing.colAmount, align: 'right', width: '7rem', sortable: true },
      {
        key: 'status',
        header: text.billing.colStatus,
        align: 'center',
        width: '7.5rem',
        sortable: true,
        mobileBadge: true,
      },
      { key: 'provider', header: text.billing.colProvider, align: 'center', width: '7.5rem' },
      { key: 'created', header: text.billing.colTime, align: 'right', width: '7.5rem', sortable: true },
      {
        key: 'actions',
        role: 'actions',
        header: text.admin.orders.colAction,
        align: 'right',
        minWidth: '10rem',
        hideable: false,
      },
    ],
    [
      isZh,
      selection,
      selectionInputsDisabled,
      text,
      workbenchCopy.deselectCurrentPage,
      workbenchCopy.selectCurrentPage,
    ]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-orders',
    mode: 'admin',
    userId: user?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'compact',
  });

  const isSinglePageFilteredZero =
    usesLocalFallbackFilter && isCompleteSinglePageDataset && items.length === 0;
  const effectivePage =
    orders.isError || isSinglePageFilteredZero ? 1 : (orders.data?.page || urlState.page);
  const effectiveTotalPages =
    orders.isError || isSinglePageFilteredZero ? 1 : Math.max(1, orders.data?.total_pages || 1);
  const effectiveTotalItems = orders.isError
    ? undefined
    : isSinglePageFilteredZero
      ? 0
      : resolvedMatchingCount ?? undefined;

  const getExportFilters = useCallback((): Record<string, unknown> => {
    const filters: Record<string, unknown> = {};
    if (statusFilter !== 'all') filters.status = statusFilter;
    if (kindFilter !== 'all') filters.kind = kindFilter;
    if (providerFilter !== 'all') filters.provider = providerFilter;
    const committedQ = urlState.search.trim();
    if (committedQ) filters.q = committedQ;
    if (urlState.createdFrom) filters.created_from = urlState.createdFrom;
    if (urlState.createdBefore) filters.created_before = urlState.createdBefore;
    return filters;
  }, [
    kindFilter,
    providerFilter,
    statusFilter,
    urlState.createdBefore,
    urlState.createdFrom,
    urlState.search,
  ]);

  const getExportQueryMeta = useCallback(
    () => ({
      page: effectivePage,
      perPage: urlState.pageSize,
      sort: orderSortKey,
      direction: urlState.direction,
    }),
    [effectivePage, orderSortKey, urlState.direction, urlState.pageSize]
  );

  const exportModel = useTableExport({
    resource: 'admin_orders',
    columnOrder: viewPrefs.columnOrder,
    hiddenColumnKeys: viewPrefs.hiddenColumnKeys,
    columnKeyMap: ORDER_EXPORT_COLUMN_KEY_MAP,
    getFilters: getExportFilters,
    getQueryMeta: getExportQueryMeta,
    selectedIds: selection.selectedIds,
    matchingCount: resolvedMatchingCount,
    scopeActionsPaused: urlState.scopeActionsPaused,
  });

  const statsUnavailable =
    orders.isError || orders.isPlaceholderData || (orders.isLoading && !orders.data);
  const isRefreshing = orders.isFetching && !orders.isLoading && Boolean(orders.data);

  // Q23b / T05.2：仅当服务端提供全量 summary，或已证实单页即为完整无过滤全集时展示分项计数，严禁用单页切片冒充全集
  const canShowCompleteBreakdown =
    !statsUnavailable && (hasServerSummary || (isCompleteSinglePageDataset && !usesLocalFallbackFilter));

  const statItems = useMemo<DataWorkbenchStatItem[]>(() => {
    const manualReviewValue = !canShowCompleteBreakdown
      ? null
      : hasServerSummary
        ? (orders.data?.summary?.manual_review ?? null)
        : rawItems.filter((item) => item.status === 'manual_review').length;
    const paidValue = !canShowCompleteBreakdown
      ? null
      : hasServerSummary
        ? (orders.data?.summary?.paid ?? null)
        : rawItems.filter((item) => item.status === 'paid').length;
    const pendingValue = !canShowCompleteBreakdown
      ? null
      : hasServerSummary
        ? (orders.data?.summary?.pending ?? null)
        : rawItems.filter((item) => item.status === 'pending').length;

    return [
      {
        key: 'total',
        label: isZh ? '总订单' : 'Total',
        value: resolvedMatchingCount,
        tone: 'neutral',
      },
      {
        key: 'manual_review',
        label: isZh ? '待审核' : 'Pending review',
        value: manualReviewValue,
        tone: 'warn',
      },
      {
        key: 'paid',
        label: isZh ? '已支付' : 'Paid',
        value: paidValue,
        tone: 'good',
      },
      {
        key: 'pending',
        label: isZh ? '待支付' : 'Unpaid',
        value: pendingValue,
        tone: 'neutral',
      },
    ];
  }, [
    canShowCompleteBreakdown,
    hasServerSummary,
    isZh,
    orders.data?.summary,
    rawItems,
    resolvedMatchingCount,
  ]);

  const rows: DataTableRow[] = items.map((order) => {
    const rowSelected = selection.isSelected(order.id);
    return {
      key: order.id,
      selected: rowSelected,
      cells: [
        <input
          key="select"
          type="checkbox"
          checked={rowSelected}
          disabled={selectionInputsDisabled}
          aria-label={workbenchCopy.selectRow(order.order_no)}
          onChange={(event) => {
            const native = event.nativeEvent as MouseEvent;
            selection.toggleRow(order.id, { shiftKey: Boolean(native.shiftKey) });
          }}
        />,
        <div key="no" className="grid gap-1">
          <code>{order.order_no}</code>
          {order.rejection_reason ? (
            <span className="whitespace-normal break-all text-xs text-[var(--bad)]">
              {order.rejection_reason}
            </span>
          ) : null}
        </div>,
        <span key="user" className="font-medium">
          {order.user_email || `#${order.user_id}`}
        </span>,
        <div key="item" className="flex flex-wrap items-center gap-1.5">
          <span>
            {order.kind === 'topup'
              ? isZh
                ? '余额充值'
                : 'Wallet top-up'
              : order.display_label_at_sale || order.plan_name || `#${order.plan_id}`}
          </span>
          {order.kind === 'plan' && order.benefit_version_no != null && order.benefit_version_no > 0 ? (
            <span className="mail-inline-chip tabular-nums">V{order.benefit_version_no}</span>
          ) : null}
        </div>,
        <span className="tabular-nums" key="amount">
          {money(order.amount_cents)}
        </span>,
        <OrderStatusPill key="status" status={order.status} />,
        formatOrderProvider(order.provider, isZh, text.billing.providerLabels.epusdt),
        relativeTime(order.created_at),
        order.status === 'manual_review' && order.provider === 'manual' ? (
          <div
            key="actions"
            className="table-actions"
            data-action-group="manual-review"
            aria-label={isZh ? '人工审核操作' : 'Manual review actions'}
          >
            <Button
              size="sm"
              variant="ghost"
              disabled={orders.isFetching || Boolean(action)}
              onClick={() => setAction({ kind: 'approve', order })}
              leadingIcon={<CheckCircle2 size={14} />}
            >
              {isZh ? '核准' : 'Approve'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={orders.isFetching || Boolean(action)}
              onClick={() => setAction({ kind: 'reject', order })}
              leadingIcon={<CircleX size={14} />}
            >
              {isZh ? '拒绝' : 'Reject'}
            </Button>
          </div>
        ) : root && order.status === 'paid' && order.kind === 'plan' && order.amount_cents > 0 ? (
          <div
            key="actions-credit"
            className="table-actions"
            data-action-group="service-credit"
          >
            <Button
              size="sm"
              variant="ghost"
              disabled={orders.isFetching || Boolean(action)}
              title={
                isZh
                  ? 'Root 专属：独立向用户钱包入账补偿，累计不超过原单实付'
                  : 'Root only: issue an independent wallet credit capped at original order payment'
              }
              onClick={() => setAction({ kind: 'compensate', order })}
            >
              {isZh ? '服务补偿' : 'Service credit'}
            </Button>
          </div>
        ) : (
          <span key="no-action" className="text-xs text-[var(--muted)]">
            —
          </span>
        ),
      ],
    };
  });

  const hasActiveFilter =
    statusFilter !== 'all' ||
    kindFilter !== 'all' ||
    providerFilter !== 'all' ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    selection.clearSelection();
    setResetVersion((v) => v + 1);
  };

  const handleSortSelect = (next: string) => {
    const nextKey: OrderSortKey = ORDER_SORT_KEYS.includes(next as OrderSortKey)
      ? (next as OrderSortKey)
      : 'created_at';
    urlState.setSort(nextKey, defaultOrderSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(orderSortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = orderSortKey !== 'created_at' || urlState.direction !== 'desc';

  return (
    <AdminPageFrame title={text.page['admin-orders']}>
      <div className="admin-ledger-stack dwb-workspace" id="admin-orders">
        <DataWorkbenchToolbar
          ariaLabel={text.admin.orders.title}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={urlState.timeRange}
              onChange={(nextRange) => urlState.setTimeRange(nextRange)}
              ariaLabel={isZh ? '按订单创建时间筛选' : 'Filter by order creation time'}
            />
          }
          search={{
            value: urlState.search,
            onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
            resetVersion,
            placeholder: isZh
              ? '搜索单号、流水号、用户邮箱或 ID...'
              : 'Search order no, payment ref, user email or ID...',
            ariaLabel: isZh ? '搜索订单记录' : 'Search orders',
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={
                  statusFilter !== 'all' ? 'console-toolbar-select is-active' : 'console-toolbar-select'
                }
                value={statusFilter}
                options={statusOptions}
                ariaLabel={text.billing.colStatus}
                onChange={(value) => urlState.setFilter('status', value as StatusFilter)}
              />
              <SelectDropdown
                size="sm"
                className={
                  kindFilter !== 'all' ? 'console-toolbar-select is-active' : 'console-toolbar-select'
                }
                value={kindFilter}
                options={kindOptions}
                ariaLabel={isZh ? '订单类型' : 'Order type'}
                onChange={(value) => urlState.setFilter('kind', value as KindFilter)}
              />
              <SelectDropdown
                size="sm"
                className={
                  providerFilter !== 'all' ? 'console-toolbar-select is-active' : 'console-toolbar-select'
                }
                value={providerFilter}
                options={providerOptions}
                ariaLabel={text.billing.colProvider}
                onChange={(value) => urlState.setFilter('provider', value as ProviderFilter)}
              />
            </>
          }
          hasActiveFilters={hasActiveFilter}
          onReset={handleResetAll}
          resetLabel={text.common.reset}
          actions={
            canViewTransactions || exportModel.canExport ? (
              <>
                <ExportSplitButton {...exportModel.toolbarButtonProps} />
                {canViewTransactions ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    leadingIcon={<ArrowLeftRight size={14} />}
                    data-orders-transactions-link="true"
                    onClick={() => navigatePath('/admin/billing/transactions')}
                  >
                    {isZh ? '查看资金流水' : 'View transactions'}
                  </Button>
                ) : null}
              </>
            ) : undefined
          }
          stats={statItems}
          statsAriaLabel={isZh ? '订单统计摘要' : 'Order summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '订单统计不可用' : 'Order stats unavailable'}
          statsExtra={
            <InfoTip
              wide
              text={
                isZh
                  ? '订单页仅处理订单人工审核（核准/拒绝）与 Root 专属服务补偿（独立入账钱包且累计不超过原单实付）；钱包交付核实请在资金流水页处理，计费与支付配置已独立拆页。'
                  : 'Orders handles manual review (approve/reject) and Root-only service credits (independent wallet credit capped at original payment). Wallet delivery verification lives in Transactions; billing rules and payment settings have dedicated Root pages.'
              }
            />
          }
          refreshing={isRefreshing}
          sortControl={
            <div className="inline-flex items-center gap-1">
              <SelectDropdown
                size="sm"
                align="end"
                className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
                value={orderSortKey}
                ariaLabel={isZh ? '订单排序方式' : 'Sort orders'}
                onChange={handleSortSelect}
                options={[
                  { value: 'created_at', label: isZh ? '按创建时间' : 'By created time' },
                  { value: 'amount_cents', label: isZh ? '按金额' : 'By amount' },
                  { value: 'status', label: isZh ? '按状态' : 'By status' },
                  { value: 'order_no', label: isZh ? '按订单号' : 'By order no.' },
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
            void orders.refetch();
          }}
          refreshDisabled={orders.isLoading}
          refreshLabel={text.common.refresh}
        />

        {showMultiPageLocalNotice ? (
          <div className="dwb-local-filter-notice" role="status" data-local-filter-notice="true">
            <Info size={14} aria-hidden="true" />
            <span>
              {isZh
                ? '当前仅在已加载页内执行关键词与创建时间过滤；跨页全量检索与统计将在服务端查询能力启用后生效。'
                : 'Keyword and creation-time filters are currently applied to the loaded page only; cross-page search and full summary await server query support.'}
            </span>
          </div>
        ) : null}

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.orders.title}
            density={viewPrefs.density}
            emptyLabel={
              hasActiveFilter
                ? isZh
                  ? '没有符合条件的订单记录'
                  : 'No matching orders'
                : text.admin.orders.empty
            }
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveFilter ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Receipt size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveFilter
                ? isZh
                  ? '当前搜索、状态、类型、渠道或创建时间条件下没有匹配的记录，可调整筛选或一键重置。'
                  : 'No orders match the current query, status, type, channel, or time range. Adjust filters or reset.'
                : text.admin.orders.desc
            }
            emptyAction={
              hasActiveFilter ? (
                <button className="btn-ghost" type="button" onClick={handleResetAll}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={orders.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={orders.isError}
            errorLabel={isZh ? '订单读取失败' : 'Unable to load orders'}
            retryLabel={text.common.retry}
            onRetry={() => {
              void orders.refetch();
            }}
            retryPending={orders.isFetching}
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
                mappedSort === orderSortKey
                  ? nextSort.direction
                  : defaultOrderSortDirection(mappedSort);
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
            disabled={orders.isError}
            onPageChange={urlState.setPage}
            rowsPerPage={urlState.pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>

        {/* 本页勾选与跨页匹配双计数上下文 + T16 受控快照导出所选（不提供批量写入）；错误/占位态收起无效 Dock */}
        <BulkActionDock
          count={orders.isError || orders.isPlaceholderData ? 0 : selection.selectedCount}
          onClear={selection.clearSelection}
          disabled={!selection.canRunSelectionAction}
          clearDisabled={false}
        >
          <span className="text-xs text-[var(--muted)] tabular-nums" data-testid="orders-dock-matching">
            {selection.matchingCount !== null
              ? workbenchCopy.matchingSummary(selection.matchingCount)
              : isZh
                ? '仅针对当前页已勾选记录'
                : 'Current-page selection only'}
          </span>
          <ExportSplitButton
            {...exportModel.dockButtonProps}
            disabled={exportModel.dockButtonProps.disabled || !selection.canRunSelectionAction}
          />
        </BulkActionDock>
      </div>

      {action && (root || action.kind === 'approve' || action.kind === 'reject') ? (
        <OrderActionDialog action={action} close={() => setAction(null)} />
      ) : null}

      <ExportHistoryDrawer {...exportModel.historyDrawerProps} />
    </AdminPageFrame>
  );
}
