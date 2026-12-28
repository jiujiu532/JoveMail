import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import * as feedback from '../../lib/feedback';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { Button } from '../../components/ui';
import { EmptyState, InfoTip } from '../../components/shared';
import { apiKeysQueryKey, deleteApiKeys, setApiKeyEnabled, useApiKeyMailboxStatsQuery, useApiKeysQuery } from './queries';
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
  const [animatingDeleteIds, setAnimatingDeleteIds] = useState<number[]>([]);
  const [selectedKeyIds, setSelectedKeyIds] = useState<number[]>([]);
  const createTriggerRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const tableContainerRef = useRef<HTMLDivElement | null>(null);
  const deleteInFlightRef = useRef(false);
  const keys = useApiKeysQuery();
  const mailboxStats = useApiKeyMailboxStatsQuery();
  const keyList = useMemo(() => keys.data ?? [], [keys.data]);
  const selectedKeys = keyList.filter((key) => selectedKeyIds.includes(key.id));
  const today = mailboxStats.data?.domain_mailbox_today;
  const limit = mailboxStats.data?.domain_mailbox_daily_limit;
  const remaining = mailboxStats.data?.domain_mailbox_remaining;
  const usageKnown = !mailboxStats.isError && today != null && limit != null && remaining != null;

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

  const singleDeleteAnimating = animatingDeleteIds.length > 0;
  const deleteBusy = deleteKeys.isPending || singleDeleteAnimating;
  const activeDeletingKeyIds = deleteKeys.isPending
    ? deleteKeys.variables.map((key) => key.id)
    : animatingDeleteIds;

  // 批量启用/停用所选密钥，复用 setApiKeyEnabled 并发提交并汇总成败
  const bulkToggleKeys = useMutation({
    mutationFn: async ({ targets, enabled }: { targets: APIKey[]; enabled: boolean }) => {
      const results = await Promise.allSettled(
        targets.map((key) => setApiKeyEnabled(key, enabled))
      );
      let succeeded = 0;
      let failed = 0;
      let firstError: Error | null = null;
      for (const result of results) {
        if (result.status === 'fulfilled') {
          succeeded += 1;
        } else {
          failed += 1;
          if (!firstError) {
            firstError = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
          }
        }
      }
      if (succeeded === 0 && failed > 0 && firstError) {
        throw firstError;
      }
      return { enabled, succeeded, failed };
    },
    onSuccess: ({ enabled, succeeded, failed }) => {
      queryClient.invalidateQueries({ queryKey: apiKeysQueryKey });
      if (failed > 0) {
        toast.warning(
          isZh
            ? `已${enabled ? '启用' : '停用'} ${succeeded} 个密钥，${failed} 个失败`
            : `${enabled ? 'Enabled' : 'Disabled'} ${succeeded} key(s), ${failed} failed`
        );
      } else if (succeeded > 0) {
        feedback.notifySuccess(
          isZh
            ? `已${enabled ? '启用' : '停用'} ${succeeded} 个密钥`
            : `${enabled ? 'Enabled' : 'Disabled'} ${succeeded} key(s)`
        );
      }
    },
    onError: (error) => {
      queryClient.invalidateQueries({ queryKey: apiKeysQueryKey });
      toast.error(error.message);
    }
  });

  const requestDelete = (targets: APIKey[], targetEl: HTMLElement | null) => {
    if (deleteBusy || deleteInFlightRef.current || targets.length === 0) return;
    setDissolveTarget(targetEl);
    setDeleteTargets(targets);
  };

  const cancelDelete = () => {
    if (deleteBusy || deleteInFlightRef.current) return;
    setDeleteTargets([]);
    setDissolveTarget(null);
    deleteTriggerRef.current?.focus();
  };

  const confirmDelete = async () => {
    if (deleteBusy || deleteInFlightRef.current || deleteTargets.length === 0) return;
    const targets = deleteTargets;
    const targetEl = dissolveTarget;
    deleteInFlightRef.current = true;
    try {
      let result: Awaited<ReturnType<typeof deleteApiKeys>>;
      try {
        result = await deleteKeys.mutateAsync(targets);
      } catch {
        // Error toast and cache refresh are handled by the mutation; keep dialog open for retry or cancel.
        return;
      }
      const deletedIds = result.deleted.map((key) => key.id);
      const deletedIdSet = new Set(deletedIds);
      setSelectedKeyIds((current) => current.filter((id) => !deletedIdSet.has(id)));
      // 删除请求确认成功后再关闭确认弹窗，并改用统一的行级消散动效（同时兼容桌面表格行与移动端卡片）
      setDeleteTargets([]);
      setDissolveTarget(null);
      if (deletedIds.length > 0) {
        setAnimatingDeleteIds(deletedIds);
        try {
          const runDeleteRows = 'runDeleteRowsEffect' in feedback ? feedback.runDeleteRowsEffect : undefined;
          if (typeof runDeleteRows === 'function') {
            await runDeleteRows(deletedIds, {
              singleTarget: deletedIds.length === 1 ? targetEl : null,
              scope: tableContainerRef.current
            });
          }
        } finally {
          setAnimatingDeleteIds([]);
        }
      }
      queryClient.invalidateQueries({ queryKey: apiKeysQueryKey });
      if (result.failed.length > 0) {
        toast.warning(
          text.apiKeys.deletePartial
            .replace('{deleted}', String(result.deleted.length))
            .replace('{failed}', String(result.failed.length))
            .replace('{total}', String(targets.length))
        );
      } else {
        feedback.notifySuccess(text.toast.apiKeyDeleted, { burst: false });
      }
    } finally {
      deleteInFlightRef.current = false;
    }
  };

  return (
    <div className="console-list-page api-keys-list-page">
      <section className="console-list-shell">
        <header className="console-list-head">
          <div className="console-list-title">
            <h1 className="title-with-help">
              <span>{text.apiKeys.title}</span>
              <InfoTip
                wide
                text={isZh
                  ? '每个正常完成或已受理的计次请求扣 1 次，含空查询和批量请求。网页操作和未受理的失败请求不扣次。所有密钥共享账号套餐和次数钱包，删除密钥保留余额。'
                  : 'Each completed or accepted metered request costs one call, including empty and batch queries. Web use and rejected requests cost none. All keys share plan quotas and the calls wallet. Deleting a key preserves the balance.'}
              />
            </h1>
          </div>
        </header>

        <div className="console-list-body" ref={tableContainerRef}>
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
              mailboxUsage={{ known: usageKnown, today, limit, remaining }}
              toolbarExtra={<AutomationPurchaseConsent key={_user.id} userId={_user.id} />}
              primaryAction={(
                <Button
                  variant="primary"
                  size="sm"
                  ref={createTriggerRef}
                  data-onboarding-target="create-api-key"
                  onClick={() => setCreateOpen(true)}
                  leadingIcon={<Plus size={15} />}
                >
                  {text.apiKeys.createButton}
                </Button>
              )}
              selectedKeyIds={selectedKeyIds}
              onSelectedKeyIdsChange={setSelectedKeyIds}
              deletePending={deleteBusy}
              deletingKeyIds={activeDeletingKeyIds}
              deleteTriggerRef={deleteTriggerRef}
              onRequestDelete={requestDelete}
              onRequestBulkDelete={() => requestDelete(selectedKeys, null)}
              bulkTogglePending={bulkToggleKeys.isPending}
              onRequestBulkEnable={(targets) => {
                if (targets.length === 0 || bulkToggleKeys.isPending) return;
                bulkToggleKeys.mutate({ targets, enabled: true });
              }}
              onRequestBulkDisable={(targets) => {
                if (targets.length === 0 || bulkToggleKeys.isPending) return;
                bulkToggleKeys.mutate({ targets, enabled: false });
              }}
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
