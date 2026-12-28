import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { postJSON } from '../../../api';
import { DialogShell, IconButton } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { byteLength, money, parseCents, rejected, requestId, wholeNumber, type Order } from '../../billing/contracts';
import { refreshAccount, refreshOrders } from '../../billing/queries';
import '../../../styles/automation.css';

export type OrderAction = { kind: 'approve' | 'reject' | 'compensate'; order: Order } | { kind: 'settle'; order?: never };

const titles = {
  approve: ['核准人工付款', 'Approve manual payment'],
  reject: ['拒绝人工核销', 'Reject manual claim'],
  compensate: ['发放服务补偿', 'Issue service credit'],
  settle: ['核实交付并结算', 'Settle verified delivery']
};

export function OrderActionDialog({ action, close }: { action: OrderAction; close: () => void }) {
  const en = useAppStore(s => s.language) === 'en-US';
  const text = useText();
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [operation, setOperation] = useState('');
  const [owner, setOwner] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [ref] = useState(requestId);
  const { kind, order } = action;
  const settle = kind === 'settle';
  const credit = kind === 'compensate';
  const title = titles[kind][en ? 1 : 0];
  const cents = parseCents(amount);
  const userId = wholeNumber(owner);
  const opId = wholeNumber(operation);
  const reasonBytes = byteLength(reason);
  const amountOk = cents != null && (settle || (credit && cents > 0 && cents <= order.amount_cents));
  const valid = (kind === 'approve' || (reasonBytes > 0 && reasonBytes <= 240)) &&
    (!(settle || credit) || amountOk) && (!settle || (userId && opId));
  const mutationKey = ['billing-order-change'];
  const submit = useMutation({
    mutationKey,
    retry: false,
    gcTime: 0,
    mutationFn: async () => {
      if (settle) {
        const result = await postJSON<{ operation_id: number; settled: boolean }>(`/api/admin/wallet-operations/${opId}/settle`, {
          user_id: userId, due_cents: cents, reason: reason.trim()
        });
        if (!result?.settled || result.operation_id !== opId) throw new Error('Unconfirmed settlement');
      } else if (credit) {
        const result = await postJSON<{ operation_id: number; order_id: number; amount_cents: number }>(
          `/api/admin/orders/${order.id}/compensate`, { request_id: ref, amount_cents: cents, reason: reason.trim() }
        );
        if (!result?.operation_id || result.order_id !== order.id || result.amount_cents !== cents) throw new Error('Unconfirmed credit');
      } else {
        const result = await postJSON<Order>(`/api/admin/orders/${order.id}/manual-${kind}`, kind === 'reject' ? { reason: reason.trim() } : {});
        if (result?.id !== order.id || result.status !== (kind === 'reject' ? 'cancelled' : 'paid')) throw new Error('Unconfirmed review');
      }
    },
    onSuccess: () => {
      toast.success(`${title} · ${en ? 'Completed' : '已完成'}`);
      close();
    },
    onSettled: () => {
      void refreshOrders(client);
      if (kind !== 'reject') void refreshAccount(client);
    }
  });
  const uncertain = submit.isError && !rejected(submit.error);
  const changed = submit.isError && !credit && !settle && rejected(submit.error);
  const locked = submit.isPending || uncertain || changed;
  const closeSafe = () => {
    if (!submit.isPending) close();
  };
  return (
    <DialogShell open as="form" titleId="order-review-title" onClose={closeSafe}
      onSubmit={event => {
        event.preventDefault();
        if (client.isMutating({ mutationKey })) return;
        if (!valid || locked) return;
        if ((credit || settle) && !confirm) setConfirm(true);
        else submit.mutate();
      }}>
      <div className="modal-header">
        <div>
          <h2 id="order-review-title">{title}</h2>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} disabled={submit.isPending} onClick={closeSafe}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="modal-body grid gap-3.5 text-sm">
        {order && (
          <div className="order-summary-inset">
            <div className="order-summary-inset-top">
              <code className="automation-code">{order.order_no}</code>
              <strong className="text-sm tabular-nums text-[var(--foreground)]">{money(order.amount_cents)}</strong>
            </div>
            <span className="text-xs text-[var(--muted)]">
              {order.user_email || `#${order.user_id}`} · {order.kind === 'topup' ? (en ? 'Top-up' : '余额充值') : order.plan_name || `#${order.plan_id}`}
            </span>
            {order.claim_note && (
              <p className="m-0 whitespace-pre-wrap border-t border-[var(--border)] pt-2 text-xs text-[var(--muted)]">
                {text.admin.orders.claimNoteLabel} · {order.claim_note}
              </p>
            )}
          </div>
        )}
        {kind === 'approve' && <p className="m-0 text-xs leading-5 text-[var(--muted)]">{en ? 'Approve only after verifying the transfer. Approval applies the plan or credits the top-up.' : '确认已核实收款。通过后将开通套餐或充值到账。'}</p>}
        {kind === 'reject' && <p className="m-0 text-xs leading-5 text-[var(--muted)]">{en ? 'Rejection cancels this order. The customer can see your reason.' : '拒绝后订单终止，用户可以看到拒绝原因。'}</p>}
        {credit && <p className="m-0 text-xs leading-5 text-[var(--muted)]">{en ? 'Credit the user’s wallet separately. Total credits cannot exceed the original payment. The order stays paid.' : '向用户钱包单独入账，累计补偿不得超过订单实付。原单保持已支付。'}</p>}
        {settle && <p className="m-0 text-xs leading-5 text-[var(--muted)]">{en ? 'Use verified pending delivery records only. Enter the final amount due. The difference is returned to the wallet. Use zero only for confirmed non-delivery.' : '仅处理已核实的待交付流水。填写最终应收，实扣差额退回钱包。仅确认完全未交付时填 0，结果不明请暂停。'}</p>}
        <fieldset className="grid min-w-0 gap-3" disabled={locked || confirm}>
          {settle && <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-[var(--muted)]">{en ? 'Operation ID' : '操作编号'}</span>
              <Input inputMode="numeric" value={operation} onChange={e => setOperation(e.target.value)} required />
            </label>
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-[var(--muted)]">{en ? 'User ID' : '用户编号'}</span>
              <Input inputMode="numeric" value={owner} onChange={e => setOwner(e.target.value)} required />
            </label>
          </div>}
          {(credit || settle) && <label className="grid gap-1.5">
            <span className="text-xs font-medium text-[var(--muted)]">{settle ? (en ? 'Final amount due (CNY)' : '最终应收（元）') : (en ? 'Credit (CNY)' : '补偿金额（元）')}</span>
            <Input inputMode="decimal" required value={amount} onChange={e => setAmount(e.target.value)} aria-invalid={Boolean(amount) && !amountOk} />
          </label>}
          {kind !== 'approve' && <label className="grid gap-1.5">
            <span className="text-xs font-medium text-[var(--muted)]">{kind === 'reject' ? (en ? 'Rejection reason' : '拒绝原因') : (en ? 'Reason' : '处理原因')}</span>
            <textarea className="input-textarea" required rows={3} value={reason} onChange={e => setReason(e.target.value)} aria-invalid={reasonBytes > 240} />
            <span className="text-xs tabular-nums text-[var(--muted)]">{reasonBytes} / 240 {en ? 'UTF-8 bytes' : 'UTF-8 字节'}</span>
          </label>}
        </fieldset>
        {confirm && cents != null && (
          <div className="order-confirm-banner" role="status">
            <span>
              {settle
                ? `${en ? 'Operation' : '操作'} #${opId} · ${en ? 'User' : '用户'} #${userId} · ${en ? 'Due' : '应收'}`
                : `${title}${order ? ` · ${order.user_email || `#${order.user_id}`}` : ''}`}
            </span>
            <strong className="tabular-nums">{money(cents)}</strong>
          </div>
        )}
        {submit.isError && <div className="batch-alert-banner" role="alert">
          <div className="grid gap-1">
            <span>
              {uncertain ? (en ? 'Result unconfirmed. Verify records before attempting another action.' : '结果待核实，请先核对记录，勿重复操作。') : changed
                ? (en ? 'Review declined. Refresh and verify the order status.' : '审核未受理，请刷新并核对订单状态。')
                : (en ? 'Request declined. Verify the original record, amount and previous adjustments.' : '处理未受理，请核对原记录、金额和已处理的差额。')}
            </span>
            {uncertain && credit && <p className="m-0 break-all text-xs">{en ? 'Reference ' : '流水参考号 '}<code className="font-mono">{ref}</code></p>}
          </div>
        </div>}
      </div>
      <div className="modal-footer flex-wrap">
        <Button type="button" variant="secondary" disabled={submit.isPending} onClick={closeSafe}>{text.common.cancel}</Button>
        {confirm && !locked && <Button type="button" variant="ghost" onClick={() => { setConfirm(false); submit.reset(); }}>{en ? 'Edit' : '修改'}</Button>}
        <Button type="submit" disabled={!valid || locked} loading={submit.isPending}>
          {(settle || credit) && !confirm ? (en ? 'Review details' : '核对明细') : title}
        </Button>
      </div>
    </DialogShell>
  );
}
