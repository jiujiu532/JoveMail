import { useId, type ReactNode, type RefObject } from 'react';
import { Button, Input } from '../../components/ui';
import { useText } from '../../locales';
import type { useMailPlanes } from '../../hooks/useMailPlanes';
import { PlaneClosedNotice } from './MailPlaneLayout';
import { usePurchaseQueryIssue, type PurchaseIssue, type usePurchaseCount } from './usePurchaseCount';

type Quantity = ReturnType<typeof usePurchaseCount>;

// 缓存中的关闭开关仍阻止申请，到期只重读开关，不能据旧值断言管理员未开放。
export function PurchasePlaneStatus({ planes, title, description }: {
  planes: ReturnType<typeof useMailPlanes>;
  title: string;
  description: string;
}) {
  const labels = useText().placeholders;
  const issue = usePurchaseQueryIssue(labels, [{ query: planes, failure: labels.buyRulesFailed }]);
  return issue ? <PurchaseNotice issue={issue} /> : <PlaneClosedNotice title={title} description={description} />;
}

export function PurchaseNotice({ issue }: { issue: PurchaseIssue }) {
  const text = useText();
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs leading-relaxed" role="status">
      <span className="[overflow-wrap:anywhere]">{issue.message}</span>
      {issue.retry && <Button variant="secondary" size="sm" onClick={issue.retry}>{text.common.retry}</Button>}
    </div>
  );
}

export function PurchaseCountField({ quantity, inputRef, available = true, stock, mixedDomain, pairField, compactPair, inlineAction }: {
  quantity: Quantity;
  inputRef?: RefObject<HTMLInputElement | null>;
  available?: boolean;
  stock?: number;
  mixedDomain?: boolean;
  pairField?: ReactNode;
  /** 紧凑双列模式：用内联短前缀替代独立标签行，节省垂直空间 */
  compactPair?: boolean;
  /** 紧凑模式：数量输入框与主提交按钮并排同行，把左栏垂直空间让给下方邮箱列表 */
  inlineAction?: ReactNode;
}) {
  const text = useText();
  const labels = text.placeholders;
  const id = useId();
  const domain = quantity.plane === 'domain';
  const limits = available ? quantity.limits : undefined;
  const legal = limits && limits.max >= limits.min;
  const invalid = legal && !quantity.valid;
  const conditional = mixedDomain && !!limits?.allowances.length;
  const range = conditional ? labels.mixedDomainRange : labels.buyRange;
  const single = conditional ? labels.mixedDomainSingle : labels.buySingle;
  const remaining = { holding: labels.buyHolding, daily: labels.buyDaily, publicDaily: labels.buyPublicDaily };
  const shortage = { holding: labels.buyHoldingLow, daily: labels.buyDailyLow, publicDaily: labels.buyPublicDailyLow };
  const countInput = (
    <Input
      ref={inputRef}
      controlSize="sm"
      type="number"
      min={legal ? limits.min : undefined}
      max={legal ? limits.max : undefined}
      value={quantity.value}
      invalid={invalid}
      aria-label={domain ? text.inbox.buyCount : labels.buyCount}
      aria-describedby={id}
      onChange={(event) => quantity.setValue(event.target.value)}
    />
  );
  const countLabel = (
    <label className="grid min-w-0 gap-1">
      <span className="inbox-metric-label">{domain ? text.inbox.buyCount : labels.buyCount}</span>
      {countInput}
    </label>
  );
  return (
    <div className="grid min-w-0 gap-1 text-sm">
      {inlineAction ? (
        <div className="public-inline-order-row">
          <label className="public-inline-count" title={domain ? text.inbox.buyCount : labels.buyCount}>
            <span className="public-inline-count-tag">{domain ? text.inbox.buyCount : labels.buyCount}</span>
            {countInput}
          </label>
          {inlineAction}
        </div>
      ) : pairField && compactPair ? (
        <div className="inbox-composer-metrics-row">
          <label className="public-inline-count" title={domain ? text.inbox.buyCount : labels.buyCount}>
            <span className="public-inline-count-tag">{domain ? text.inbox.buyCount : labels.buyCount}</span>
            {countInput}
          </label>
          {pairField}
        </div>
      ) : pairField ? (
        <div className="inbox-composer-metrics-row">
          {countLabel}
          {pairField}
        </div>
      ) : countLabel}
      <div id={id} className="grid min-w-0 gap-0.5 text-[11px] leading-snug text-[var(--muted)] [overflow-wrap:anywhere]">
        {available && quantity.issue && <PurchaseNotice issue={quantity.issue} />}
        {limits && (
          <div role="status" className="grid gap-0.5">
            <p className="font-medium text-[var(--foreground)]">
              {(limits.max < limits.min ? labels.buyMinimum : limits.min === limits.max ? single : range)
                .replace('{min}', String(limits.min)).replace('{max}', String(limits.max))}
            </p>
            {limits.allowances.length > 0 && (
              <p>{limits.allowances.map(({ kind, remaining: left }) =>
                remaining[kind].replace('{count}', left === null ? labels.buyUnlimited : String(left))
              ).join(' · ')}</p>
            )}
            {stock != null && stock < limits.min && <p>{stock === 0 ? labels.buyStockEmpty : labels.buyStockLow}</p>}
            {limits.allowances.map(({ kind, remaining: left, resetAt }) => left != null && left < limits.min && (
              <p key={kind}>
                {shortage[kind]}
                {resetAt && ` ${labels.buyReset.replace('{time}', new Date(resetAt).toLocaleString())}`}
              </p>
            ))}
            {conditional && <p>{labels.mixedDomain}</p>}
            {invalid && <p className="text-[var(--bad)]">{domain ? text.inbox.generationCountInvalid : labels.countOutOfRange}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
