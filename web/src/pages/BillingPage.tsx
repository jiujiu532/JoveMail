import { useEffect, useMemo, useState } from 'react';
import { useIsMutating, useQueryClient } from '@tanstack/react-query';
import { FileCheck2, ReceiptText, RefreshCw, Search, SearchX, X } from 'lucide-react';
import { toast } from 'sonner';
import { useText } from '../locales';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { relativeTime } from '../lib/display';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { Button, PageHeader } from '../components/ui';
import {
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DateTimeRangePicker,
  IconButton,
  OrderStatusPill,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SearchScopeNotice,
  SelectDropdown,
  type DataTableColumn,
  type DataTableRow,
  type SelectDropdownOption
} from '../components/shared';
import {
  money,
  providerLabel,
  reasonLabel,
  type BillingTimelineCategory,
  type BillingTimelineItem,
  type BillingTimelineStatus
} from '../features/billing/contracts';
import { MANUAL_CLAIM_MUTATION_KEY, ManualClaimDialog } from '../features/billing/ManualClaimDialog';
import { refreshBilling, useBillingTimeline, useWallet } from '../features/billing/queries';
import { WalletSummary } from '../features/billing/WalletSummary';
import '../styles/admin.css';
import '../styles/automation.css';
import '../styles/billing-workbench.css';

const BILLING_CATEGORY_OPTIONS: readonly BillingTimelineCategory[] = ['all', 'orders', 'wallet', 'api_calls'];
const BILLING_STATUS_OPTIONS: readonly BillingTimelineStatus[] = ['all', 'pending', 'manual_review', 'completed', 'cancelled'];
const DEFAULT_BILLING_FILTERS: { category: BillingTimelineCategory; status: BillingTimelineStatus } = {
  category: 'all',
  status: 'all'
};

function delta(value: number, isMoney = false) {
  if (!Number.isSafeInteger(value) || value === 0) return '—';
  return (
    <span className={`font-semibold tabular-nums ${value < 0 ? 'text-[var(--bad)]' : 'text-[var(--good)]'}`}>
      {value < 0 ? '−' : '+'}{isMoney ? money(Math.abs(value)) : Math.abs(value).toLocaleString()}
    </span>
  );
}

function formatApiKeyLabel(item: BillingTimelineItem) {
  if (!item.api_key_id) return item.api_key_name || '';
  return item.api_key_name
    ? `${item.api_key_name} · Key #${item.api_key_id}`
    : `Key #${item.api_key_id}`;
}

function timelineSourceLabel(item: BillingTimelineItem, en: boolean) {
  if (item.record_type === 'order') {
    return providerLabel(item.provider || '', en) || (en ? 'Order' : '订单');
  }
  if (item.record_type === 'api_call_summary' || item.reason === 'api_call') {
    return en ? 'API key' : 'API 密钥';
  }
  switch (item.reason) {
    case 'cdk_redeem':
      return en ? 'CDK' : '兑换码';
    case 'exchange':
    case 'auto_exchange':
      return en ? 'Exchange' : '余额兑换';
    case 'donate_reward':
      return en ? 'Donation' : '捐域奖励';
    case 'refund':
    case 'compensation':
    case 'manual_adjust':
      return en ? 'Platform' : '平台结算';
    case 'rental':
    case 'domain_purchase':
    case 'delivery':
    case 'plan_purchase':
      return en ? 'Wallet' : '余额消费';
    case 'topup':
      return item.provider ? providerLabel(item.provider, en) : (en ? 'Top-up' : '余额充值');
    default:
      return item.provider ? providerLabel(item.provider, en) : (en ? 'Account' : '账户');
  }
}

function renderAmountCell(item: BillingTimelineItem, en: boolean) {
  if (Number.isSafeInteger(item.delta_cents) && item.delta_cents !== 0) {
    return delta(item.delta_cents, true);
  }
  if (item.record_type === 'order' && Number.isSafeInteger(item.amount_cents) && item.amount_cents > 0) {
    if (item.status === 'paid' || item.status === 'completed') {
      return (
        <span className="billing-paid-amount">
          {en ? 'Paid ' : '实付 '}{money(item.amount_cents)}
        </span>
      );
    }
    return <span className="text-[var(--muted)] tabular-nums">{money(item.amount_cents)}</span>;
  }
  return '—';
}

function renderStatusCell(item: BillingTimelineItem, en: boolean) {
  if (item.status === 'completed') {
    return <span className="status-pill status-ok">{en ? 'Completed' : '已完成'}</span>;
  }
  return <OrderStatusPill status={item.status} />;
}

export function BillingPage() {
  const text = useText();
  const en = useAppStore(s => s.language) === 'en-US';
  const client = useQueryClient();
  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    search,
    setSearch,
    filters,
    setFilters,
    createdFrom,
    createdBefore,
    timeRange,
    setTimeRange,
    resetAll,
    clampPage,
    missingSearchKeyword,
    queryScopeDegraded,
    confirmBroadenedScope
  } = useTableUrlState<{ category: BillingTimelineCategory; status: BillingTimelineStatus }>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_BILLING_FILTERS,
    filterOptions: {
      category: BILLING_CATEGORY_OPTIONS,
      status: BILLING_STATUS_OPTIONS
    },
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before'
  });

  const [searchDraft, setSearchDraft] = useState(search);
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const [claimDialogOpen, setClaimDialogOpen] = useState(false);
  const [claimInitialOrderNo, setClaimInitialOrderNo] = useState<string | undefined>(undefined);

  useEffect(() => {
    setSearchDraft(search);
  }, [search]);

  const category = filters.category;
  const statusFilter = filters.status;
  const claimPending = useIsMutating({ mutationKey: MANUAL_CLAIM_MUTATION_KEY }) > 0;
  const effectiveStatus: BillingTimelineStatus = category === 'api_calls' ? 'all' : statusFilter;

  const balance = useWallet(1);
  const timeline = useBillingTimeline({
    page,
    perPage: pageSize,
    category,
    status: effectiveStatus,
    q: search,
    createdFrom,
    createdBefore
  });

  useEffect(() => {
    if (timeline.isSuccess && timeline.data) {
      clampPage(timeline.data.total_pages || 1);
    }
  }, [clampPage, timeline.data, timeline.isSuccess]);

  const openClaimDialog = (orderNo?: string) => {
    if (claimPending) return;
    setClaimInitialOrderNo(orderNo?.trim() || undefined);
    setClaimDialogOpen(true);
  };

  const closeClaimDialog = () => {
    setClaimDialogOpen(false);
    setClaimInitialOrderNo(undefined);
  };

  const submitSearch = (nextKeyword: string) => {
    const trimmed = nextKeyword.trim();
    setSearchDraft(trimmed);
    setSearch(trimmed);
  };

  const handleCategoryChange = (value: string) => {
    const next = value as BillingTimelineCategory;
    setFilters((current) => ({
      ...current,
      category: next,
      status: next === 'api_calls' ? 'all' : current.status
    }));
  };

  const handleStatusChange = (value: string) => {
    setFilters((current) => ({ ...current, status: value as BillingTimelineStatus }));
  };

  const sectionTitle = en ? 'Billing history' : '账单流水';
  const searchPlaceholder = en
    ? 'Search order no., plan, key, or note...'
    : '搜索单号、套餐、密钥或备注...';

  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'item', header: en ? 'Item & ref' : '事项与单号', minWidth: '14rem', hideable: false, mobileTitle: true },
    { key: 'source', header: en ? 'Source' : '来源', width: '7.5rem', mobileSubtitle: true },
    { key: 'amount', header: en ? 'Amount' : '金额', align: 'right', width: '7.5rem', mobilePriority: 1 },
    { key: 'calls', header: en ? 'Calls' : '次数', align: 'right', width: '6.5rem', mobilePriority: 2 },
    { key: 'status', header: en ? 'Status' : '状态', width: '7rem', mobileBadge: true },
    { key: 'created', header: en ? 'Time' : '时间', align: 'right', width: '7rem', mobilePriority: 3 }
  ], [en]);

  const categoryOptions: SelectDropdownOption[] = [
    { value: 'all', label: en ? 'All types' : '全部类型' },
    { value: 'orders', label: en ? 'Orders & top-ups' : '订单与充值' },
    { value: 'wallet', label: en ? 'Wallet & spending' : '余额与消费' },
    { value: 'api_calls', label: en ? 'API call details' : '调用扣次明细' }
  ];

  const statusOptions: SelectDropdownOption[] = [
    { value: 'all', label: en ? 'All statuses' : '全部状态' },
    { value: 'pending', label: en ? 'Pending' : '待支付' },
    { value: 'manual_review', label: en ? 'In review' : '待审核' },
    { value: 'completed', label: en ? 'Completed' : '已完成' },
    { value: 'cancelled', label: en ? 'Cancelled' : '已取消' }
  ];

  const hasFilter =
    category !== 'all' ||
    effectiveStatus !== 'all' ||
    Boolean(searchDraft.trim()) ||
    Boolean(search.trim()) ||
    Boolean(timeRange) ||
    missingSearchKeyword ||
    queryScopeDegraded;
  const hasAppliedFilter =
    category !== 'all' ||
    effectiveStatus !== 'all' ||
    Boolean(search.trim()) ||
    Boolean(timeRange);
  const resetFilters = () => {
    setSearchDraft('');
    resetAll({ keepPageSize: true });
  };

  const items = timeline.data?.items || [];
  const summary = timeline.data?.summary;

  const rows: DataTableRow[] = items.map(item => {
    const keyDisplay = formatApiKeyLabel(item);
    let itemCell;

    if (item.record_type === 'api_call_summary') {
      itemCell = (
        <div className="grid gap-1" key="item">
          <div className="billing-item-title-row">
            <span className="font-medium">{en ? 'API calls summary' : 'API 调用汇总'}</span>
            <span className="billing-rollup-badge">
              {en
                ? `${item.call_count.toLocaleString()} calls`
                : `共 ${item.call_count.toLocaleString()} 次`}
            </span>
          </div>
          {(keyDisplay || item.ref_id) && (
            <div className="billing-item-subline">
              {keyDisplay && <span>{keyDisplay}</span>}
              {item.ref_id && <code className="billing-ref-code">{item.ref_id}</code>}
            </div>
          )}
        </div>
      );
    } else if (item.record_type === 'order') {
      const orderTitle = item.order_kind === 'topup'
        ? (en ? 'Wallet top-up' : '余额充值')
        : [
            item.plan_name || `#${item.plan_id ?? ''}`,
            item.duration ? (text.billing.durationLabels[item.duration] || item.duration) : ''
          ].filter(Boolean).join(' · ');

      itemCell = (
        <div className="grid gap-1" key="item">
          <span className="font-medium">{orderTitle}</span>
          {item.order_no && <code className="billing-order-code">{item.order_no}</code>}
          {item.note && (
            <div className="billing-item-subline">
              <span>{item.note}</span>
            </div>
          )}
          {item.rejection_reason && (
            <span className="whitespace-normal break-all text-xs text-[var(--bad)]">
              {en ? 'Rejected · ' : '审核拒绝 · '}{item.rejection_reason}
            </span>
          )}
          {item.provider === 'manual' &&
            item.status === 'pending' &&
            item.order_no &&
            item.expire_at &&
            Date.parse(item.expire_at) > timeline.dataUpdatedAt && (
              <button
                type="button"
                disabled={claimPending || timeline.isFetching || timeline.isError}
                className="billing-row-action-link"
                onClick={() => {
                  if (!item.expire_at || Date.parse(item.expire_at) <= Date.now()) {
                    toast.error(text.billing.notAwaitingPayment);
                    void timeline.refetch();
                    return;
                  }
                  openClaimDialog(item.order_no);
                }}
              >
                {en ? 'Use for payment proof' : '填入核销申请'}
              </button>
            )}
        </div>
      );
    } else {
      const hasSubline = Boolean(keyDisplay || item.order_id || item.operation_id || item.ref_id || item.note);
      itemCell = (
        <div className="grid gap-1" key="item">
          <span className="font-medium">{reasonLabel(item.reason, en)}</span>
          {hasSubline && (
            <div className="billing-item-subline">
              {keyDisplay && <span>{keyDisplay}</span>}
              {!!item.order_id && <span>{en ? 'Order' : '订单'} #{item.order_id}</span>}
              {!!item.operation_id && <span>{en ? 'Operation' : '操作'} #{item.operation_id}</span>}
              {item.ref_id && <code className="billing-ref-code">{item.ref_id}</code>}
              {item.note && <span>{item.note}</span>}
            </div>
          )}
        </div>
      );
    }

    return {
      key: item.id,
      cells: [
        itemCell,
        <span key="source" className="text-xs text-[var(--muted)]">{timelineSourceLabel(item, en)}</span>,
        <span key="amount">{renderAmountCell(item, en)}</span>,
        <span key="calls">{delta(item.delta_calls)}</span>,
        <span key="status">{renderStatusCell(item, en)}</span>,
        relativeTime(item.created_at)
      ]
    };
  });

  const timelineUnavailable = timeline.isLoading || timeline.isError;
  const statPills = [
    { label: en ? 'Total' : '全部', value: !timelineUnavailable && timeline.isSuccess && summary ? summary.total : '—', tone: 'is-neutral' },
    { label: en ? 'Pending' : '待处理', value: !timelineUnavailable && timeline.isSuccess && summary ? summary.pending_action : '—', tone: 'is-warn' },
    { label: en ? 'Credits' : '入账', value: !timelineUnavailable && timeline.isSuccess && summary ? summary.credit_count : '—', tone: 'is-good' },
    { label: en ? 'Debits' : '支出', value: !timelineUnavailable && timeline.isSuccess && summary ? summary.debit_count : '—', tone: 'is-bad' }
  ];

  const refreshing = timeline.isFetching || balance.isFetching;

  return (
    <div className="dashboard-home billing-page">
      <PageHeader title={text.navLabels.billing} />
      {balance.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-[var(--bad)]">
          {en ? 'Wallet balance unavailable. Reload before making a payment.' : '余额暂时无法核实，请刷新后再操作。'}
          <Button size="sm" variant="secondary" disabled={balance.isFetching} onClick={() => void balance.refetch()}>
            {text.common.retry}
          </Button>
        </div>
      )}

      {/* Row 1：精简等高三列财务概览卡片 */}
      <WalletSummary
        wallet={balance.isSuccess ? balance.data : undefined}
        refreshing={balance.isFetching}
        onOrders={no => {
          setPage(1);
          if (no) {
            openClaimDialog(no);
          }
          void refreshBilling(
            client,
            queryKeys.billing.balanceRoot,
            queryKeys.billing.ordersRoot,
            queryKeys.billing.timelineRoot
          );
        }}
      />

      {/* Row 2：统一账单流水工作台（默认聚合单日同密钥调用扣次，可切换查看逐条扣次明细） */}
      <section className="billing-record-block" aria-label={sectionTitle}>
        <SearchScopeNotice
          missingSearchKeyword={missingSearchKeyword}
          queryScopeDegraded={queryScopeDegraded}
          onConfirmBroadenedScope={confirmBroadenedScope}
        />
        <div className="console-list-toolbar is-quadrant billing-workbench-toolbar" role="toolbar" aria-label={sectionTitle}>
          {/* Row 1：左标题 + 时间区间 + 手动提交搜索 + 类型筛选 + 状态筛选 + 动态重置 | 右人工核销入口 */}
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <h2 className="billing-block-title">{sectionTitle}</h2>
              <DateTimeRangePicker
                value={timeRange}
                onChange={setTimeRange}
                ariaLabel={en ? 'Filter by created time' : '按创建时间筛选'}
              />
              <form
                className="table-toolbar-search console-list-toolbar-search billing-workbench-search"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitSearch(searchDraft);
                }}
              >
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={searchDraft}
                  onChange={event => setSearchDraft(event.target.value)}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                />
                {searchDraft || search ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => submitSearch('')}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </form>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${category !== 'all' ? ' is-active' : ''}`}
                ariaLabel={en ? 'Filter by type' : '按类型筛选'}
                value={category}
                options={categoryOptions}
                onChange={handleCategoryChange}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${effectiveStatus !== 'all' ? ' is-active' : ''}`}
                ariaLabel={en ? 'Filter by status' : '按状态筛选'}
                value={effectiveStatus}
                options={statusOptions}
                disabled={category === 'api_calls'}
                onChange={handleStatusChange}
              />
              {hasFilter ? (
                <button type="button" className="console-toolbar-reset" onClick={resetFilters}>
                  {text.common.reset}
                </button>
              ) : null}
            </div>

            <div className="console-list-toolbar-right">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leadingIcon={<FileCheck2 size={14} />}
                onClick={() => openClaimDialog()}
              >
                {en ? 'Manual claim' : '人工核销'}
              </Button>
            </div>
          </div>

          {/* Row 2：左只读彩色竖条统计胶囊 + 视图提示/匹配数 | 右列显隐 + 联合刷新 */}
          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={sectionTitle}>
              {statPills.map(pill => (
                <span key={pill.label} className="external-stat-pill">
                  <span className={`external-stat-bar ${pill.tone}`} aria-hidden="true" />
                  <span>{pill.label}</span>
                  <strong className="external-stat-value">{pill.value}</strong>
                </span>
              ))}
              {category === 'api_calls' ? (
                <span className="external-toolbar-match-meta">
                  {en ? 'Showing individual API call deductions' : '当前展示逐条 API 调用扣次明细'}
                  {(search.trim() || timeRange) && timeline.isSuccess && timeline.data
                    ? (en ? ` · Matched ${timeline.data.total}` : ` · 已匹配 ${timeline.data.total} 条`)
                    : null}
                </span>
              ) : hasAppliedFilter && timeline.isSuccess && timeline.data ? (
                <span className="external-toolbar-match-meta">
                  {en ? `Matched ${timeline.data.total}` : `已匹配 ${timeline.data.total} 条`}
                </span>
              ) : null}
            </div>

            <div className="external-toolbar-maint">
              <DataTableViewOptions
                size="sm"
                columns={columns}
                hiddenColumnKeys={hiddenColumns}
                onHiddenColumnKeysChange={setHiddenColumns}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
                emptyLabel={text.common.noToggleColumns}
              />
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                disabled={refreshing}
                className={refreshing ? 'is-pending' : ''}
                onClick={() => {
                  void Promise.all([timeline.refetch(), balance.refetch()]);
                }}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={sectionTitle}
            density="compact"
            columns={columns}
            rows={rows}
            hiddenColumnKeys={hiddenColumns}
            onHiddenColumnKeysChange={setHiddenColumns}
            emptyLabel={
              hasAppliedFilter
                ? (en ? 'No matching billing records' : '没有匹配的账单记录')
                : (en ? 'No billing activity yet' : '暂无账单流水')
            }
            emptyDescription={
              hasAppliedFilter
                ? (en ? 'Try adjusting the search keyword, type, or status filter.' : '可调整搜索关键词、筛选类型或状态后重试。')
                : (en
                    ? 'Orders, top-ups, code redemptions, exchanges, and API call usage will appear here.'
                    : '订单支付、余额充值、兑换码入账、次数兑换与调用扣次记录都会统一展示在这里。')
            }
            emptyIcon={hasAppliedFilter ? <SearchX size={18} strokeWidth={1.65} /> : <ReceiptText size={18} strokeWidth={1.65} />}
            emptyTone={hasAppliedFilter ? 'neutral' : 'accent'}
            emptyAction={
              hasAppliedFilter ? (
                <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                  {text.common.reset}
                </Button>
              ) : undefined
            }
            loading={timeline.isLoading}
            loadingLabel={text.common.loading}
            error={timeline.isError}
            errorLabel={en ? 'Unable to load billing history.' : '无法读取账单流水，请重试。'}
            retryLabel={text.common.retry}
            onRetry={() => void timeline.refetch()}
            retryPending={timeline.isFetching}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={timeline.data?.page || page}
            totalPages={timeline.data?.total_pages || 1}
            totalItems={timelineUnavailable ? undefined : (timeline.data?.total ?? rows.length)}
            disabled={timeline.isError}
            rowsPerPage={pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
            onPageChange={setPage}
          />
        </div>
      </section>

      <ManualClaimDialog
        open={claimDialogOpen}
        initialOrderNo={claimInitialOrderNo}
        onClose={closeClaimDialog}
        onSubmitted={() => {
          setPage(1);
        }}
      />
    </div>
  );
}
