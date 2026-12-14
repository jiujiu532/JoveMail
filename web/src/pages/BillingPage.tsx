import { useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftRight,
  FileCheck2,
  Gift,
  ReceiptText,
  RefreshCw,
  Sparkles,
  Wallet
} from 'lucide-react';
import { toast } from 'sonner';
import type { BillingBalanceDTO, BillingOrderDTO, ManualClaimInput, PaginatedResponse, PlanDTO } from '../api';
import { api, postJSON } from '../api';
import { billingReasonLabel, claimErrorMessage } from '../lib/billingErrors';
import { useText } from '../locales';
import { useAppStore } from '../store';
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
  const language = useAppStore((state) => state.language);
  const setPage = useAppStore((state) => state.setPage);
  const isEn = language === 'en-US';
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

  const ordersTotal = orders.data?.total ?? orders.data?.items.length ?? 0;
  const ledgerTotal = balance.data?.entries.total ?? balance.data?.entries.items.length ?? 0;
  const pendingOrdersCount = (orders.data?.items || []).filter(
    (order) => order.status === 'pending' || order.status === 'manual_review'
  ).length;

  const orderColumns: DataTableColumn[] = [
    { key: 'order_no', header: text.billing.colOrderNo, minWidth: '12rem' },
    { key: 'plan', header: text.billing.colPlan, width: '7rem' },
    { key: 'duration', header: text.billing.colDuration, align: 'center', width: '5.5rem' },
    { key: 'amount', header: text.billing.colAmount, align: 'right', width: '7rem' },
    { key: 'status', header: text.billing.colStatus, align: 'center', width: '8rem' },
    { key: 'created', header: text.billing.colTime, align: 'right', width: '8rem' }
  ];

  const orderRows: DataTableRow[] = (orders.data?.items || []).map((order) => ({
    key: order.id,
    cells: [
      <code key="no" className="billing-order-code">{order.order_no}</code>,
      order.plan_name || planNameById.get(order.plan_id) || `#${order.plan_id}`,
      <span key="duration">{text.billing.durationLabels[order.duration] || order.duration}</span>,
      <span className="font-mono font-semibold tabular-nums" key="amount">{formatCents(order.amount_cents)}</span>,
      <OrderStatusPill key="status" status={order.status} />,
      relativeTime(order.created_at)
    ]
  }));

  const ledgerColumns: DataTableColumn[] = [
    { key: 'time', header: text.billing.ledgerColTime, width: '9rem' },
    { key: 'reason', header: text.billing.ledgerColReason, width: '9rem' },
    { key: 'ref', header: text.billing.ledgerColRef, minWidth: '11rem' },
    { key: 'delta', header: text.billing.ledgerColDelta, align: 'right', width: '8rem' }
  ];

  const ledgerRows: DataTableRow[] = (balance.data?.entries.items || []).map((entry) => ({
    key: entry.id,
    cells: [
      relativeTime(entry.created_at),
      billingReasonLabel(entry.reason, text),
      entry.ref_id ? <code className="billing-order-code">{entry.ref_id}</code> : '-',
      <span
        className={`font-mono font-semibold tabular-nums ${
          entry.delta_cents < 0 ? 'text-[var(--bad)]' : entry.delta_cents > 0 ? 'text-[var(--good)]' : ''
        }`}
        key="delta"
      >
        {entry.delta_cents > 0 ? '+' : ''}
        {formatCents(entry.delta_cents)}
      </span>
    ]
  }));

  const ordersEmptyNode = (
    <div className="billing-empty-state">
      <span className="billing-empty-badge" aria-hidden="true">
        <ReceiptText size={20} />
      </span>
      <div className="billing-empty-copy">
        <strong className="billing-empty-title">{text.billing.ordersEmpty}</strong>
        <p className="billing-empty-desc">
          {isEn
            ? 'Subscription orders and payment records will appear here once you choose a plan.'
            : '开通套餐后的支付与核销记录会汇总在此，待支付订单 30 分钟内有效。'}
        </p>
      </div>
      <Button
        size="sm"
        variant="secondary"
        leadingIcon={<Sparkles size={14} />}
        onClick={() => setPage('pricing')}
      >
        {isEn ? 'Browse Plans' : '浏览套餐'}
      </Button>
    </div>
  );

  const ledgerEmptyNode = (
    <div className="billing-empty-state">
      <span className="billing-empty-badge billing-empty-badge-soft" aria-hidden="true">
        <ArrowLeftRight size={20} />
      </span>
      <div className="billing-empty-copy">
        <strong className="billing-empty-title">{text.billing.ledgerEmpty}</strong>
        <p className="billing-empty-desc">
          {isEn
            ? 'Redeem a balance CDK or earn domain rewards to see account balance changes.'
            : '兑换余额 CDK、完成订单入账或获得捐域奖励后，这里将记录每笔明细。'}
        </p>
      </div>
      <div className="billing-empty-actions">
        <Button
          size="sm"
          variant="secondary"
          leadingIcon={<Gift size={14} />}
          onClick={() => setPage('redeem')}
        >
          {isEn ? 'Redeem CDK' : '去兑换 CDK'}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setPage('pricing')}
        >
          {isEn ? 'Browse Plans' : '浏览套餐'}
        </Button>
      </div>
    </div>
  );

  return (
    <div className="dashboard-home billing-page" role="main">
      {/* 顶部 3 列财务概览 KPI 条 */}
      <section className="billing-kpi-grid" aria-label={isEn ? 'Financial overview' : '财务概览'}>
        <article className="billing-kpi-card billing-kpi-card-primary">
          <div className="billing-kpi-top">
            <span className="billing-kpi-icon billing-kpi-icon-primary" aria-hidden="true">
              <Wallet size={17} />
            </span>
            <span className="billing-kpi-label">{isEn ? 'Account Balance' : '账户余额'}</span>
          </div>
          <div className="billing-kpi-main-row">
            <strong className="billing-kpi-value billing-kpi-value-accent">
              {balance.isLoading ? '—' : formatCents(balance.data?.balance_cents ?? 0)}
            </strong>
            <div className="billing-kpi-actions">
              <Button
                size="sm"
                variant="primary"
                className="billing-primary-cta"
                leadingIcon={<Gift size={14} />}
                onClick={() => setPage('redeem')}
              >
                {isEn ? 'Redeem CDK' : '去兑换 CDK'}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                leadingIcon={<Sparkles size={14} />}
                onClick={() => setPage('pricing')}
              >
                {isEn ? 'Upgrade Plan' : '升级套餐'}
              </Button>
            </div>
          </div>
          <p className="billing-kpi-meta">
            {isEn
              ? 'Available for plan purchases and instant quota upgrades.'
              : '可用于开通套餐、续期或按需消费，CDK 兑换即时到账。'}
          </p>
        </article>

        <article className="billing-kpi-card">
          <div className="billing-kpi-top">
            <span className="billing-kpi-icon" aria-hidden="true">
              <ReceiptText size={17} />
            </span>
            <span className="billing-kpi-label">{isEn ? 'Total Orders' : '订单总数'}</span>
          </div>
          <strong className="billing-kpi-value">
            {orders.isLoading ? '—' : ordersTotal}
          </strong>
          <p className="billing-kpi-meta">
            {pendingOrdersCount > 0
              ? (isEn ? `${pendingOrdersCount} awaiting payment or review` : `${pendingOrdersCount} 笔待支付或审核中`)
              : (isEn ? 'All payment orders in sync' : '支持在线支付与人工核销')}
          </p>
        </article>

        <article className="billing-kpi-card">
          <div className="billing-kpi-top">
            <span className="billing-kpi-icon" aria-hidden="true">
              <ArrowLeftRight size={17} />
            </span>
            <span className="billing-kpi-label">{isEn ? 'Ledger Entries' : '流水笔数'}</span>
          </div>
          <strong className="billing-kpi-value">
            {balance.isLoading ? '—' : ledgerTotal}
          </strong>
          <p className="billing-kpi-meta">
            {isEn ? 'Balance credits, debits & rewards' : '入账、扣款与奖励全量可追溯'}
          </p>
        </article>
      </section>

      {/* 不对称 2 列布局：左列订单与流水，右列人工核销申请 */}
      <div className="billing-workspace-grid">
        <div className="billing-records-col">
          <section className="panel billing-section-panel">
            <div className="panel-header billing-panel-header">
              <div className="billing-panel-heading">
                <h2 className="page-title-with-tip">
                  <span>{text.billing.ordersTitle}</span>
                  <InfoTip wide text={text.billing.ordersDesc} />
                </h2>
                <span className="billing-count-pill">{ordersTotal}</span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                leadingIcon={<RefreshCw size={14} className={orders.isFetching ? 'animate-spin' : undefined} />}
                onClick={() => void orders.refetch()}
                disabled={orders.isFetching}
              >
                {text.common.refresh}
              </Button>
            </div>
            <DataTable
              ariaLabel={text.billing.ordersTitle}
              density="compact"
              emptyLabel={ordersEmptyNode}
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

          <section className="panel billing-section-panel">
            <div className="panel-header billing-panel-header">
              <div className="billing-panel-heading">
                <h2 className="page-title-with-tip">
                  <span>{text.billing.ledgerTitle}</span>
                </h2>
                <span className="billing-count-pill">{ledgerTotal}</span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                leadingIcon={<RefreshCw size={14} className={balance.isFetching ? 'animate-spin' : undefined} />}
                onClick={() => void balance.refetch()}
                disabled={balance.isFetching}
              >
                {text.common.refresh}
              </Button>
            </div>
            <DataTable
              ariaLabel={text.billing.ledgerTitle}
              density="compact"
              emptyLabel={ledgerEmptyNode}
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
        </div>

        <aside className="billing-claim-col">
          <section className="panel billing-claim-panel">
            <div className="billing-claim-head">
              <span className="billing-claim-icon" aria-hidden="true">
                <FileCheck2 size={18} />
              </span>
              <div className="billing-claim-head-copy">
                <h2 className="page-title-with-tip">
                  <span>{text.billing.claimTitle}</span>
                  <InfoTip wide text={text.billing.claimDesc} />
                </h2>
                <p className="billing-claim-desc">{text.billing.claimDesc}</p>
              </div>
            </div>

            <form className="billing-claim-form" onSubmit={submitClaim}>
              <label className="billing-field">
                <span className="billing-field-label">{text.billing.claimOrderNo}</span>
                <Input
                  className="mono-input"
                  value={claimOrderNo}
                  placeholder={text.billing.claimOrderNoPlaceholder}
                  onChange={(event) => setClaimOrderNo(event.target.value)}
                  required
                />
              </label>
              <label className="billing-field">
                <span className="billing-field-label">{text.billing.claimNote}</span>
                <Input
                  value={claimNote}
                  placeholder={text.billing.claimNotePlaceholder}
                  onChange={(event) => setClaimNote(event.target.value)}
                  required
                />
              </label>
              <Button
                variant="primary"
                type="submit"
                className="w-full billing-primary-cta"
                loading={claim.isPending}
                disabled={claim.isPending || !claimOrderNo.trim() || !claimNote.trim()}
              >
                {text.billing.claimSubmit}
              </Button>
            </form>

            <ol className="billing-claim-steps">
              <li>
                <span className="billing-step-num">1</span>
                <span>{isEn ? 'Copy the pending order number from your checkout dialog or table.' : '从下单弹窗或左侧订单表复制待支付订单号。'}</span>
              </li>
              <li>
                <span className="billing-step-num">2</span>
                <span>{isEn ? 'Include transfer tail digits or payer note for fast matching.' : '填写付款渠道与凭证尾号，方便管理员快速核对。'}</span>
              </li>
              <li>
                <span className="billing-step-num">3</span>
                <span>{isEn ? 'Plan quota activates automatically right after approval.' : '审核通过后套餐与配额即时生效，无需重复下单。'}</span>
              </li>
            </ol>
          </section>
        </aside>
      </div>
    </div>
  );
}
