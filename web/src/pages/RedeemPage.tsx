import { useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Gift, Sparkles, Wallet } from 'lucide-react';
import { toast } from 'sonner';
import { DataTable, PaginationControls } from '../components/shared';
import { Button, Input, PageHeader, Panel } from '../components/ui';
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
  const setPageNav = useAppStore((state) => state.setPage);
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

  return (
    <div className="automation-page">
      <div className="redeem-hero-grid">
        <Panel className="automation-panel">
          <PageHeader title={text.page.redeem} description={text.redeem.desc} />
          <form className="grid gap-3" onSubmit={submit}>
            <div className="redeem-form-row">
              <label className="grid gap-1 text-sm">
                <span className="text-xs font-medium text-[var(--muted)]">{text.redeem.code}</span>
                <Input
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
                leadingIcon={<Gift size={15} />}
                loading={redeem.isPending}
                disabled={!code.trim()}
              >
                {text.redeem.submit}
              </Button>
            </div>
            <p className="text-xs text-[var(--muted)]">{text.redeem.pasteHint}</p>
            <p className="text-xs text-[var(--muted)]">{text.redeem.quotaHint}</p>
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
                <code className="text-xs font-medium text-[var(--foreground)]">{recent.code_prefix}</code>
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
        </Panel>

        <Panel className="automation-panel">
          <div className="redeem-type-pills">
            <div className="redeem-type-tile">
              <span className="inline-flex items-center gap-1.5 text-[var(--good)]">
                <Wallet size={14} aria-hidden="true" />
                <strong>{text.redeem.typeBalance}</strong>
              </span>
              <span>{text.redeem.typeBalanceDesc}</span>
            </div>
            <div className="redeem-type-tile">
              <span className="inline-flex items-center gap-1.5 text-[var(--warn)]">
                <Sparkles size={14} aria-hidden="true" />
                <strong>{text.redeem.typePlan}</strong>
              </span>
              <span>{text.redeem.typePlanDesc}</span>
            </div>
            <div className="redeem-type-tile">
              <span className="inline-flex items-center gap-1.5 text-[var(--foreground)]">
                <Gift size={14} aria-hidden="true" />
                <strong>{text.redeem.typeAddon}</strong>
              </span>
              <span>{text.redeem.typeAddonDesc}</span>
            </div>
          </div>
        </Panel>
      </div>

      <Panel className="automation-panel">
        <PageHeader title={text.redeem.history} />
        <DataTable
          ariaLabel={text.redeem.history}
          density="compact"
          emptyLabel={text.redeem.empty}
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
              <code key="prefix">{row.code_prefix}</code>,
              <span key="type" className={typeBadgeClass(row.code_type)}>{typeLabel(row.code_type)}</span>,
              relativeTime(row.created_at)
            ]
          }))}
        />
        <PaginationControls
          page={history.data?.page || page}
          totalPages={history.data?.total_pages || 1}
          onPageChange={setPage}
        />
      </Panel>
    </div>
  );
}
