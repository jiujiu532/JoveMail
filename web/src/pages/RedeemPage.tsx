import { useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { DataTable, PaginationControls } from '../components/shared';
import { Button, Input, PageHeader, Panel } from '../components/ui';
import { relativeTime } from '../lib/display';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import { listCDKRedemptions, redeemCDK } from '../features/cdk/api';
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
  const queryClient = useQueryClient();
  const [code, setCode] = useState('');
  const [page, setPage] = useState(1);

  const history = useQuery({
    queryKey: queryKeys.cdk.redemptions(page, PAGE_SIZE),
    queryFn: () => listCDKRedemptions(page, PAGE_SIZE)
  });

  const redeem = useMutation({
    mutationFn: () => redeemCDK(code.trim()),
    onSuccess: () => {
      toast.success(text.redeem.success);
      setCode('');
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

  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader title={text.page.redeem} description={text.redeem.desc} />
        <form className="grid gap-3" onSubmit={submit}>
          <label className="grid gap-1 text-sm">
            <span>{text.redeem.code}</span>
            <Input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder={text.redeem.codePlaceholder}
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>
          <Button type="submit" loading={redeem.isPending} disabled={!code.trim()}>
            {text.redeem.submit}
          </Button>
          <p className="text-xs text-[var(--muted)]">{text.redeem.quotaHint}</p>
        </form>
      </Panel>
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
              typeLabel(row.code_type),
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
