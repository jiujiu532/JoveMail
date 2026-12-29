import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { api, postJSON } from '../../../api';
import { DialogShell, IconButton, LoadingIndicator } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { byteLength, money, parseCents, rejected, requestId, type Order } from '../../billing/contracts';
import { refreshAccount, refreshOrders } from '../../billing/queries';
import '../../../styles/automation.css';

export type AdminOrderActionTarget = Order & {
  display_label_at_sale?: string;
  benefit_version_no?: number;
  compensated_cents?: number;
  remaining_compensatable_cents?: number;
};

export type OrderAction = {
  kind: 'approve' | 'reject' | 'compensate';
  order: AdminOrderActionTarget;
};

const titles = {
  approve: ['核准人工付款', 'Approve manual payment'],
  reject: ['拒绝人工核销', 'Reject manual claim'],
  compensate: ['发放服务补偿', 'Issue service credit'],
};

export function OrderActionDialog({ action, close }: { action: OrderAction; close: () => void }) {
  const en = useAppStore((s) => s.language) === 'en-US';
  const text = useText();
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [ref] = useState(requestId);
  const { kind, order } = action;
  const credit = kind === 'compensate';
  const title = titles[kind][en ? 1 : 0];
  const categoryBadge = credit
    ? en
      ? 'Root service credit'
      : 'Root 专属 · 服务补偿'
    : en
      ? 'Manual review'
      : '人工审核';

  // 服务补偿必须先拉取单笔订单详情核对累计补偿与剩余可补上限，严禁盲用列表原单金额提交
  const detailQuery = useQuery({
    queryKey: queryKeys.admin.orderDetail(order.id),
    queryFn: async ({ signal }) => {
      const res = await api<{ order: AdminOrderActionTarget }>(`/api/admin/orders/${order.id}`, {
        signal,
      });
      if (!res?.order) {
        throw new Error(en ? 'Invalid order detail response' : '订单详情响应无效');
      }
      return res;
    },
    enabled: credit,
    retry: false,
    refetchOnMount: 'always',
  });

  const resolvedOrder = credit ? (detailQuery.data?.order ?? order) : order;
  const compensatedCents =
    typeof resolvedOrder.compensated_cents === 'number' &&
    Number.isFinite(resolvedOrder.compensated_cents)
      ? Math.max(0, resolvedOrder.compensated_cents)
      : 0;
  const rawRemainingCents =
    typeof resolvedOrder.remaining_compensatable_cents === 'number' &&
    Number.isFinite(resolvedOrder.remaining_compensatable_cents)
      ? resolvedOrder.remaining_compensatable_cents
      : Math.max(0, resolvedOrder.amount_cents - compensatedCents);
  const maxCreditCents = Math.max(0, Math.min(resolvedOrder.amount_cents, rawRemainingCents));

  const detailLoading = credit && (detailQuery.isLoading || detailQuery.isFetching);
  const detailError = credit && detailQuery.isError && !detailQuery.isFetching;
  const detailReady = !credit || (detailQuery.isSuccess && !detailQuery.isFetching);
  const exhausted = credit && detailReady && maxCreditCents <= 0;

  const cents = parseCents(amount);
  const reasonBytes = byteLength(reason);
  const amountOk = detailReady && cents != null && credit && cents > 0 && cents <= maxCreditCents;
  const valid =
    (kind === 'approve' || (reasonBytes > 0 && reasonBytes <= 240)) &&
    (!credit || amountOk);
  const mutationKey = ['billing-order-change'];
  const submit = useMutation({
    mutationKey,
    retry: false,
    gcTime: 0,
    mutationFn: async () => {
      if (credit) {
        const result = await postJSON<{ operation_id: number; order_id: number; amount_cents: number }>(
          `/api/admin/orders/${order.id}/compensate`,
          { request_id: ref, amount_cents: cents, reason: reason.trim() }
        );
        if (!result?.operation_id || result.order_id !== order.id || result.amount_cents !== cents) {
          throw new Error('Unconfirmed credit');
        }
      } else {
        const result = await postJSON<Order>(
          `/api/admin/orders/${order.id}/manual-${kind}`,
          kind === 'reject' ? { reason: reason.trim() } : {}
        );
        if (result?.id !== order.id || result.status !== (kind === 'reject' ? 'cancelled' : 'paid')) {
          throw new Error('Unconfirmed review');
        }
      }
    },
    onSuccess: () => {
      toast.success(`${title} · ${en ? 'Completed' : '已完成'}`);
      close();
    },
    onSettled: () => {
      void refreshOrders(client);
      void client.invalidateQueries({ queryKey: queryKeys.admin.orderDetail(order.id) });
      if (kind !== 'reject') {
        void refreshAccount(client);
        void client.invalidateQueries({ queryKey: queryKeys.admin.transactionsRoot });
      }
    },
  });
  const uncertain = submit.isError && !rejected(submit.error);
  const changed = submit.isError && !credit && rejected(submit.error);
  const locked = submit.isPending || uncertain || changed || detailLoading || detailError || exhausted;
  const closeSafe = () => {
    if (!submit.isPending) close();
  };
  const itemLabel =
    resolvedOrder.kind === 'topup'
      ? en
        ? 'Top-up'
        : '余额充值'
      : resolvedOrder.display_label_at_sale || resolvedOrder.plan_name || `#${resolvedOrder.plan_id}`;

  return (
    <DialogShell
      open
      as="form"
      titleId="order-review-title"
      onClose={closeSafe}
      onSubmit={(event) => {
        event.preventDefault();
        if (client.isMutating({ mutationKey })) return;
        if (!valid || locked || !detailReady) return;
        if (credit && !confirm) setConfirm(true);
        else submit.mutate();
      }}
    >
      <div className="modal-header">
        <div className="grid gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="order-review-title">{title}</h2>
            <span
              className={`status-pill ${credit ? 'status-warn' : 'status-ok'}`}
              data-order-action-badge={credit ? 'service-credit' : 'manual-review'}
            >
              {categoryBadge}
            </span>
          </div>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} disabled={submit.isPending} onClick={closeSafe}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="modal-body grid gap-3.5 text-sm">
        <div className="order-summary-inset">
          <div className="order-summary-inset-top">
            <code className="automation-code">{resolvedOrder.order_no}</code>
            <strong className="text-sm tabular-nums text-[var(--foreground)]">{money(resolvedOrder.amount_cents)}</strong>
          </div>
          <span className="text-xs text-[var(--muted)]">
            {resolvedOrder.user_email || `#${resolvedOrder.user_id}`} · {itemLabel}
            {resolvedOrder.benefit_version_no != null && resolvedOrder.benefit_version_no > 0
              ? ` · V${resolvedOrder.benefit_version_no}`
              : ''}
          </span>
          {credit && detailReady && compensatedCents > 0 ? (
            <span
              className="text-xs tabular-nums text-[var(--muted)]"
              data-testid="order-compensated-summary"
            >
              {en
                ? `Already credited ${money(compensatedCents)} · Remaining cap ${money(maxCreditCents)}`
                : `已累计补偿 ${money(compensatedCents)} · 剩余可补偿上限 ${money(maxCreditCents)}`}
            </span>
          ) : null}
          {resolvedOrder.claim_note && (
            <p className="m-0 whitespace-pre-wrap border-t border-[var(--border)] pt-2 text-xs text-[var(--muted)]">
              {text.admin.orders.claimNoteLabel} · {resolvedOrder.claim_note}
            </p>
          )}
        </div>
        {kind === 'approve' && (
          <p className="m-0 text-xs leading-5 text-[var(--muted)]">
            {en
              ? 'Manual review: approve only after verifying the transfer. Approval applies the plan or credits the top-up.'
              : '人工审核：请先核实线下/人工转账凭证。核准后将立即开通套餐或完成充值入账。'}
          </p>
        )}
        {kind === 'reject' && (
          <p className="m-0 text-xs leading-5 text-[var(--muted)]">
            {en
              ? 'Manual review: rejection cancels this order and displays your reason to the customer.'
              : '人工审核：拒绝后订单将终止，用户端会看到您填写的拒绝原因。'}
          </p>
        )}
        {credit && (
          <p className="m-0 text-xs leading-5 text-[var(--muted)]">
            {en
              ? 'Root-only service credit: credits the user’s wallet separately without altering the paid order. Cumulative credits cannot exceed original payment.'
              : 'Root 专属服务补偿：向用户钱包单独入账，累计补偿不得超过原单实付金额；原订单保持已支付且不撤回已授套餐。'}
          </p>
        )}
        {detailLoading ? (
          <div className="py-1" role="status" data-testid="order-detail-loading">
            <LoadingIndicator
              label={en ? 'Loading remaining compensation limit...' : '正在核对订单累计补偿与剩余上限...'}
            />
          </div>
        ) : detailError ? (
          <div className="batch-alert-banner" role="alert" data-testid="order-detail-error">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {en
                  ? 'Failed to load order compensation details. Retry before issuing a credit.'
                  : '订单补偿详情读取失败，核对剩余可补上限前不可提交补偿。'}
              </span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  void detailQuery.refetch();
                }}
              >
                {text.common.retry}
              </Button>
            </div>
          </div>
        ) : exhausted ? (
          <div className="batch-alert-banner" role="status" data-testid="order-compensation-exhausted">
            <span>
              {en
                ? 'Fully compensated — no remaining balance'
                : '已累计补偿满原单实付金额，无法继续补偿'}
            </span>
          </div>
        ) : null}
        <fieldset className="grid min-w-0 gap-3" disabled={locked || confirm}>
          {credit && (
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-[var(--muted)]">
                {en ? 'Credit (CNY)' : '补偿金额（元）'}
              </span>
              <Input
                inputMode="decimal"
                required
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                aria-invalid={Boolean(amount) && !amountOk}
              />
              <span className="text-xs tabular-nums text-[var(--muted)]" data-testid="order-credit-cap">
                {detailReady
                  ? en
                    ? `Maximum compensatable: ${money(maxCreditCents)}`
                    : `本次可补偿上限：${money(maxCreditCents)}`
                  : en
                    ? 'Maximum compensatable: —'
                    : '本次可补偿上限：—'}
              </span>
            </label>
          )}
          {kind !== 'approve' && (
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-[var(--muted)]">
                {kind === 'reject' ? (en ? 'Rejection reason' : '拒绝原因') : en ? 'Reason' : '补偿原因'}
              </span>
              <textarea
                className="input-textarea"
                required
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                aria-invalid={reasonBytes > 240}
              />
              <span className="text-xs tabular-nums text-[var(--muted)]">
                {reasonBytes} / 240 {en ? 'UTF-8 bytes' : 'UTF-8 字节'}
              </span>
            </label>
          )}
        </fieldset>
        {confirm && cents != null && (
          <div className="order-confirm-banner" role="status">
            <span>{`${title} · ${resolvedOrder.user_email || `#${resolvedOrder.user_id}`}`}</span>
            <strong className="tabular-nums">{money(cents)}</strong>
          </div>
        )}
        {submit.isError && (
          <div className="batch-alert-banner" role="alert">
            <div className="grid gap-1">
              <span>
                {uncertain
                  ? en
                    ? 'Result unconfirmed. Verify records before attempting another action.'
                    : '结果待核实，请先核对记录，勿重复操作。'
                  : changed
                    ? en
                      ? 'Review declined. Refresh and verify the order status.'
                      : '审核未受理，请刷新并核对订单状态。'
                    : en
                      ? 'Request declined. Verify the original record, amount and previous adjustments.'
                      : '处理未受理，请核对原订单实付金额与已发放的累计补偿。'}
              </span>
              {uncertain && credit && (
                <p className="m-0 break-all text-xs">
                  {en ? 'Reference ' : '流水参考号 '}
                  <code className="font-mono">{ref}</code>
                </p>
              )}
            </div>
          </div>
        )}
      </div>
      <div className="modal-footer flex-wrap">
        <Button type="button" variant="secondary" disabled={submit.isPending} onClick={closeSafe}>
          {text.common.cancel}
        </Button>
        {confirm && !locked && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setConfirm(false);
              submit.reset();
            }}
          >
            {en ? 'Edit' : '修改'}
          </Button>
        )}
        <Button type="submit" disabled={!valid || locked || !detailReady} loading={submit.isPending}>
          {credit && !confirm ? (en ? 'Review details' : '核对明细') : title}
        </Button>
      </div>
    </DialogShell>
  );
}
