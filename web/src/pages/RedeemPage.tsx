import { useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Gift, RefreshCw, Sparkles, Wallet, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { DataTable, InfoTip, PaginationControls } from '../components/shared';
import { Button, Input, Panel } from '../components/ui';
import { relativeTime } from '../lib/display';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { listCDKRedemptions, redeemCDK } from '../features/cdk/api';
import type { CDKRedemptionDTO } from '../features/cdk/types';
import '../styles/automation.css';

const PAGE_SIZE = 20;

export function redeemErrorMessage(message: string, text: ReturnType<typeof useText>) {
  if (message === 'invalid code') return text.redeem.invalid;
  if (message === 'code is required') return text.redeem.required;
  if (message === 'already redeemed') return text.redeem.already;
  if (message === 'code fully redeemed') return text.redeem.full;
  return message;
}

export function RedeemPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const setPageNav = useAppStore((state) => state.setPage);
  const isEn = language === 'en-US';
  const queryClient = useQueryClient();
  const [code, setCode] = useState('');
  const [page, setPage] = useState(1);
  const [recent, setRecent] = useState<CDKRedemptionDTO | null>(null);

  const history = useQuery({
    queryKey: queryKeys.cdk.redemptions(page, PAGE_SIZE),
    queryFn: () => listCDKRedemptions(page, PAGE_SIZE)
  });

  const redeem = useMutation({
    mutationFn: () => redeemCDK(code.trim()),
    onSuccess: (result) => {
      toast.success(text.redeem.success);
      setCode('');
      setRecent(result);
      queryClient.invalidateQueries({ queryKey: queryKeys.cdk.redemptionsRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
      queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
    onError: (error: Error) => toast.error(redeemErrorMessage(error.message, text))
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!code.trim() || redeem.isPending) return;
    redeem.mutate();
  };

  const typeLabel = (type: string) => {
    if (type === 'balance') return text.redeem.typeBalance;
    if (type === 'plan') return text.redeem.typePlan;
    if (type === 'addon') return text.redeem.typeAddon;
    return type;
  };

  const typeBadgeClass = (type: string) => {
    if (type === 'balance') return 'status-pill status-ok';
    if (type === 'plan') return 'status-pill status-warn';
    return 'status-pill';
  };

  const historyTotal = history.data?.total ?? history.data?.items.length ?? 0;

  const emptyHistoryNode = (
    <div className="billing-empty-state">
      <span className="billing-empty-badge" aria-hidden="true">
        <Gift size={20} />
      </span>
      <div className="billing-empty-copy">
        <strong className="billing-empty-title">{text.redeem.empty}</strong>
        <p className="billing-empty-desc">
          {isEn
            ? 'Enter a valid CDK code above to instantly credit balance, plan time, or quota add-ons.'
            : '在上方输入有效兑换码即可立即到账，历史兑换凭证会安全归档在此。'}
        </p>
      </div>
    </div>
  );

  return (
    <div className="automation-page redeem-page">
      <div className="redeem-hero-grid">
        {/* 左卡：兑换控制台（禁止使用 h2，确保下方我的兑换记录为首个 h2） */}
        <Panel className="automation-panel redeem-console-panel">
          <div className="redeem-console-body">
            <div className="redeem-console-head">
              <span className="redeem-console-icon" aria-hidden="true">
                <Gift size={20} />
              </span>
              <div className="redeem-console-copy">
                <div className="redeem-console-title-row">
                  <span className="redeem-console-title">
                    {isEn ? 'Redeem CDK Console' : 'CDK 权益兑换台'}
                  </span>
                  <InfoTip
                    wide
                    text={[text.redeem.desc, text.redeem.pasteHint, text.redeem.quotaHint].filter(Boolean).join('\n')}
                  />
                </div>
                <p className="redeem-console-desc">{text.redeem.desc}</p>
              </div>
            </div>

            <form className="redeem-form" onSubmit={submit}>
              <div className="redeem-form-row">
                <label className="grid gap-1.5 text-sm">
                  <span className="field-label-with-tip text-xs font-semibold text-[var(--muted)]">
                    <span>{text.redeem.code}</span>
                  </span>
                  <Input
                    controlSize="lg"
                    className="redeem-code-input"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    placeholder={text.redeem.codePlaceholder}
                    autoComplete="off"
                    spellCheck={false}
                    required
                  />
                </label>
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="redeem-submit-btn"
                  leadingIcon={<Gift size={16} />}
                  loading={redeem.isPending}
                  disabled={!code.trim()}
                >
                  {text.redeem.submit}
                </Button>
              </div>
            </form>

            {recent ? (
              <div className="redeem-receipt-card" role="status">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--good)]">
                    <CheckCircle2 size={16} aria-hidden="true" />
                    {text.redeem.recentReceipt}
                  </span>
                  <span className={typeBadgeClass(recent.code_type)}>{typeLabel(recent.code_type)}</span>
                </div>
                <p className="text-xs text-[var(--muted)]">{text.redeem.recentReceiptDesc}</p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <code className="billing-order-code">{recent.code_prefix}</code>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      trailingIcon={<ArrowRight size={13} />}
                      onClick={() => setPageNav('billing')}
                    >
                      {text.redeem.goBilling}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setPageNav('inbox')}
                    >
                      {text.redeem.goInbox}
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          <div className="redeem-quick-strip">
            <Zap size={14} className="redeem-quick-strip-icon" aria-hidden="true" />
            <span>
              {isEn
                ? 'Supports balance, plan, and quota add-on codes · Instant credit · Whitespace trimmed automatically.'
                : '支持余额、套餐与加油包兑换码 · 核验后即时到账 · 自动清理首尾空白字符'}
            </span>
          </div>
        </Panel>

        {/* 右卡：3 张精致横向图标瓦片 */}
        <Panel className="automation-panel redeem-types-panel">
          <div className="redeem-types-eyebrow">
            {isEn ? 'Supported Reward Types' : '支持权益类型'}
          </div>
          <div className="redeem-type-pills">
            <div className="redeem-type-tile redeem-type-tile-balance">
              <span className="redeem-type-icon redeem-type-icon-balance" aria-hidden="true">
                <Wallet size={17} />
              </span>
              <div className="redeem-type-copy">
                <strong>{text.redeem.typeBalance}</strong>
                <span>{text.redeem.typeBalanceDesc}</span>
              </div>
            </div>
            <div className="redeem-type-tile redeem-type-tile-plan">
              <span className="redeem-type-icon redeem-type-icon-plan" aria-hidden="true">
                <Sparkles size={17} />
              </span>
              <div className="redeem-type-copy">
                <strong>{text.redeem.typePlan}</strong>
                <span>{text.redeem.typePlanDesc}</span>
              </div>
            </div>
            <div className="redeem-type-tile redeem-type-tile-addon">
              <span className="redeem-type-icon redeem-type-icon-addon" aria-hidden="true">
                <Gift size={17} />
              </span>
              <div className="redeem-type-copy">
                <strong>{text.redeem.typeAddon}</strong>
                <span>{text.redeem.typeAddonDesc}</span>
              </div>
            </div>
          </div>
        </Panel>
      </div>

      <Panel className="automation-panel redeem-history-panel">
        <div className="redeem-history-header">
          <div className="redeem-history-heading">
            <h2 className="ui-page-header-title">{text.redeem.history}</h2>
            <span className="billing-count-pill">{historyTotal}</span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            leadingIcon={<RefreshCw size={14} className={history.isFetching ? 'animate-spin' : undefined} />}
            onClick={() => void history.refetch()}
            disabled={history.isFetching}
          >
            {text.common.refresh}
          </Button>
        </div>
        <DataTable
          ariaLabel={text.redeem.history}
          density="compact"
          emptyLabel={emptyHistoryNode}
          loading={history.isLoading}
          loadingLabel={text.common.loading}
          error={history.isError}
          errorLabel={history.error instanceof Error ? history.error.message : text.redeem.empty}
          retryLabel={text.common.retry}
          onRetry={() => history.refetch()}
          retryPending={history.isFetching}
          columns={[
            { key: 'prefix', header: text.redeem.colPrefix, minWidth: '12rem' },
            { key: 'type', header: text.redeem.colType, width: '8rem' },
            { key: 'time', header: text.redeem.colTime, align: 'right', width: '9rem' }
          ]}
          rows={(history.data?.items || []).map((row) => ({
            key: row.id,
            cells: [
              <code key="prefix" className="billing-order-code">{row.code_prefix}</code>,
              <span key="type" className={typeBadgeClass(row.code_type)}>{typeLabel(row.code_type)}</span>,
              relativeTime(row.created_at)
            ]
          }))}
        />
        {(history.data?.total_pages || 1) > 1 && (
          <PaginationControls
            page={history.data?.page || page}
            totalPages={history.data?.total_pages || 1}
            totalItems={history.data?.total}
            onPageChange={setPage}
          />
        )}
      </Panel>
    </div>
  );
}
