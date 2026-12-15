import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Receipt, RefreshCw, SearchX } from 'lucide-react';
import { toast } from 'sonner';
import type { BillingOrderDTO, PaginatedResponse, PlanDTO } from '../../../api';
import { api, postJSON } from '../../../api';
import { billingProviderLabel, orderApproveErrorMessage } from '../../../lib/billingErrors';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { queryKeys } from '../../../lib/queryKeys';
import { relativeTime } from '../../../lib/display';
import { DataTable, ConfirmModal, IconButton, InfoTip, OrderStatusPill, PaginationControls, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';

const PAGE_SIZE = 20;

type StatusFilter = 'all' | 'manual_review' | 'pending' | 'paid' | 'expired' | 'cancelled';

const STATUS_FILTERS: StatusFilter[] = ['all', 'manual_review', 'pending', 'paid', 'expired', 'cancelled'];

export function AdminOrdersPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [page, setPage] = useState(1);
  const [approving, setApproving] = useState<BillingOrderDTO | null>(null);

  const orders = useQuery({
    queryKey: queryKeys.admin.orders(statusFilter, page, PAGE_SIZE),
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE) });
      if (statusFilter !== 'all') params.set('status', statusFilter);
      return api<PaginatedResponse<BillingOrderDTO>>(`/api/admin/orders?${params.toString()}`);
    }
  });

  const plans = useQuery({
    queryKey: queryKeys.plans,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/plans'),
    staleTime: 60_000
  });

  const approve = useMutation({
    mutationFn: (order: BillingOrderDTO) =>
      postJSON<BillingOrderDTO>(`/api/admin/orders/${order.id}/manual-approve`, {}),
    onSuccess: () => {
      toast.success(text.admin.orders.approveSuccess);
      setApproving(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.ordersRoot });
      // 审批开通会改变用户套餐/配额，失效会话与配额缓存避免仪表盘展示旧档
      queryClient.invalidateQueries({ queryKey: queryKeys.me });
      queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    },
    onError: (error) => toast.error(orderApproveErrorMessage(error, text))
  });

  const planNameById = new Map<number, string>(
    (plans.data?.plans || []).map((plan) => [plan.id, plan.name || plan.code])
  );

  const statusTabs = STATUS_FILTERS.map((status) => ({
    value: status,
    label: status === 'all' ? text.admin.orders.filterAll : (text.billing.statusLabels[status] || status)
  }));

  const columns: DataTableColumn[] = [
    { key: 'order_no', header: text.billing.colOrderNo, minWidth: '11rem' },
    { key: 'user', header: text.admin.orders.colUser, minWidth: '10.5rem' },
    { key: 'plan', header: text.billing.colPlan, width: '7rem' },
    { key: 'amount', header: text.billing.colAmount, align: 'right', width: '7rem' },
    { key: 'status', header: text.billing.colStatus, align: 'center', width: '7.5rem' },
    { key: 'provider', header: text.billing.colProvider, align: 'center', width: '7.5rem' },
    { key: 'created', header: text.billing.colTime, align: 'right', width: '7.5rem' },
    { key: 'actions', role: 'actions', header: text.admin.orders.colAction, align: 'right', width: '7rem' }
  ];

  const rows: DataTableRow[] = (orders.data?.items || []).map((order) => ({
    key: order.id,
    cells: [
      <code key="no">{order.order_no}</code>,
      <span key="user" className="font-medium">{order.user_email || `#${order.user_id}`}</span>,
      order.plan_name || planNameById.get(order.plan_id) || `#${order.plan_id}`,
      <span className="tabular-nums" key="amount">¥{(order.amount_cents / 100).toFixed(2)}</span>,
      <OrderStatusPill key="status" status={order.status} />,
      billingProviderLabel(order.provider, text),
      relativeTime(order.created_at),
      order.status === 'manual_review' ? (
        <button
          key="approve"
          className="btn-ghost"
          type="button"
          onClick={() => setApproving(order)}
          aria-label={text.admin.orders.approve}
        >
          <CheckCircle2 size={15} aria-hidden="true" />
          {text.admin.orders.approve}
        </button>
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
        <div className="console-list-toolbar" role="toolbar" aria-label={text.admin.orders.title}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <SegmentedTabs
                value={statusFilter}
                items={statusTabs}
                onValueChange={(value) => {
                  setStatusFilter(value);
                  setPage(1);
                }}
                ariaLabel={text.billing.colStatus}
                size="sm"
              />
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-utils">
                <span className="admin-toolbar-stat-chip">
                  <span>{isZh ? `共 ${orders.data?.total ?? 0} 笔订单` : `${orders.data?.total ?? 0} orders`}</span>
                </span>
                <InfoTip wide text={text.admin.orders.desc} />
                <IconButton
                  title={text.common.refresh}
                  onClick={() => orders.refetch()}
                  disabled={orders.isFetching}
                  className={orders.isFetching ? 'is-pending' : ''}
                >
                  <RefreshCw size={15} />
                </IconButton>
              </div>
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
                ? (isZh ? '当前订单状态下没有匹配的记录，可切换状态或重置筛选。' : 'No orders match this status filter. Switch tabs or reset.')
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
            errorLabel={text.admin.orders.empty}
            retryLabel={text.common.retry}
            onRetry={() => orders.refetch()}
            retryPending={orders.isFetching}
            columns={columns}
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

      <ConfirmModal
        open={approving != null}
        title={text.admin.orders.approveConfirmTitle}
        description={approving ? text.admin.orders.approveConfirmDesc.replace('{order_no}', approving.order_no) : ''}
        confirmText={text.admin.orders.approve}
        cancelText={text.common.cancel}
        confirmLoading={approve.isPending}
        onConfirm={() => {
          if (approving) approve.mutate(approving);
        }}
        onCancel={() => setApproving(null)}
      >
        {approving?.claim_note ? (
          <div className="mb-4 rounded-lg border border-[var(--border)] bg-[var(--soft)] p-3 text-sm">
            <p className="mb-1 text-xs font-medium text-[var(--muted)]">{text.admin.orders.claimNoteLabel}</p>
            <p className="whitespace-pre-wrap break-words text-[var(--foreground)]">{approving.claim_note}</p>
          </div>
        ) : null}
      </ConfirmModal>
    </AdminPageFrame>
  );
}
