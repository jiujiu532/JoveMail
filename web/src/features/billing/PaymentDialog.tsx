import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Copy, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  SITE_CALENDAR_UNCONFIRMED_CODE,
  api,
  isClientVersionMismatchError,
  postJSON,
  type CheckoutResultDTO,
  type PaginatedResponse
} from '../../api';
import { DialogShell, IconButton } from '../../components/shared';
import { Button } from '../../components/ui';
import { isPriceChangedError } from '../../lib/billingErrors';
import { queryKeys } from '../../lib/queryKeys';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { money, rejected, requestId, type Order, type Payment } from './contracts';
import { refreshAccount, refreshBilling, refreshOrders, useWallet } from './queries';

type Channel = 'site' | 'wallet' | 'exchange';
type Checkout = CheckoutResultDTO & { order: Order };
type Receipt = { operation_id: number; request_id: string; amount_cents: number; calls: number };

async function pay(item: Payment, channel: Channel, ref: string) {
  if (item.kind === 'exchange') {
    const result = await postJSON<Receipt>('/api/billing/exchange', {
      request_id: ref, expected_cents: item.cents, expected_calls: item.calls
    });
    if (!result?.operation_id || result.request_id !== ref || result.amount_cents !== item.cents || result.calls !== item.calls) {
      throw new Error('Unconfirmed exchange');
    }
    return { type: 'exchange' } as const;
  }

  const input = {
    request_id: ref,
    expected_cents: item.cents,
    ...(item.kind === 'topup'
      ? { kind: 'topup' }
      : {
          plan_id: item.id,
          duration: item.duration,
          ...(item.benefitId ? { expected_benefit_id: item.benefitId } : {})
        }),
    ...(channel === 'wallet' ? { provider: 'wallet' } : {})
  };
  const result = await postJSON<Checkout>('/api/billing/checkout', input);
  const order = result?.order;
  if (!order?.id || !order.order_no || order.kind !== item.kind || order.amount_cents !== item.cents ||
    order.provider !== result.provider || (item.kind === 'plan' && (order.plan_id !== item.id || order.duration !== item.duration))) {
    throw new Error('Unconfirmed order');
  }
  if (channel === 'wallet') {
    if (result.provider !== 'wallet' || order.status !== 'paid') throw new Error('Unconfirmed payment');
    return { type: 'wallet' } as const;
  }

  // 同通道的新订单会取代旧单。跳转或展示付款指引前，用全新读取核对回执归属与状态。
  const latest = await api<PaginatedResponse<Order>>('/api/billing/orders?page=1&per_page=10', { method: 'GET' });
  const current = latest.items.find(row => row.id === order.id && row.order_no === order.order_no);
  if (!current || current.status !== 'pending' || current.provider !== order.provider || current.amount_cents !== item.cents ||
    !(Date.parse(current.expire_at) > Date.now())) throw new Error('Order no longer payable');
  if (result.provider === 'manual') return { type: 'manual', result } as const;
  if (result.provider === 'epay' && result.pay_url) {
    const url = new URL(result.pay_url);
    if (url.protocol === 'https:' || url.protocol === 'http:') return { type: 'epay', url: url.href } as const;
  }
  throw new Error('Unconfirmed payment method');
}

function readErrorCode(error: unknown): string {
  if (error instanceof ApiError && typeof error.code === 'string') {
    return error.code.trim().toUpperCase();
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const raw = (error as { code?: unknown }).code;
    if (typeof raw === 'string') return raw.trim().toUpperCase();
  }
  return '';
}

function isQuoteOrVersionConflict(error: unknown): boolean {
  if (!error) return false;
  const code = readErrorCode(error);
  if (code === CLIENT_VERSION_MISMATCH_CODE || code === SITE_CALENDAR_UNCONFIRMED_CODE) {
    return false;
  }
  const msg = error instanceof Error ? error.message.trim().toLowerCase() : '';
  if (msg === 'insufficient wallet balance' || msg.includes('request id already used')) {
    return false;
  }
  if (isPriceChangedError(error)) {
    return true;
  }
  if (code === 'VERSION_CONFLICT' || code === 'PRICE_CHANGED' || code === 'QUOTE_CHANGED') {
    return true;
  }
  if (
    msg.includes('price or entitlement changed') ||
    msg.includes('price changed') ||
    msg.includes('quote changed') ||
    msg.includes('quote mismatch') ||
    msg.includes('entitlement changed') ||
    msg.includes('exchange changed') ||
    msg.includes('exchange pack changed') ||
    msg.includes('benefit version')
  ) {
    return true;
  }
  return false;
}

export function PaymentDialog({ item, onClose, onOrders }: {
  item: Payment;
  onClose: () => void;
  onOrders: (manualOrderNo?: string) => void;
}) {
  const text = useText();
  const en = useAppStore(s => s.language) === 'en-US';
  const client = useQueryClient();
  const [ref] = useState(requestId);
  const [copied, setCopied] = useState(false);
  const wallet = useWallet(1, item.kind === 'plan');
  const payment = useMutation({
    mutationKey: ['billing-payment'],
    retry: false,
    gcTime: 0,
    mutationFn: (channel: Channel) => pay(item, channel, ref),
    onSettled: (_data, error) => {
      if (item.kind !== 'exchange') void refreshOrders(client);
      if (item.kind === 'plan') void refreshAccount(client);
      else void refreshBilling(client, queryKeys.billing.balanceRoot);
      if (error && !isClientVersionMismatchError(error) && (item.kind === 'plan' || isQuoteOrVersionConflict(error))) {
        void client.invalidateQueries({ queryKey: queryKeys.plans });
        void client.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      }
    }
  });
  const submit = (channel: Channel) => {
    if (payment.isPending || payment.isError || payment.isSuccess || client.isMutating({ mutationKey: ['billing-payment'] })) return;
    payment.mutate(channel, {
      onSuccess: receipt => {
        if (receipt.type === 'epay') window.location.assign(receipt.url);
        if (receipt.type === 'wallet' || receipt.type === 'exchange') {
          toast.success(receipt.type === 'exchange' ? (en ? 'API calls credited' : 'API 次数已到账') : (en ? 'Plan paid from wallet' : '套餐已用余额支付'));
          onClose();
        }
      }
    });
  };
  const manual = payment.data?.type === 'manual' ? payment.data.result : null;
  const title = item.kind === 'plan' ? `${item.name} · ${text.billing.durationLabels[item.duration]}`
    : item.kind === 'topup' ? (en ? 'Top up wallet' : '充值余额') : (en ? 'Exchange for API calls' : '兑换 API 次数');
  const locked = payment.isPending || payment.data?.type === 'epay';
  const balance = wallet.isSuccess && !wallet.isFetching ? wallet.data.balance_cents : undefined;
  const error = payment.error;
  const unknown = error && !rejected(error);
  const isVersionMismatch = isClientVersionMismatchError(error);
  const isInsufficientBalance = error?.message === 'insufficient wallet balance';
  const isPriceOrBenefitConflict = !isVersionMismatch && !isInsufficientBalance && isQuoteOrVersionConflict(error);
  const conflictMessage =
    item.kind === 'topup'
      ? (en ? 'Top-up price changed. Close and confirm the updated quote.' : '充值报价已变更，已刷新最新价格，请重新核对金额后再确认。')
      : item.kind === 'exchange'
        ? (en ? 'Exchange pack quote changed. Close and confirm the updated price.' : '兑换包报价或次数已变更，已刷新最新规则，请重新核对后再确认。')
        : (en ? 'Price or entitlement changed. Review the updated plan.' : '价格或权益已变更，已刷新最新报价，请重新核对金额后再确认。');
  const errorText = unknown
    ? (en ? 'Payment is unconfirmed. Check your orders and wallet activity before trying again.' : '结果待核对，请先查看订单和钱包流水，避免重复付款。')
    : isVersionMismatch
      ? (error.message || (en ? 'Client version mismatch. Please refresh the page to continue.' : '控制台版本与服务端不匹配，请手动刷新页面后再继续。'))
    : isInsufficientBalance ? (en ? 'Insufficient balance. Check your wallet.' : '余额不足，请核对可用余额。')
    : isPriceOrBenefitConflict ? conflictMessage
    : (en ? 'Request declined. Refresh prices and check your payment method.' : '请求未受理，请刷新价格并检查支付方式。');

  return (
    <DialogShell open titleId="payment-title" onClose={() => { if (!locked) onClose(); }}>
      <div className="modal-header">
        <h2 id="payment-title">{manual ? text.pricing.manualTitle : title}</h2>
        <IconButton title={text.common.close} disabled={locked} onClick={onClose}><X size={16} /></IconButton>
      </div>
      <div className="modal-body grid gap-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
          <span>{item.kind === 'exchange' ? `${item.calls.toLocaleString()} ${en ? 'API calls' : '次 API 调用'}` : text.billing.colAmount}</span>
          <strong className="text-xl tabular-nums">{money(item.cents)}</strong>
        </div>
        {manual ? (
          <>
            <p className="whitespace-pre-wrap break-words">{manual.instructions || text.billing.claimDesc}</p>
            <div className="flex flex-wrap items-center gap-2">
              <span>{text.pricing.manualOrderNo}</span><code className="break-all">{manual.order.order_no}</code>
              <IconButton title={text.common.copy} onClick={async () => {
                try {
                  await navigator.clipboard.writeText(manual.order.order_no);
                  setCopied(true);
                } catch {
                  toast.error(en ? 'Select and copy the order number manually.' : '请选中订单号手动复制。');
                }
              }}><Copy size={14} /></IconButton>
              {copied && <span role="status">{text.common.copied}</span>}
            </div>
            <p>{en ? 'Pay by ' : '付款截止 '}{new Date(manual.order.expire_at).toLocaleString(en ? 'en-US' : 'zh-CN')}</p>
          </>
        ) : error ? (
          <div role="alert" className="break-words text-[var(--bad)]">
            {errorText}
            {unknown && payment.variables !== 'site' && <p className="break-all text-xs">{en ? 'Reference ' : '流水参考号 '}{ref}</p>}
          </div>
        ) : item.kind === 'exchange' ? (
          <p>{en ? 'This amount will be deducted from your wallet. Authorized keys share the calls. Exchanges cannot be reversed.' : '确认后从货币余额扣款。已授权的密钥共用兑换所得次数，兑换后不可换回余额。'}</p>
        ) : (
          <>
            {item.kind === 'plan' && (
              <>
                <p>{en ? 'The highest active tier applies in full. Renewals extend the same plan. Other plans keep running.' : '同档续费累加时长，最高有效档整档生效，其他档位继续计时。'}</p>
                <p className="tabular-nums">{en ? 'Wallet balance ' : '可用余额 '}{balance == null ? '—' : money(balance)}
                  {balance != null && balance < item.cents && (en ? ' · Insufficient funds' : ' · 余额不足')}
                  {wallet.isError && <Button size="sm" variant="ghost" onClick={() => void wallet.refetch()}>{en ? 'Reload wallet' : '重查余额'}</Button>}
                </p>
              </>
            )}
            <p className="text-xs leading-5 text-[var(--muted)]">{en ? 'Site checkout uses EPay when configured, otherwise manual review. A new order replaces any unpaid order on the same channel.' : '站点支付优先使用易支付，未配置时走人工核销。新订单会取消同一通道的待支付订单。'}</p>
          </>
        )}
      </div>
      <div className="modal-footer flex-wrap">
        <Button variant="secondary" disabled={locked} onClick={onClose}>{error || manual ? text.common.close : text.common.cancel}</Button>
        {manual || error ? (
          <Button onClick={() => onOrders(manual?.order.order_no)}>{manual ? text.pricing.manualGotoBilling : (en ? 'Check billing' : '核对账单')}</Button>
        ) : (
          <>
            {item.kind === 'plan' && (
              <Button variant="secondary" disabled={locked || balance == null || balance < item.cents}
                loading={payment.isPending && payment.variables === 'wallet'} onClick={() => submit('wallet')}>
                {en ? 'Pay from wallet' : '余额支付'}
              </Button>
            )}
            <Button disabled={locked} loading={locked && payment.variables !== 'wallet'}
              onClick={() => submit(item.kind === 'exchange' ? 'exchange' : 'site')}>
              {item.kind === 'exchange' ? (en ? 'Confirm exchange' : '确认兑换') : (en ? 'Site checkout' : '站点支付')}
            </Button>
          </>
        )}
      </div>
    </DialogShell>
  );
}
