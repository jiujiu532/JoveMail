import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleX, Info, Receipt, SearchX, Settings2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, type PaginatedResponse } from '../../../api';
import { Button } from '../../../components/ui';
import { money, providerLabel, type Order } from '../../billing/contracts';
import { isSiteRoot } from '../permissions';
import { BillingSettingsPanel } from '../components/BillingSettingsPanel';
import { OrderActionDialog, type OrderAction } from '../components/OrderActionDialog';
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
import type { DataTableColumn, DataTableRow, DataWorkbenchStatItem } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

type StatusFilter = 'all' | 'manual_review' | 'pending' | 'paid' | 'expired' | 'cancelled';

type AdminOrderFilters = {
  status: StatusFilter;
};

type AdminOrdersResponse = PaginatedResponse<Order> & {
  summary?: {
    manual_review?: number;
    paid?: number;
    pending?: number;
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

const DEFAULT_ORDER_FILTERS: AdminOrderFilters = {
  status: 'all',
};

const ORDER_FILTER_OPTIONS = {
  status: STATUS_FILTERS,
} as const;

export function AdminOrdersPage() {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const user = useSessionUser();
  const root = Boolean(user && isSiteRoot(user));
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';

  const urlState = useTableUrlState<AdminOrderFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_ORDER_FILTERS,
    filterOptions: ORDER_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
  });

  const statusFilter = urlState.filters.status;
  const [action, setAction] = useState<OrderAction | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);

  // 同键手动刷新由 TanStack Query 原生保留 orders.data；不使用跨条件 placeholderData，防止跨范围/跨账号数据残留与过渡帧误选
  const orders = useQuery({
    queryKey: [
      ...queryKeys.admin.ordersRoot,
      accountScope,
      statusFilter,
      urlState.page,
      urlState.pageSize,
      urlState.search,
      urlState.createdFrom,
      urlState.createdBefore,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(urlState.page),
        per_page: String(urlState.pageSize),
      });
      if (statusFilter !== 'all') params.set('status', statusFilter);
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
        label: status === 'all' ? text.admin.orders.filterAll : text.billing.statusLabels[status] || status,
      })),
    [text]
  );

  const rawItems = useMemo(() => orders.data?.items ?? [], [orders.data?.items]);
  const hasServerSummary = Boolean(orders.data?.summary);
  const normalizedSearch = urlState.search.trim().toLowerCase();
  const hasSearchOrTimeFilter = Boolean(normalizedSearch) || Boolean(urlState.timeRange);
  // T06 后端查询契约落地前（无 summary 字段），对搜索词与秒级创建时间执行诚实本页过滤，避免返回无关记录误导用户
  const usesLocalFallbackFilter = !hasServerSummary && hasSearchOrTimeFilter;
  const showMultiPageLocalNotice =
    usesLocalFallbackFilter && !orders.isError && (orders.data?.total_pages ?? 1) > 1;

  const items = useMemo(() => {
    if (!usesLocalFallbackFilter) return rawItems;
    return rawItems.filter((order) => {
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
  }, [normalizedSearch, rawItems, urlState.timeRange, usesLocalFallbackFilter]);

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
    urlState.search,
    urlState.createdFrom,
    urlState.createdBefore,
  ].join('|');

  const resolvedMatchingCount = useMemo(() => {
    if (orders.isError || orders.isPlaceholderData || !orders.data) return null;
    if (usesLocalFallbackFilter) {
      return isCompleteSinglePageDataset ? items.length : null;
    }
    return orders.data.total;
  }, [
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
    orders.isError;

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
      { key: 'order_no', header: text.billing.colOrderNo, minWidth: '11rem', hideable: false, mobileTitle: true },
      { key: 'user', header: text.admin.orders.colUser, minWidth: '10.5rem', mobileSubtitle: true },
      { key: 'plan', header: isZh ? '项目' : 'Item', width: '7.5rem' },
      { key: 'amount', header: text.billing.colAmount, align: 'right', width: '7rem' },
      { key: 'status', header: text.billing.colStatus, align: 'center', width: '7.5rem', mobileBadge: true },
      { key: 'provider', header: text.billing.colProvider, align: 'center', width: '7.5rem' },
      { key: 'created', header: text.billing.colTime, align: 'right', width: '7.5rem' },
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
        order.kind === 'topup' ? (isZh ? '余额充值' : 'Wallet top-up') : order.plan_name || `#${order.plan_id}`,
        <span className="tabular-nums" key="amount">
          {money(order.amount_cents)}
        </span>,
        <OrderStatusPill key="status" status={order.status} />,
        providerLabel(order.provider, !isZh),
        relativeTime(order.created_at),
        order.status === 'manual_review' && order.provider === 'manual' ? (
          <div key="actions" className="table-actions">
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
        ) : root && order.status === 'paid' && order.kind === 'plan' ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={orders.isFetching || Boolean(action)}
            onClick={() => setAction({ kind: 'compensate', order })}
          >
            {isZh ? '服务补偿' : 'Service credit'}
          </Button>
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
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    selection.clearSelection();
    setResetVersion((v) => v + 1);
  };

  const isSinglePageFilteredZero =
    usesLocalFallbackFilter && isCompleteSinglePageDataset && items.length === 0;
  const effectivePage =
    orders.isError || isSinglePageFilteredZero ? 1 : (orders.data?.page || urlState.page);
  const effectiveTotalPages =
    orders.isError || isSinglePageFilteredZero ? 1 : (orders.data?.total_pages || 1);
  const effectiveTotalItems = orders.isError
    ? undefined
    : isSinglePageFilteredZero
      ? 0
      : resolvedMatchingCount ?? undefined;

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
          }
          hasActiveFilters={hasActiveFilter}
          onReset={handleResetAll}
          resetLabel={text.common.reset}
          actions={
            root ? (
              <>
                <Button size="sm" variant="secondary" onClick={() => setAction({ kind: 'settle' })}>
                  {isZh ? '交付结算' : 'Settle delivery'}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon={<Settings2 size={14} />}
                  onClick={() => setSettingsOpen(true)}
                >
                  {isZh ? '支付配置' : 'Payment settings'}
                </Button>
              </>
            ) : undefined
          }
          stats={statItems}
          statsAriaLabel={isZh ? '订单统计摘要' : 'Order summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '订单统计不可用' : 'Order stats unavailable'}
          statsExtra={<InfoTip wide text={text.admin.orders.desc} />}
          refreshing={isRefreshing}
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
                  ? '当前搜索、状态或创建时间条件下没有匹配的记录，可调整筛选或一键重置。'
                  : 'No orders match the current query, status, or time range. Adjust filters or reset.'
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

        {/* 仅展示本页勾选与跨页匹配双计数上下文，不开放尚未交付的导出或批量写入动作；错误/占位态收起无效 Dock */}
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
        </BulkActionDock>
      </div>

      {root && settingsOpen ? <BillingSettingsPanel close={() => setSettingsOpen(false)} /> : null}
      {action && (root || action.kind === 'approve' || action.kind === 'reject') ? (
        <OrderActionDialog action={action} close={() => setAction(null)} />
      ) : null}
    </AdminPageFrame>
  );
}
