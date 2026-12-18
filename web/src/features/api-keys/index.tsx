import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Activity, Gauge, KeyRound, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { notifySuccess, runDeleteEffect } from '../../lib/feedback';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { Button } from '../../components/ui';
import { EmptyState } from '../../components/shared';
import { apiKeysQueryKey, deleteApiKeys, useApiKeyMailboxStatsQuery, useApiKeysQuery } from './queries';
import { ApiKeysTable } from './components/ApiKeysTable';
import { CreateApiKeyDialog } from './components/CreateApiKeyDialog';
import { DeleteApiKeysDialog } from './components/DeleteApiKeysDialog';
import type { APIKey, User } from './types';
import { AutomationPurchaseConsent } from '../../pages/mail/PurchaseTerms';
import '../../styles/automation.css';

export function ApiKeysFeature({ user: _user }: { user: User }) {
  const queryClient = useQueryClient();
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<APIKey[]>([]);
  const [dissolveTarget, setDissolveTarget] = useState<HTMLElement | null>(null);
  const [selectedKeyIds, setSelectedKeyIds] = useState<number[]>([]);
  const createTriggerRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const keys = useApiKeysQuery();
  const mailboxStats = useApiKeyMailboxStatsQuery();
  const keyList = useMemo(() => keys.data ?? [], [keys.data]);
  const selectedKeys = keyList.filter((key) => selectedKeyIds.includes(key.id));
  const today = mailboxStats.data?.domain_mailbox_today;
  const limit = mailboxStats.data?.domain_mailbox_daily_limit;
  const remaining = mailboxStats.data?.domain_mailbox_remaining;
  const usageKnown = !mailboxStats.isError && today != null && limit != null && remaining != null;

  const summary = useMemo(() => {
    let enabledCount = 0;
    let todayCalls = 0;
    let totalCalls = 0;
    for (const key of keyList) {
      if (key.enabled) enabledCount += 1;
      todayCalls += key.used_today || 0;
      totalCalls += key.total_used || 0;
    }
    return {
      enabledCount,
      disabledCount: keyList.length - enabledCount,
      todayCalls,
      totalCalls
    };
  }, [keyList]);

  const quotaTone = usageKnown && limit > 0
    ? (remaining === 0 ? 'bad' : remaining <= limit * 0.2 ? 'warn' : undefined)
    : undefined;

  useEffect(() => {
    if (!keys.data) return;
    const existingIds = new Set(keys.data.map((key) => key.id));
    setSelectedKeyIds((current) => current.filter((id) => existingIds.has(id)));
  }, [keys.data]);

  const deleteKeys = useMutation({
    mutationFn: deleteApiKeys,
    onError: (error) => {
      queryClient.invalidateQueries({ queryKey: apiKeysQueryKey });
      toast.error(error.message);
    }
  });

  const animateDeletedKeys = async (targets: APIKey[], targetEl: HTMLElement | null) => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (targets.length === 1 && targetEl?.isConnected) {
      await runDeleteEffect(targetEl);
      return;
    }
    const rows = targets
      .map((key) => document.querySelector(`[data-key-id="${key.id}"]`)?.closest('tr') as HTMLElement | null)
      .filter((row): row is HTMLElement => Boolean(row?.isConnected));
    for (const row of rows) {
      await runDeleteEffect(row, { duration: 300, direction: 'up' });
    }
  };

  const requestDelete = (targets: APIKey[], targetEl: HTMLElement | null) => {
    setDissolveTarget(targetEl);
    setDeleteTargets(targets);
  };

  const cancelDelete = () => {
    setDeleteTargets([]);
    setDissolveTarget(null);
    deleteTriggerRef.current?.focus();
  };

  const confirmDelete = async () => {
    const targets = deleteTargets;
    const targetEl = dissolveTarget;
    setDeleteTargets([]);
    setDissolveTarget(null);
    try {
      const result = await deleteKeys.mutateAsync(targets);
      const deletedIds = new Set(result.deleted.map((key) => key.id));
      setSelectedKeyIds((current) => current.filter((id) => !deletedIds.has(id)));
      await animateDeletedKeys(result.deleted, targetEl);
      queryClient.invalidateQueries({ queryKey: apiKeysQueryKey });
      if (result.failed.length > 0) {
        toast.warning(
          text.apiKeys.deletePartial
            .replace('{deleted}', String(result.deleted.length))
            .replace('{failed}', String(result.failed.length))
            .replace('{total}', String(targets.length))
        );
      } else {
        notifySuccess(text.toast.apiKeyDeleted, { burst: false });
      }
    } catch {
      // Error toast and cache refresh are handled by the mutation.
    }
  };

  return (
    <div className="console-list-page api-keys-list-page">
      <section className="console-list-shell">
        <header className="console-list-head">
          <div className="console-list-title">
            <h1>{text.apiKeys.title}</h1>
          </div>
          <div className="console-list-head-actions">
            <Button
              variant="primary"
              size="sm"
              ref={createTriggerRef}
              data-onboarding-target="create-api-key"
              onClick={() => setCreateOpen(true)}
              leadingIcon={<KeyRound size={15} />}
            >
              {text.apiKeys.createButton}
            </Button>
          </div>
        </header>

        <div className="console-list-body">
          <div className="table-summary-strip" aria-label={isZh ? 'API 密钥指标概览' : 'API keys summary'}>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '密钥总数' : 'Total Keys'}</span>
                <span className="table-summary-icon" data-tone="primary" aria-hidden="true">
                  <KeyRound size={15} />
                </span>
              </div>
              <div className="table-summary-value">{keyList.length}</div>
              <div className="table-summary-meta">
                {isZh ? `已停用 ${summary.disabledCount} 个` : `${summary.disabledCount} disabled`}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '启用中' : 'Enabled'}</span>
                <span className="table-summary-icon" data-tone="good" aria-hidden="true">
                  <ShieldCheck size={15} />
                </span>
              </div>
              <div className="table-summary-value" data-tone={summary.enabledCount > 0 ? 'good' : undefined}>
                {summary.enabledCount}
              </div>
              <div className="table-summary-meta">
                {keyList.length > 0
                  ? `${Math.round((summary.enabledCount / keyList.length) * 100)}%`
                  : (isZh ? '待创建' : 'Ready')}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '今日调用' : 'Calls Today'}</span>
                <span className="table-summary-icon" data-tone="warn" aria-hidden="true">
                  <Activity size={15} />
                </span>
              </div>
              <div className="table-summary-value">{summary.todayCalls}</div>
              <div className="table-summary-meta">
                {isZh ? `累计 ${summary.totalCalls} 次` : `${summary.totalCalls} total`}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '今日新建域名邮箱' : 'Domain mailboxes today'}</span>
                <span className="table-summary-icon" data-tone={quotaTone || 'muted'} aria-hidden="true">
                  <Gauge size={15} />
                </span>
              </div>
              <div className="table-summary-value" data-tone={quotaTone}>
                {usageKnown ? `${today} / ${limit > 0 ? limit : text.apiKeys.unlimitedShort}` : '—'}
              </div>
              <div className="table-summary-meta">
                {isZh ? '公共与私有域名共用' : 'Public and private domains combined'}
                {usageKnown && limit > 0 && (isZh ? ` · 剩余 ${remaining}` : ` · ${remaining} left`)}
              </div>
            </div>
          </div>

          <p className="text-xs leading-5 text-[var(--muted)]">
            {isZh
              ? '每个正常完成或已受理的计次请求扣 1 次，含空查询和批量请求。网页操作和未受理的失败请求不扣次。所有密钥共享账号套餐和次数钱包，删除密钥保留余额。'
              : 'Each completed or accepted metered request costs one call, including empty and batch queries. Web use and rejected requests cost none. All keys share plan quotas and the calls wallet. Deleting a key preserves the balance.'}
          </p>
          <AutomationPurchaseConsent key={_user.id} userId={_user.id} />

          {keys.isError ? (
            <div className="console-list-table-box">
              <EmptyState variant="table" tone="error" label={keys.error.message} />
            </div>
          ) : (
            <ApiKeysTable
              keys={keyList}
              isLoading={keys.isLoading}
              isRefreshing={keys.isFetching || mailboxStats.isFetching}
              onRefresh={() => {
                void keys.refetch();
                void mailboxStats.refetch();
              }}
              selectedKeyIds={selectedKeyIds}
              onSelectedKeyIdsChange={setSelectedKeyIds}
              deletePending={deleteKeys.isPending}
              deletingKeyIds={deleteKeys.isPending ? deleteKeys.variables.map((key) => key.id) : []}
              deleteTriggerRef={deleteTriggerRef}
              onRequestDelete={requestDelete}
              onRequestBulkDelete={() => requestDelete(selectedKeys, null)}
            />
          )}
        </div>
      </section>
      {createOpen && (
        <CreateApiKeyDialog
          open={createOpen}
          mailboxStats={mailboxStats.data}
          onClose={() => {
            setCreateOpen(false);
            createTriggerRef.current?.focus();
          }}
        />
      )}
      <DeleteApiKeysDialog targets={deleteTargets} onCancel={cancelDelete} onConfirm={confirmDelete} />
    </div>
  );
}
