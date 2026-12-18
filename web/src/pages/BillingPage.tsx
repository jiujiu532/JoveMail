import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, FileCheck2, ReceiptText, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { api, postJSON, type ManualClaimInput, type PaginatedResponse } from '../api';
import { useText } from '../locales';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { relativeTime } from '../lib/display';
import { Button, Input } from '../components/ui';
import { DataTable, OrderStatusPill, PaginationControls, type DataTableColumn, type DataTableRow } from '../components/shared';
import { byteLength, money, providerLabel, reasonLabel, rejected, type Order } from '../features/billing/contracts';
import { refreshBilling, refreshOrders, useWallet } from '../features/billing/queries';
import { WalletSummary } from '../features/billing/WalletSummary';
import '../styles/admin.css';

const PAGE_SIZE = 10;

function delta(value: number, isMoney = false) {
  if (!Number.isSafeInteger(value) || value === 0) return '—';
  return (
    <span className={`font-semibold tabular-nums ${value < 0 ? 'text-[var(--bad)]' : 'text-[var(--good)]'}`}>
      {value < 0 ? '−' : '+'}{isMoney ? money(Math.abs(value)) : Math.abs(value).toLocaleString()}
    </span>
  );
}

export function BillingPage() {
  const text = useText();
  const en = useAppStore(s => s.language) === 'en-US';
  const client = useQueryClient();
  const [orderPage, setOrderPage] = useState(1);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [claimOrderNo, setClaimOrderNo] = useState('');
  const [claimNote, setClaimNote] = useState('');
  const noteInput = useRef<HTMLInputElement>(null);
  const orders = useQuery({
    queryKey: queryKeys.billing.orders(orderPage, PAGE_SIZE),
    queryFn: ({ signal }) => api<PaginatedResponse<Order>>(`/api/billing/orders?page=${orderPage}&per_page=${PAGE_SIZE}`, { signal }),
    refetchOnMount: 'always'
  });
  const balance = useWallet(ledgerPage);
  const mutationKey = ['billing-manual-claim'];
  const claim = useMutation({
    mutationKey,
    retry: false,
    gcTime: 0,
    mutationFn: async (input: ManualClaimInput) => {
      const result = await postJSON<Order>('/api/billing/manual-claim', input);
      if (result?.order_no !== input.order_no || result.status !== 'manual_review') throw new Error('Unconfirmed claim');
    },
    onSuccess: () => {
      toast.success(text.billing.claimSuccess);
      setClaimOrderNo('');
      setClaimNote('');
    },
    onSettled: () => refreshOrders(client)
  });
  const unknown = claim.isError && !rejected(claim.error);
  const orderNo = claimOrderNo.trim();
  const note = claimNote.trim();
  const tooLong = byteLength(note) > 500;
  const submitDisabled = !orderNo || !note || claim.isPending || tooLong || unknown;
  const fillOrder = (no: string) => {
    if (claim.isPending) return;
    if (no !== orderNo) setClaimNote('');
    claim.reset();
    setClaimOrderNo(no);
    noteInput.current?.focus();
  };
  const orderColumns: DataTableColumn[] = [
    { key: 'order', header: text.billing.colOrderNo, minWidth: '12rem', mobileTitle: true },
    { key: 'item', header: en ? 'Item' : '项目', minWidth: '7rem', mobileSubtitle: true },
    { key: 'amount', header: text.billing.colAmount, align: 'right', width: '7rem', mobilePriority: 1 },
    { key: 'status', header: text.billing.colStatus, width: '8rem', mobileBadge: true },
    { key: 'created', header: text.billing.colTime, align: 'right', width: '7rem', mobilePriority: 2 }
  ];
  const orderRows: DataTableRow[] = (orders.data?.items || []).map(order => ({
    key: order.id,
    cells: [
      <div className="grid gap-1" key="order">
        <code className="billing-order-code">{order.order_no}</code>
        {order.rejection_reason && <span className="whitespace-normal break-all text-xs text-[var(--bad)]">
          {en ? 'Rejected · ' : '审核拒绝 · '}{order.rejection_reason}
        </span>}
        {order.provider === 'manual' && order.status === 'pending' && Date.parse(order.expire_at) > orders.dataUpdatedAt && (
          <button type="button" disabled={claim.isPending || orders.isFetching || orders.isError} className="w-fit text-xs text-[var(--primary)]"
            onClick={() => {
              if (Date.parse(order.expire_at) <= Date.now()) {
                toast.error(text.billing.notAwaitingPayment);
                void orders.refetch();
                return;
              }
              fillOrder(order.order_no);
            }}>{en ? 'Use for payment proof' : '填入核销申请'}</button>
        )}
      </div>,
      <div className="grid gap-1" key="item">
        <span>{order.kind === 'topup' ? (en ? 'Wallet top-up' : '余额充值') : order.plan_name || `#${order.plan_id}`}</span>
        <span className="text-xs text-[var(--muted)]">
          {[text.billing.durationLabels[order.duration] || order.duration, providerLabel(order.provider, en)].filter(Boolean).join(' · ')}
        </span>
      </div>,
      <span key="amount" className="font-semibold tabular-nums">{money(order.amount_cents)}</span>,
      <OrderStatusPill key="status" status={order.status} />,
      relativeTime(order.created_at)
    ]
  }));
  const ledgerColumns: DataTableColumn[] = [
    { key: 'reason', header: text.billing.ledgerColReason, width: '9rem', mobileTitle: true },
    { key: 'ref', header: text.billing.ledgerColRef, minWidth: '10rem', mobileSubtitle: true },
    { key: 'money', header: en ? 'Funds' : '金额变动', align: 'right', width: '7rem', mobilePriority: 1 },
    { key: 'calls', header: en ? 'API calls' : '次数变动', align: 'right', width: '7rem', mobilePriority: 2 },
    { key: 'time', header: text.billing.ledgerColTime, align: 'right', width: '7rem', mobilePriority: 3 }
  ];
  const ledgerRows: DataTableRow[] = (balance.data?.entries.items || []).map(entry => ({
    key: entry.id,
    cells: [
      <div key="reason" className="grid gap-1">
        <span>{reasonLabel(entry.reason, en)}</span>
        {!!entry.api_key_id && <span className="text-xs text-[var(--muted)]">Key #{entry.api_key_id}</span>}
      </div>,
      <div key="ref" className="grid gap-1 whitespace-normal break-all text-xs">
        {!!entry.order_id && <span>{en ? 'Order' : '订单'} #{entry.order_id}</span>}
        {!!entry.operation_id && <span>{en ? 'Operation' : '操作'} #{entry.operation_id}</span>}
        {entry.ref_id && <code>{entry.ref_id}</code>}
        {entry.note && <span className="text-[var(--muted)]">{entry.note}</span>}
      </div>,
      delta(entry.delta_cents, true), delta(entry.delta_calls), relativeTime(entry.created_at)
    ]
  }));

  const sections = [
    {
      title: text.billing.ordersTitle, columns: orderColumns, rows: orderRows, query: orders, data: orders.data,
      page: orderPage, changePage: setOrderPage, empty: text.billing.ordersEmpty, icon: <ReceiptText size={18} />,
      error: en ? 'Unable to load orders.' : '无法读取订单，请重试。'
    },
    {
      title: en ? 'Wallet activity' : '钱包流水', columns: ledgerColumns, rows: ledgerRows, query: balance, data: balance.data?.entries,
      page: ledgerPage, changePage: setLedgerPage, empty: text.billing.ledgerEmpty, icon: <ArrowLeftRight size={18} />,
      error: en ? 'Unable to load wallet activity.' : '无法读取钱包流水，请重试。'
    }
  ];

  return (
    <div className="dashboard-home billing-page" role="main">
      {balance.isError && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-[var(--bad)]">
        {en ? 'Wallet balance unavailable. Reload before making a payment.' : '余额暂时无法核实，请刷新后再操作。'}
        <Button size="sm" variant="secondary" disabled={balance.isFetching} onClick={() => void balance.refetch()}>{text.common.retry}</Button>
      </div>}
      <WalletSummary wallet={balance.isSuccess ? balance.data : undefined} refreshing={balance.isFetching} onOrders={no => {
        setOrderPage(1);
        setLedgerPage(1);
        if (no) fillOrder(no);
        void refreshBilling(client, queryKeys.billing.balanceRoot, queryKeys.billing.ordersRoot);
      }} />
      <div className="billing-workspace-grid">
        <div className="billing-records-col">
          {sections.map(section => (
            <section key={section.title} className="panel billing-section-panel">
              <div className="panel-header billing-panel-header">
                <div className="billing-panel-heading">
                  <h2>{section.title}</h2>
                  <span className="billing-count-pill">{section.query.isSuccess ? section.data?.total : '—'}</span>
                </div>
                <Button size="sm" variant="ghost" disabled={section.query.isFetching}
                  leadingIcon={<RefreshCw size={14} className={section.query.isFetching ? 'animate-spin' : undefined} />}
                  onClick={() => void section.query.refetch()}>{text.common.refresh}</Button>
              </div>
              <DataTable ariaLabel={section.title} density="compact" columns={section.columns} rows={section.rows}
                emptyLabel={section.empty} emptyIcon={section.icon} loading={section.query.isLoading} loadingLabel={text.common.loading}
                error={section.query.isError} errorLabel={section.error} retryLabel={text.common.retry}
                onRetry={() => void section.query.refetch()} retryPending={section.query.isFetching} />
              {(section.data?.total_pages || 1) > 1 && (
                <PaginationControls page={section.data?.page || section.page} totalPages={section.data?.total_pages || 1}
                  totalItems={section.data?.total} onPageChange={section.changePage} />
              )}
            </section>
          ))}
        </div>
        <aside className="billing-claim-col">
          <section className="panel billing-claim-panel">
            <div className="billing-claim-head">
              <span className="billing-claim-icon" aria-hidden="true"><FileCheck2 size={18} /></span>
              <div className="billing-claim-head-copy">
                <h2>{text.billing.claimTitle}</h2>
                <p className="billing-claim-desc">{en
                  ? 'After a manual transfer, select an unpaid order or enter its number and a payment reference. Approval activates the plan or credits the top-up.'
                  : '人工转账后，从待支付订单填入单号或手动填写，并提交付款凭证备注。通过后开通套餐或充值到账。'}</p>
              </div>
            </div>
            <form className="billing-claim-form" onSubmit={event => {
              event.preventDefault();
              if (client.isMutating({ mutationKey })) return;
              if (!submitDisabled) claim.mutate({ order_no: orderNo, note });
            }}>
              <label className="billing-field">
                <span className="billing-field-label">{text.billing.claimOrderNo}</span>
                <Input className="mono-input" value={claimOrderNo} readOnly={claim.isPending}
                  placeholder={text.billing.claimOrderNoPlaceholder} required onChange={event => {
                    if (claimOrderNo.trim() !== event.target.value.trim()) setClaimNote('');
                    setClaimOrderNo(event.target.value);
                    claim.reset();
                  }} />
              </label>
              <label className="billing-field">
                <span className="billing-field-label">{text.billing.claimNote}</span>
                <Input ref={noteInput} value={claimNote} readOnly={claim.isPending || unknown} aria-invalid={tooLong}
                  placeholder={text.billing.claimNotePlaceholder} required onChange={event => setClaimNote(event.target.value)} />
              </label>
              {tooLong && <span className="field-error" role="alert">{en ? 'Use up to 500 UTF-8 bytes.' : '备注最多 500 个 UTF-8 字节。'}</span>}
              {claim.isError && <p className="field-error" role="alert">{unknown
                ? (en ? 'Submission unconfirmed. Check your orders before submitting again.' : '提交结果待核对，请先刷新订单确认状态。')
                : (en ? 'Check the order number and proof. Only unpaid, unexpired manual orders are eligible.' : '请核对订单号与凭证，仅未过期的待支付人工订单可申请核销。')}</p>}
              <Button variant="primary" type="submit" className="w-full billing-primary-cta" loading={claim.isPending} disabled={submitDisabled}>
                {text.billing.claimSubmit}
              </Button>
            </form>
          </section>
        </aside>
      </div>
    </div>
  );
}
