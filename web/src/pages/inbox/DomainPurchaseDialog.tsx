import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { postJSON } from '../../api';
import type { ApiSchema } from '../../lib/openapiClient';
import { useAppStore } from '../../store';
import { PurchaseTermsDialog } from '../mail/PurchaseTerms';
import type { useMailboxGeneration } from './useMailboxGeneration';

type Quote = NonNullable<ApiSchema<'EnvelopeDomainQuote'>['data']>;
type Mode = NonNullable<ApiSchema<'DomainPurchaseRequest'>['payment_mode']>;
export type Payment = {
  payment_mode: Mode;
  expected_cents: number;
  expected_covered: number;
  expected_unit_cents: number;
  request_id: string;
};
type Generation = ReturnType<typeof useMailboxGeneration>;

function validQuote(value: Quote, count: number, hours: number, mode: Mode) {
  return value?.payment_mode === mode && value.count === count && value.ttl_hours === hours &&
    typeof value.public_domain === 'boolean' && Number.isSafeInteger(value.holding_remaining) && value.holding_remaining >= -1 &&
    [value.covered, value.paid_units, value.unit_cents, value.amount_cents].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    value.paid_units * value.unit_cents === value.amount_cents &&
    (value.public_domain && value.unit_cents > 0 ? value.paid_units + value.covered === count : value.paid_units + value.covered === 0) &&
    (mode !== 'plan' || value.amount_cents === 0) && (mode !== 'balance' || value.covered === 0);
}

export function DomainPurchaseDialog({ generation }: { generation: Generation }) {
  const zh = useAppStore((s) => s.language === 'zh-CN');
  const [mode, setMode] = useState<Mode>('plan');
  const [requestId] = useState(() => crypto.randomUUID());
  const request = generation.proposal!;
  const { payload, count, ttlHours, quoteRequired } = request;
  const query = useQuery({
    queryKey: ['domain-quote', requestId, mode],
    enabled: quoteRequired && !generation.cannotConfirm,
    queryFn: async ({ signal }) => {
      const result = await postJSON<Quote>('/api/billing/domain-quote', {
        ...payload, count, ttl_hours: ttlHours, payment_mode: mode
      }, { signal });
      if (!validQuote(result, count, ttlHours, mode)) throw new Error('Invalid purchase quote');
      return result;
    },
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false
  });
  const quote = query.data;
  const holding = quote?.holding_remaining ?? generation.quantity.limits?.allowances.find((row) => row.kind === 'holding')?.remaining;
  const waiting = quoteRequired && (query.isFetching || query.isError || !quote || quote.payment_mode !== mode);
  const labels = zh
    ? { plan: '仅套餐', combined: '套餐＋余额', balance: '仅余额' }
    : { plan: 'Plan only', combined: 'Plan + balance', balance: 'Balance only' };
  const money = (cents: number) => `¥${(cents / 100).toFixed(2)}`;
  return (
    <PurchaseTermsDialog category="domain" count={count} hours={ttlHours} disabled={generation.cannotConfirm}
      pendingQuote={waiting} onCancel={generation.cancelGeneration} onAccept={() => {
        if (waiting) return;
        generation.confirmGeneration(quoteRequired && quote ? {
          payment_mode: mode, request_id: requestId, expected_cents: quote.amount_cents,
          expected_covered: quote.covered, expected_unit_cents: quote.unit_cents
        } : undefined);
      }}>
      <div className="mb-4 grid gap-2 text-sm">
        <span>{zh ? '持有余量' : 'Holding capacity left'} · {holding == null || holding < 0 ? (zh ? '不限' : 'Unlimited') : holding}</span>
        {quoteRequired && (
          <>
            <div className="flex flex-wrap gap-1" role="group" aria-label={zh ? '本次付款方式' : 'Payment method for this order'}>
              {(['plan', 'combined', 'balance'] as const).map((key) => (
                <button className={key === mode ? 'btn-primary' : 'btn-secondary'} type="button" key={key}
                  aria-pressed={key === mode} onClick={() => setMode(key)}>{labels[key]}</button>
              ))}
            </div>
            <p className="text-xs text-[var(--muted)]">{mode === 'combined'
              ? (zh ? '先抵扣本月套餐次数，剩余部分从余额扣款。' : 'Apply this month’s plan allowance first and pay the rest from your balance.')
              : mode === 'plan' ? (zh ? '套餐不足时整单拒绝，不使用余额。' : 'Insufficient plan coverage cancels the whole order.')
                : (zh ? '仅使用余额，保留套餐次数。' : 'Pay from your balance and keep your plan allowance.')}</p>
          </>
        )}
        {query.isError ? <div role="alert" className="field-error">
          {zh ? '未能确认整单报价，请核对套餐余量和付款方式。' : 'Unable to quote this order. Check the allowance and payment method.'}
          <button className="btn-secondary" type="button" onClick={() => void query.refetch()}>{zh ? '重试' : 'Retry'}</button>
        </div> : waiting ? <span role="status">{zh ? '正在核价…' : 'Checking price…'}</span> : (
          <div className="grid gap-1 border-t border-[var(--border)] pt-2 tabular-nums" aria-live="polite">
            <span>{zh ? `套餐抵扣 ${quote?.covered ?? 0} 个 · 自费 ${quote?.paid_units ?? 0} 个` : `Plan covers ${quote?.covered ?? 0} · Self-paid ${quote?.paid_units ?? 0}`}</span>
            <span>{zh ? '单价' : 'Unit price'} {money(quote?.unit_cents ?? 0)} · <strong>{zh ? '实付' : 'Total'} {money(quote?.amount_cents ?? 0)}</strong></span>
          </div>
        )}
      </div>
    </PurchaseTermsDialog>
  );
}
