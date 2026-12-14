import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Activity, Gauge, KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { notifySuccess, runDeleteEffect } from '../../lib/feedback';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { Button, PageHeader, Panel } from '../../components/ui';
import { EmptyState, InfoTip } from '../../components/shared';
import { apiKeysQueryKey, deleteApiKeys, useApiKeyMailboxStatsQuery, useApiKeysQuery } from './queries';
import { buildApiKeyHelperMessages } from './quotaMessages';
import { ApiKeysTable } from './components/ApiKeysTable';
import { CreateApiKeyDialog } from './components/CreateApiKeyDialog';
import { DeleteApiKeysDialog } from './components/DeleteApiKeysDialog';
import type { APIKey, User } from './types';

export function ApiKeysFeature({ user }: { user: User }) {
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
  const selectedCount = selectedKeys.length;
  const helperMessages = buildApiKeyHelperMessages(text, user, mailboxStats.data);
  const publicMailboxToday = mailboxStats.data?.public_mailbox_today ?? 0;
  const publicMailboxDailyLimit =
    mailboxStats.data?.api_key_public_mailbox_daily_limit ??
    mailboxStats.data?.public_mailbox_daily_limit ??
    0;
  const todayPublicQuotaText =
    mailboxStats.data && publicMailboxDailyLimit > 0
      ? text.apiKeys.publicMailboxQuotaUsageShort
          .replace('{today}', String(publicMailboxToday))
          .replace('{limit}', String(publicMailboxDailyLimit))
      : null;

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

  const publicQuotaTone =
    publicMailboxDailyLimit > 0 && publicMailboxToday >= publicMailboxDailyLimit
      ? 'bad'
      : publicMailboxDailyLimit > 0 && publicMailboxToday / publicMailboxDailyLimit >= 0.8
        ? 'warn'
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
    <div className="grid gap-4">
      <Panel className="api-key-panel">
        <PageHeader
          className="api-key-panel-header"
          title={
            <span className="page-title-with-tip">
              <span>{text.apiKeys.title}</span>
              <InfoTip
                wide
                label={text.common.helpFor.replace('{title}', text.apiKeys.title)}
                text={helperMessages.join('\n')}
              />
            </span>
          }
          description={
            <span className="page-header-meta">
              <span>{`${keys.data?.length ?? 0} ${text.apiKeys.count}`}</span>
              {todayPublicQuotaText ? (
                <span className="page-header-quota-pill">{todayPublicQuotaText}</span>
              ) : null}
            </span>
          }
          actions={
            <>
              {selectedCount > 0 && (
                <Button
                  variant="danger"
                  ref={deleteTriggerRef}
                  onClick={() => requestDelete(selectedKeys, null)}
                  disabled={deleteKeys.isPending}
                  leadingIcon={<Trash2 size={16} />}
                >
                  {text.apiKeys.deleteSelected} ({selectedCount})
                </Button>
              )}
              <Button
                variant="primary"
                ref={createTriggerRef}
                data-onboarding-target="create-api-key"
                onClick={() => setCreateOpen(true)}
                leadingIcon={<KeyRound size={16} />}
              >
                {text.apiKeys.createButton}
              </Button>
            </>
          }
        />
        <div className="table-summary-strip" aria-label={isZh ? 'API 密钥指标概览' : 'API keys summary'}>
          <div className="table-summary-card">
            <span className="table-summary-icon" data-tone="primary" aria-hidden="true">
              <KeyRound size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '密钥总数' : 'Total Keys'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value">{keyList.length}</span>
                <span className="table-summary-meta">
                  {isZh ? `已停用 ${summary.disabledCount} 个` : `${summary.disabledCount} disabled`}
                </span>
              </div>
            </div>
          </div>
          <div className="table-summary-card">
            <span className="table-summary-icon" data-tone="good" aria-hidden="true">
              <ShieldCheck size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '启用中' : 'Enabled'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value" data-tone={summary.enabledCount > 0 ? 'good' : undefined}>
                  {summary.enabledCount}
                </span>
                <span className="table-summary-meta">
                  {keyList.length > 0
                    ? `${Math.round((summary.enabledCount / keyList.length) * 100)}%`
                    : (isZh ? '待创建' : 'Ready')}
                </span>
              </div>
            </div>
          </div>
          <div className="table-summary-card">
            <span className="table-summary-icon" data-tone="warn" aria-hidden="true">
              <Activity size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '今日调用' : 'Calls Today'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value">{summary.todayCalls}</span>
                <span className="table-summary-meta">
                  {isZh ? `累计 ${summary.totalCalls} 次` : `${summary.totalCalls} total`}
                </span>
              </div>
            </div>
          </div>
          <div className="table-summary-card" title={todayPublicQuotaText || text.apiKeys.quotaScopeDesc}>
            <span className="table-summary-icon" data-tone={publicQuotaTone || 'muted'} aria-hidden="true">
              <Gauge size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '公开域今日额度' : 'Public Domain Quota'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value" data-tone={publicQuotaTone}>
                  {publicMailboxDailyLimit > 0
                    ? `${publicMailboxToday} / ${publicMailboxDailyLimit}`
                    : `${publicMailboxToday} / ${text.apiKeys.unlimitedShort}`}
                </span>
                <span className="table-summary-meta">
                  {isZh ? '私有域不限' : 'Private unlimited'}
                </span>
              </div>
            </div>
          </div>
        </div>
        {keys.isError ? (
          <EmptyState label={keys.error.message} />
        ) : (
          <ApiKeysTable
            keys={keyList}
            isLoading={keys.isLoading}
            isRefreshing={keys.isFetching || mailboxStats.isFetching}
            onRefresh={() => {
              void keys.refetch();
              void mailboxStats.refetch();
            }}
            onCreateClick={() => setCreateOpen(true)}
            selectedKeyIds={selectedKeyIds}
            onSelectedKeyIdsChange={setSelectedKeyIds}
            deletePending={deleteKeys.isPending}
            deletingKeyIds={(deleteKeys.variables || []).map((key) => key.id)}
            onRequestDelete={requestDelete}
          />
        )}
      </Panel>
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
