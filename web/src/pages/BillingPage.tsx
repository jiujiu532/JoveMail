import { useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Wallet } from 'lucide-react';
import { toast } from 'sonner';
import type { BillingBalanceDTO, BillingOrderDTO, ManualClaimInput, PaginatedResponse, PlanDTO } from '../api';
import { api, postJSON } from '../api';
import { billingReasonLabel, claimErrorMessage } from '../lib/billingErrors';
import { useText } from '../locales';
import { queryKeys } from '../lib/queryKeys';
import { relativeTime } from '../lib/display';
import { Button, Input } from '../components/ui';
import { DataTable, InfoTip, OrderStatusPill, PaginationControls } from '../components/shared';
import type { DataTableColumn, DataTableRow } from '../components/shared';
import '../styles/admin.css';

const PAGE_SIZE = 10;

function formatCents(cents: number) {
  return `¥${(cents / 100).toFixed(2)}`;
}

export function BillingPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const [orderPage, setOrderPage] = useState(1);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [claimOrderNo, setClaimOrderNo] = useState('');
  const [claimNote, setClaimNote] = useState('');

  const plans = useQuery({
    queryKey: queryKeys.plans,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/plans'),
    staleTime: 60_000
  });

  const orders = useQuery({
    queryKey: queryKeys.billing.orders(orderPage, PAGE_SIZE),
    queryFn: () => api<PaginatedResponse<BillingOrderDTO>>(`/api/billing/orders?page=${orderPage}&per_page=${PAGE_SIZE}`)
  });

  const balance = useQuery({
    queryKey: queryKeys.billing.balance(ledgerPage, PAGE_SIZE),
    queryFn: () => api<BillingBalanceDTO>(`/api/billing/balance?page=${ledgerPage}&per_page=${PAGE_SIZE}`)
  });

  const planNameById = new Map<number, string>(
    (plans.data?.plans || []).map((plan) => [plan.id, plan.name || plan.code])
  );

  const claim = useMutation({
    mutationFn: (input: ManualClaimInput) => postJSON<BillingOrderDTO>('/api/billing/manual-claim', input),
    onSuccess: () => {
      toast.success(text.billing.claimSuccess);
      setClaimOrderNo('');
      setClaimNote('');
      queryClient.invalidateQueries({ queryKey: queryKeys.billing.ordersRoot });
    },
    onError: (error) => toast.error(claimErrorMessage(error, text))
  });

  const submitClaim = (event: FormEvent) => {
    event.preventDefault();
    const orderNo = claimOrderNo.trim();
    const note = claimNote.trim();
    if (!orderNo || !note) {
      toast.error(text.billing.claimRequired);
      return;
    }
    claim.mutate({ order_no: orderNo, note });
  };

  const orderColumns: DataTableColumn[] = [
    { key: 'order_no', header: text.billing.colOrderNo, minWidth: '14rem' },
    { key: 'plan', header: text.billing.colPlan, width: '8rem' },
    { key: 'duration', header: text.billing.colDuration, align: 'center', width: '7rem' },
    { key: 'amount', header: text.billing.colAmount, align: 'right', width: '8rem' },
    { key: 'status', header: text.billing.colStatus, align: 'center', width: '9rem' },
    { key: 'created', header: text.billing.colTime, align: 'right', width: '9rem' }
  ];

  const orderRows: DataTableRow[] = (orders.data?.items || []).map((order) => ({
    key: order.id,
    cells: [
      <code key="no">{order.order_no}</code>,
      order.plan_name || planNameById.get(order.plan_id) || `#${order.plan_id}`,
      <span key="duration">{text.billing.durationLabels[order.duration] || order.duration}</span>,
      <span className="tabular-nums" key="amount">{formatCents(order.amount_cents)}</span>,
      <OrderStatusPill key="status" status={order.status} />,
      relativeTime(order.created_at)
    ]
  }));

  const ledgerColumns: DataTableColumn[] = [
    { key: 'time', header: text.billing.ledgerColTime, width: '10rem' },
    { key: 'reason', header: text.billing.ledgerColReason, width: '10rem' },
    { key: 'ref', header: text.billing.ledgerColRef, minWidth: '14rem' },
    { key: 'delta', header: text.billing.ledgerColDelta, align: 'right', width: '9rem' }
  ];

  const ledgerRows: DataTableRow[] = (balance.data?.entries.items || []).map((entry) => ({
    key: entry.id,
    cells: [
      relativeTime(entry.created_at),
      billingReasonLabel(entry.reason, text),
      entry.ref_id || '-',
      <span className={`tabular-nums ${entry.delta_cents < 0 ? 'text-[var(--bad)]' : ''}`} key="delta">
        {entry.delta_cents > 0 ? '+' : ''}
        {formatCents(entry.delta_cents)}
      </span>
    ]
  }));

  return (
    <div className="dashboard-home grid gap-4" role="main">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="page-title-with-tip">
              <span>{text.billing.ordersTitle}</span>
              <InfoTip wide text={text.billing.ordersDesc} />
            </h2>
          </div>
        </div>
        <DataTable
          ariaLabel={text.billing.ordersTitle}
          density="compact"
          emptyLabel={text.billing.ordersEmpty}
          loading={orders.isLoading}
          loadingLabel={text.common.loading}
          error={orders.isError}
          errorLabel={text.billing.ordersEmpty}
          retryLabel={text.common.retry}
          onRetry={() => orders.refetch()}
          retryPending={orders.isFetching}
          columns={orderColumns}
          rows={orderRows}
        />
        {(orders.data?.total_pages || 1) > 1 && (
          <PaginationControls
            page={orders.data?.page || orderPage}
            totalPages={orders.data?.total_pages || 1}
            onPageChange={setOrderPage}
          />
        )}
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>{text.billing.balanceTitle}</h2>
          </div>
          <span className="text-lg font-semibold tabular-nums">
            {balance.isLoading ? '—' : formatCents(balance.data?.balance_cents ?? 0)}
          </span>
        </div>
        <DataTable
          ariaLabel={text.billing.ledgerTitle}
          density="compact"
          emptyLabel={text.billing.ledgerEmpty}
          loading={balance.isLoading}
          loadingLabel={text.common.loading}
          error={balance.isError}
          errorLabel={text.billing.ledgerEmpty}
          retryLabel={text.common.retry}
          onRetry={() => balance.refetch()}
          retryPending={balance.isFetching}
          columns={ledgerColumns}
          rows={ledgerRows}
        />
        {(balance.data?.entries.total_pages || 1) > 1 && (
          <PaginationControls
            page={balance.data?.entries.page || ledgerPage}
            totalPages={balance.data?.entries.total_pages || 1}
            onPageChange={setLedgerPage}
          />
        )}
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="page-title-with-tip">
              <span>{text.billing.claimTitle}</span>
              <Wallet size={15} className="inline-block opacity-60" aria-hidden="true" />
              <InfoTip wide text={text.billing.claimDesc} />
            </h2>
          </div>
        </div>
        <form className="grid gap-3 max-w-md" onSubmit={submitClaim}>
          <label className="grid gap-1 text-sm">
            <span className="text-[var(--muted)]">{text.billing.claimOrderNo}</span>
            <Input value={claimOrderNo} placeholder={text.billing.claimOrderNoPlaceholder} onChange={(event) => setClaimOrderNo(event.target.value)} required />
          </label>
          <label className="grid gap-1 text-sm">
            <span className="text-[var(--muted)]">{text.billing.claimNote}</span>
            <Input value={claimNote} placeholder={text.billing.claimNotePlaceholder} onChange={(event) => setClaimNote(event.target.value)} required />
          </label>
          <div>
            <Button
              variant="primary"
              type="submit"
              loading={claim.isPending}
              disabled={claim.isPending || !claimOrderNo.trim() || !claimNote.trim()}
            >
              {text.billing.claimSubmit}
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}
