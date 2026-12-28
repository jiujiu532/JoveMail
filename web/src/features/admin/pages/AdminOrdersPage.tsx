import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleX, Receipt, RefreshCw, SearchX, Settings2 } from 'lucide-react';
import { api, type PaginatedResponse } from '../../../api';
import type { MeResponse } from '../../../types';
import { Button } from '../../../components/ui';
import { money, providerLabel, type Order } from '../../billing/contracts';
import { isSiteRoot } from '../permissions';
import { BillingSettingsPanel } from '../components/BillingSettingsPanel';
import { OrderActionDialog, type OrderAction } from '../components/OrderActionDialog';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { queryKeys } from '../../../lib/queryKeys';
import { relativeTime } from '../../../lib/display';
import { DataTable, DataTableViewOptions, IconButton, InfoTip, OrderStatusPill, PaginationControls, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';

const PAGE_SIZE = 20;

type StatusFilter = 'all' | 'manual_review' | 'pending' | 'paid' | 'expired' | 'cancelled';

const STATUS_FILTERS: StatusFilter[] = ['all', 'manual_review', 'pending', 'paid', 'expired', 'cancelled'];

export function AdminOrdersPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [page, setPage] = useState(1);
  const [action, setAction] = useState<OrderAction | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 控制表格可选列的显示与隐藏
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  // 复用控制台身份，只在已确认的 Root 会话里挂载管理配置和补偿入口。
  const me = useQuery<MeResponse>({ queryKey: queryKeys.me, enabled: false });
  const root = me.data?.user && isSiteRoot(me.data.user);

  const orders = useQuery({
    queryKey: queryKeys.admin.orders(statusFilter, page, PAGE_SIZE),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE) });
      if (statusFilter !== 'all') params.set('status', statusFilter);
      return api<PaginatedResponse<Order>>(`/api/admin/orders?${params.toString()}`, { signal });
    },
    placeholderData: keepPreviousData
  });

  const statusOptions = useMemo(
    () =>
      STATUS_FILTERS.map((status) => ({
        value: status,
        label: status === 'all' ? text.admin.orders.filterAll : (text.billing.statusLabels[status] || status)
      })),
    [text]
  );

  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'order_no', header: text.billing.colOrderNo, minWidth: '11rem', hideable: false },
    { key: 'user', header: text.admin.orders.colUser, minWidth: '10.5rem' },
    { key: 'plan', header: isZh ? '项目' : 'Item', width: '7rem' },
    { key: 'amount', header: text.billing.colAmount, align: 'right', width: '7rem' },
    { key: 'status', header: text.billing.colStatus, align: 'center', width: '7.5rem' },
    { key: 'provider', header: text.billing.colProvider, align: 'center', width: '7.5rem' },
    { key: 'created', header: text.billing.colTime, align: 'right', width: '7.5rem' },
    { key: 'actions', role: 'actions', header: text.admin.orders.colAction, align: 'right', minWidth: '10rem', hideable: false }
  ], [isZh, text]);

  const items = orders.data?.items || [];
  const ordersTotal = orders.data?.total ?? 0;
  const manualReviewCount = items.filter((item) => item.status === 'manual_review').length;
  const paidCount = items.filter((item) => item.status === 'paid').length;
  const pendingCount = items.filter((item) => item.status === 'pending').length;

  const rows: DataTableRow[] = items.map((order) => ({
    key: order.id,
    cells: [
      <div key="no" className="grid gap-1">
        <code>{order.order_no}</code>
        {order.rejection_reason && <span className="whitespace-normal break-all text-xs text-[var(--bad)]">{order.rejection_reason}</span>}
      </div>,
      <span key="user" className="font-medium">{order.user_email || `#${order.user_id}`}</span>,
      order.kind === 'topup' ? (isZh ? '余额充值' : 'Wallet top-up') : order.plan_name || `#${order.plan_id}`,
      <span className="tabular-nums" key="amount">{money(order.amount_cents)}</span>,
      <OrderStatusPill key="status" status={order.status} />,
      providerLabel(order.provider, !isZh),
      relativeTime(order.created_at),
      order.status === 'manual_review' && order.provider === 'manual' ? (
        <div key="actions" className="table-actions">
          <Button size="sm" variant="ghost" disabled={orders.isFetching || !!action} onClick={() => setAction({ kind: 'approve', order })}
            leadingIcon={<CheckCircle2 size={14} />}>{isZh ? '核准' : 'Approve'}</Button>
          <Button size="sm" variant="ghost" disabled={orders.isFetching || !!action} onClick={() => setAction({ kind: 'reject', order })}
            leadingIcon={<CircleX size={14} />}>{isZh ? '拒绝' : 'Reject'}</Button>
        </div>
      ) : root && order.status === 'paid' && order.kind === 'plan' ? (
        <Button size="sm" variant="ghost" disabled={orders.isFetching || !!action} onClick={() => setAction({ kind: 'compensate', order })}>
          {isZh ? '服务补偿' : 'Service credit'}
        </Button>
      ) : (
        <span key="no-action" className="text-xs text-[var(--muted)]">—</span>
      )
    ]
  }));

  const hasActiveFilter = statusFilter !== 'all';
  const resetFilter = () => {
    setStatusFilter('all');
    setPage(1);
  };

  return (
    <AdminPageFrame title={text.page['admin-orders']}>
      <div className="admin-ledger-stack" id="admin-orders">
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.admin.orders.title}>
          {/* Row 1：左侧订单状态筛选 + 动态重置 | 右侧 Root 结算与支付配置写操作 */}
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <SelectDropdown
                size="sm"
                className={statusFilter !== 'all' ? 'console-toolbar-select is-active' : 'console-toolbar-select'}
                value={statusFilter}
                options={statusOptions}
                ariaLabel={text.billing.colStatus}
                onChange={(value) => {
                  setStatusFilter(value as StatusFilter);
                  setPage(1);
                }}
              />
              {hasActiveFilter ? (
                <button type="button" className="console-toolbar-reset" onClick={resetFilter}>
                  {text.common.reset}
                </button>
              ) : null}
            </div>
            {root ? (
              <div className="console-list-toolbar-right">
                <Button size="sm" variant="secondary" onClick={() => setAction({ kind: 'settle' })}>{isZh ? '交付结算' : 'Settle delivery'}</Button>
                <Button size="sm" variant="secondary" leadingIcon={<Settings2 size={14} />} onClick={() => setSettingsOpen(true)}>
                  {isZh ? '支付配置' : 'Payment settings'}
                </Button>
              </div>
            ) : null}
          </div>

          {/* Row 2：左侧 28px 只读彩色竖条统计胶囊 + 提示 | 右侧 28px 表格维护控件 */}
          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isZh ? '订单统计摘要' : 'Order summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '总订单' : 'Total'}</span>
                <strong className="external-stat-value">{ordersTotal}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{isZh ? '待审核' : 'Pending review'}</span>
                <strong className="external-stat-value">{manualReviewCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '已支付' : 'Paid'}</span>
                <strong className="external-stat-value">{paidCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '待支付' : 'Unpaid'}</span>
                <strong className="external-stat-value">{pendingCount}</strong>
              </span>
              <InfoTip wide text={text.admin.orders.desc} />
            </div>
            <div className="external-toolbar-maint">
              <DataTableViewOptions
                columns={columns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
                emptyLabel={text.common.noToggleColumns}
              />
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                onClick={() => orders.refetch()}
                disabled={orders.isFetching}
                className={orders.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.orders.title}
            density="compact"
            emptyLabel={text.admin.orders.empty}
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyIcon={hasActiveFilter ? <SearchX size={18} strokeWidth={1.65} /> : <Receipt size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveFilter
                ? (isZh ? '当前订单状态下没有匹配的记录，可切换状态或重置筛选。' : 'No orders match this status filter. Switch status or reset.')
                : text.admin.orders.desc
            }
            emptyAction={
              hasActiveFilter ? (
                <button className="btn-ghost" type="button" onClick={resetFilter}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={orders.isLoading}
            loadingLabel={text.common.loading}
            error={orders.isError}
            errorLabel={isZh ? '订单读取失败' : 'Unable to load orders'}
            retryLabel={text.common.retry}
            onRetry={() => orders.refetch()}
            retryPending={orders.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={rows}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={orders.data?.page || page}
            totalPages={orders.data?.total_pages || 1}
            totalItems={orders.data?.total}
            onPageChange={setPage}
          />
        </div>
      </div>

      {root && settingsOpen && <BillingSettingsPanel close={() => setSettingsOpen(false)} />}
      {action && (root || action.kind === 'approve' || action.kind === 'reject') && (
        <OrderActionDialog action={action} close={() => setAction(null)} />
      )}
    </AdminPageFrame>
  );
}
