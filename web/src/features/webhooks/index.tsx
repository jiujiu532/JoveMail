import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import { patchJSON } from '../../api';
import type {
  WebhookEditorTarget,
  WebhookEndpointDTO,
  WebhookPendingAction,
  WebhookPendingTarget,
  WebhookStatusFilter,
  WebhooksListResponse
} from './types';
import {
  deleteWebhook,
  isWebhookEnabled,
  testWebhook,
  useDeleteWebhookMutation,
  useRotateWebhookSecretMutation,
  useTestWebhookMutation,
  useToggleWebhookMutation,
  useWebhooksQuery,
  webhookKeys
} from './queries';
import { WebhooksTable, type WebhooksSummary } from './components/WebhooksTable';
import { WebhookEditorDialog } from './components/WebhookEditorDialog';
import { WebhookDeliveriesDialog } from './components/WebhookDeliveriesDialog';
import { WebhookSecretCard } from './components/WebhookSecretCard';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { useTableSelection } from '../../hooks/useTableSelection';
import { useTableUrlState } from '../../hooks/useTableUrlState';
import {
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  EmptyState,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SearchScopeNotice
} from '../../components/shared';
import { Button } from '../../components/ui';
import { runDeleteRowsEffect } from '../../lib/feedback';
import '../../styles/automation.css';

const WEBHOOK_STATUS_OPTIONS: readonly WebhookStatusFilter[] = ['all', 'enabled', 'disabled', 'failing'];
const DEFAULT_WEBHOOK_FILTERS: { status: WebhookStatusFilter } = { status: 'all' };

export function WebhooksFeature() {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const {
    page,
    setPage,
    pageSize: rowsPerPage,
    setPageSize: setRowsPerPage,
    search,
    setSearch,
    filters,
    setFilter,
    createdFrom,
    createdBefore,
    timeRange,
    setTimeRange,
    resetAll,
    clampPage,
    missingSearchKeyword,
    queryScopeDegraded,
    scopeActionsPaused,
    confirmBroadenedScope
  } = useTableUrlState<{ status: WebhookStatusFilter }>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_WEBHOOK_FILTERS,
    filterOptions: { status: WEBHOOK_STATUS_OPTIONS },
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before'
  });
  const statusFilter = filters.status;
  const [editorTarget, setEditorTarget] = useState<WebhookEditorTarget>(null);
  const [deliveriesTarget, setDeliveriesTarget] = useState<WebhookEndpointDTO | null>(null);
  const [rotateTarget, setRotateTarget] = useState<WebhookEndpointDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WebhookEndpointDTO | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [oneTimeSecret, setOneTimeSecret] = useState<WebhookEndpointDTO | null>(null);
  const [pendingTargets, setPendingTargets] = useState<WebhookPendingTarget[]>([]);
  const pendingTargetKeys = useRef(new Set<string>());
  const tableBoxRef = useRef<HTMLDivElement | null>(null);
  const webhooks = useWebhooksQuery({
    page,
    perPage: rowsPerPage,
    q: search,
    status: statusFilter,
    createdFrom,
    createdBefore
  });
  const endpoints = useMemo(() => webhooks.data?.items ?? [], [webhooks.data?.items]);
  const totalCount = webhooks.data?.total ?? endpoints.length;

  useEffect(() => {
    if (webhooks.isSuccess && webhooks.data) {
      clampPage(webhooks.data.total_pages || 1);
    }
  }, [clampPage, webhooks.data, webhooks.isSuccess]);

  const pageItemIds = useMemo(() => endpoints.map((item) => item.id), [endpoints]);
  const selectionScopeKey = `${page}|${rowsPerPage}|${search}|${statusFilter}|${createdFrom}|${createdBefore}`;
  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: webhooks.isSuccess ? totalCount : null,
    scopeKey: selectionScopeKey,
    loading: webhooks.isLoading,
    error: webhooks.isError,
    scopeActionsPaused,
    onMembersInvalidated: () => {
      toast.info(
        isZh
          ? '当前页 Webhook 列表已变更，已清空原勾选，请重新确认。'
          : 'Current page webhooks changed; selection was cleared.'
      );
    }
  });
  const selectedIds = selection.selectedIds;

  const handlePageChange = useCallback((nextPage: number) => {
    selection.clearSelection();
    setPage(nextPage);
  }, [selection, setPage]);

  const handleRowsPerPageChange = useCallback((nextSize: number) => {
    selection.clearSelection();
    setRowsPerPage(nextSize);
  }, [selection, setRowsPerPage]);

  const handleSearchSubmit = useCallback((nextKeyword: string) => {
    selection.clearSelection();
    setSearch(nextKeyword.trim());
  }, [selection, setSearch]);

  const handleStatusChange = useCallback((nextStatus: WebhookStatusFilter) => {
    selection.clearSelection();
    setFilter('status', nextStatus);
  }, [selection, setFilter]);

  const handleResetFilters = useCallback(() => {
    selection.clearSelection();
    resetAll({ keepPageSize: true });
  }, [resetAll, selection]);

  // 优先采用后端全量过滤统计（summary），旧响应缺失 summary 时安全回退
  const summary = useMemo<WebhooksSummary>(() => {
    const serverSummary = webhooks.data?.summary;
    if (serverSummary) {
      return {
        totalCount: serverSummary.total,
        enabledCount: serverSummary.enabled_count,
        disabledCount: serverSummary.disabled_count,
        failingCount: serverSummary.failing_count
      };
    }
    let enabledCount = 0;
    let failingCount = 0;
    for (const endpoint of endpoints) {
      if (isWebhookEnabled(endpoint)) enabledCount += 1;
      if ((endpoint.failure_count || 0) > 0) failingCount += 1;
    }
    return {
      totalCount,
      enabledCount,
      disabledCount: Math.max(0, totalCount - enabledCount),
      failingCount
    };
  }, [endpoints, totalCount, webhooks.data?.summary]);
  const rotateConfirmPending = rotateTarget
    ? pendingTargets.some((target) => target.endpointId === rotateTarget.id && target.action === 'rotateSecret')
    : false;
  const deleteConfirmPending = deleteTarget
    ? pendingTargets.some((target) => target.endpointId === deleteTarget.id && target.action === 'delete')
    : false;

  const toggle = useToggleWebhookMutation({
    onSuccess: async (updated) => {
      await queryClient.cancelQueries({ queryKey: webhookKeys.all });
      // 服务端启用时会省略 disabled_at，整行替换才能去掉旧值。
      queryClient.setQueriesData<WebhooksListResponse>({ queryKey: webhookKeys.all }, (current) =>
        current && { ...current, items: current.items.map((item) => item.id === updated.id ? updated : item) }
      );
      toast.success(text.webhooks.saved);
    },
    onError: () => toast.error(isZh ? '启停结果未确认，请刷新核对。' : 'State change not confirmed. Refresh to check.'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: webhookKeys.all })
  });
  const rotate = useRotateWebhookSecretMutation({
    onSuccess: (data) => {
      setRotateTarget(null);
      setOneTimeSecret(data);
      queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      toast.success(text.webhooks.secretRotated);
    },
    onError: (error) => toast.error(error.message)
  });
  const test = useTestWebhookMutation({
    onSuccess: async (delivery, endpoint) => {
      const queryKey = webhookKeys.deliveriesRoot(endpoint.id);
      await queryClient.cancelQueries({ queryKey });
      void queryClient.invalidateQueries({ queryKey });
      toast.message(text.webhooks.testQueued, {
        description: `${endpoint.name} · ${delivery.id}`,
        action: { label: text.webhooks.deliveries, onClick: () => setDeliveriesTarget(endpoint) }
      });
    },
    onError: (error) => {
      void queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      if (error.message === 'webhooks disabled') {
        toast.error(isZh ? '站点已停用 Webhook，测试未入队。' : 'Webhooks are disabled for this site. No test was queued.');
      } else if (error.message === 'endpoint disabled') {
        toast.error(isZh ? '请先启用此端点再测试' : 'Enable this endpoint before testing');
      } else if ('httpStatus' in error && error.httpStatus === 429) {
        toast.error(isZh ? '达到请求或投递上限，请稍后再试。' : 'Request or delivery limit reached. Try again later.');
      } else {
        toast.error(isZh ? '未确认测试是否入队，请先核对投递记录。' : 'Queue status unknown. Check deliveries before trying again.');
      }
    }
  });
  const remove = useDeleteWebhookMutation({
    onSuccess: async (_data, endpoint) => {
      setDeleteTarget(null);
      selection.clearSelection();
      await runDeleteRowsEffect([endpoint.id], { scope: tableBoxRef.current });
      queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      toast.success(text.webhooks.deleted);
    },
    onError: (error) => toast.error(error.message)
  });
  const bulkDelete = useMutation({
    mutationFn: async (ids: number[]) => {
      const map = new Map(endpoints.map((item) => [item.id, item]));
      const deletedIds: number[] = [];
      let failed = 0;
      for (const id of ids) {
        const ep = map.get(id);
        if (!ep) continue;
        try {
          await deleteWebhook(ep);
          deletedIds.push(ep.id);
        } catch {
          failed += 1;
        }
      }
      return { deletedIds, failed };
    },
    onSuccess: async ({ deletedIds, failed }) => {
      const deleted = deletedIds.length;
      setBulkDeleteOpen(false);
      if (deleted > 0) {
        selection.clearSelection();
        await runDeleteRowsEffect(deletedIds, { scope: tableBoxRef.current });
      }
      queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      if (failed === 0 && deleted > 0) {
        toast.success(isZh ? `已删除 ${deleted} 个 Webhook` : `Deleted ${deleted} webhook(s)`);
      } else if (failed > 0 && deleted > 0) {
        toast.warning(isZh ? `已删除 ${deleted} 个，${failed} 个失败` : `Deleted ${deleted}, ${failed} failed`);
      } else if (failed > 0) {
        toast.error(isZh ? '批量删除未确认，请刷新核对。' : 'Bulk deletion not confirmed. Refresh to check.');
      }
    }
  });
  // 批量启用/停用所选 Webhook 端点
  const bulkToggle = useMutation({
    mutationFn: async ({ targets, enabled }: { targets: WebhookEndpointDTO[]; enabled: boolean }) => {
      const results = await Promise.allSettled(
        targets.map(async (ep) => {
          const updated = await patchJSON<WebhookEndpointDTO>(`/api/webhooks/${ep.id}`, { enabled });
          if (updated?.id !== ep.id || updated.enabled !== enabled || isWebhookEnabled(updated) !== enabled) {
            throw new Error('unconfirmed webhook state');
          }
          return updated;
        })
      );
      let succeeded = 0;
      let failed = 0;
      for (const result of results) {
        if (result.status === 'fulfilled') succeeded += 1;
        else failed += 1;
      }
      return { enabled, succeeded, failed };
    },
    onSuccess: ({ enabled, succeeded, failed }) => {
      void queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      if (failed === 0 && succeeded > 0) {
        toast.success(
          isZh
            ? `已${enabled ? '启用' : '停用'} ${succeeded} 个端点`
            : `${enabled ? 'Enabled' : 'Disabled'} ${succeeded} endpoint(s)`
        );
      } else if (failed > 0 && succeeded > 0) {
        toast.warning(
          isZh
            ? `已${enabled ? '启用' : '停用'} ${succeeded} 个，${failed} 个失败`
            : `${enabled ? 'Enabled' : 'Disabled'} ${succeeded}, ${failed} failed`
        );
      } else if (failed > 0) {
        toast.error(isZh ? '启停结果未确认，请刷新核对。' : 'State change not confirmed. Refresh to check.');
      }
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      toast.error(isZh ? '启停结果未确认，请刷新核对。' : 'State change not confirmed. Refresh to check.');
    }
  });
  // 批量向所选已启用端点入队测试事件
  const bulkTest = useMutation({
    mutationFn: async (targets: WebhookEndpointDTO[]) => {
      const results = await Promise.allSettled(targets.map((ep) => testWebhook(ep)));
      const succeededEndpoints: WebhookEndpointDTO[] = [];
      let failed = 0;
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          succeededEndpoints.push(targets[index]);
        } else {
          failed += 1;
        }
      });
      return { succeededEndpoints, failed };
    },
    onSuccess: ({ succeededEndpoints, failed }) => {
      const succeeded = succeededEndpoints.length;
      void queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      for (const ep of succeededEndpoints) {
        void queryClient.invalidateQueries({ queryKey: webhookKeys.deliveriesRoot(ep.id) });
      }
      if (failed === 0 && succeeded > 0) {
        toast.success(isZh ? `已为 ${succeeded} 个端点入队测试` : `Queued test for ${succeeded} endpoint(s)`);
      } else if (failed > 0 && succeeded > 0) {
        toast.warning(
          isZh
            ? `已为 ${succeeded} 个端点入队测试，${failed} 个失败`
            : `Queued test for ${succeeded} endpoint(s), ${failed} failed`
        );
      } else if (failed > 0) {
        toast.error(isZh ? '批量测试未能入队，请检查端点状态或稍后再试。' : 'Could not queue bulk tests. Check endpoint status and retry.');
      }
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      toast.error(isZh ? '批量测试未能入队，请检查端点状态或稍后再试。' : 'Could not queue bulk tests. Check endpoint status and retry.');
    }
  });
  const runWithEndpointPending = async (
    endpoint: WebhookEndpointDTO,
    action: WebhookPendingAction,
    mutation: () => Promise<unknown>
  ) => {
    const key = webhookPendingKey(endpoint.id, action);
    if (pendingTargetKeys.current.has(key)) return;

    pendingTargetKeys.current.add(key);
    setPendingTargets((current) => (
      current.some((target) => target.endpointId === endpoint.id && target.action === action)
        ? current
        : [...current, { endpointId: endpoint.id, action }]
    ));

    try {
      await mutation();
    } catch {
      // Mutation onError handlers own user feedback; keep this wrapper focused on pending state.
    } finally {
      pendingTargetKeys.current.delete(key);
      setPendingTargets((current) => (
        current.filter((target) => target.endpointId !== endpoint.id || target.action !== action)
      ));
    }
  };

  return (
    <div className="console-list-page webhooks-list-page">
      <section className="console-list-shell">
        <header className="console-list-head">
          <div className="console-list-title">
            <h1>{text.webhooks.title}</h1>
          </div>
        </header>

        <div className="console-list-body">
          {oneTimeSecret && <WebhookSecretCard endpoint={oneTimeSecret} onClose={() => setOneTimeSecret(null)} />}
          <SearchScopeNotice
            missingSearchKeyword={missingSearchKeyword}
            queryScopeDegraded={queryScopeDegraded}
            onConfirmBroadenedScope={confirmBroadenedScope}
          />

          {webhooks.isError ? (
            <div className="console-list-table-box">
              <EmptyState
                variant="table"
                tone="error"
                label={isZh ? '无法读取端点状态，请重试。' : 'Could not load endpoint status. Try again.'}
                action={
                  <Button size="sm" variant="secondary" onClick={() => void webhooks.refetch()} loading={webhooks.isFetching}>
                    {text.common.retry}
                  </Button>
                }
              />
            </div>
          ) : (
            <WebhooksTable
              endpoints={endpoints}
              summary={webhooks.isSuccess ? summary : null}
              search={search}
              statusFilter={statusFilter}
              timeRange={timeRange}
              hasActiveFilter={
                Boolean(search.trim()) ||
                statusFilter !== 'all' ||
                Boolean(timeRange) ||
                missingSearchKeyword ||
                queryScopeDegraded
              }
              onSearchSubmit={handleSearchSubmit}
              onStatusChange={handleStatusChange}
              onTimeRangeChange={(next) => {
                selection.clearSelection();
                setTimeRange(next);
              }}
              onResetFilters={handleResetFilters}
              tableBoxRef={tableBoxRef}
              isLoading={webhooks.isLoading}
              isRefreshing={webhooks.isFetching}
              onRefresh={() => void webhooks.refetch()}
              primaryAction={(
                <Button variant="primary" size="sm" onClick={() => setEditorTarget('new')} leadingIcon={<Plus size={15} />}>
                  {text.webhooks.createButton}
                </Button>
              )}
              selectedIds={selectedIds}
              allPageSelected={selection.allPageSelected}
              somePageSelected={selection.somePageSelected}
              onToggleRow={(id) => {
                if (!scopeActionsPaused) selection.toggleRow(id);
              }}
              onToggleAll={() => {
                if (!scopeActionsPaused) selection.toggleAllOnPage();
              }}
              onClearSelection={selection.clearSelection}
              scopeActionsPaused={scopeActionsPaused}
              bulkDeletePending={bulkDelete.isPending}
              bulkActionPending={bulkToggle.isPending || bulkTest.isPending}
              onRequestBulkEnable={(targets) => {
                if (scopeActionsPaused || targets.length === 0 || bulkToggle.isPending || bulkTest.isPending) return;
                bulkToggle.mutate({ targets, enabled: true });
              }}
              onRequestBulkDisable={(targets) => {
                if (scopeActionsPaused || targets.length === 0 || bulkToggle.isPending || bulkTest.isPending) return;
                bulkToggle.mutate({ targets, enabled: false });
              }}
              onRequestBulkTest={(targets) => {
                if (scopeActionsPaused || targets.length === 0 || bulkToggle.isPending || bulkTest.isPending) return;
                bulkTest.mutate(targets);
              }}
              onRequestBulkDelete={() => {
                if (scopeActionsPaused) return;
                setBulkDeleteOpen(true);
              }}
              onToggleEnabled={(endpoint) => {
                void runWithEndpointPending(endpoint, 'toggle', () => toggle.mutateAsync(endpoint));
              }}
              onEdit={setEditorTarget}
              onTest={(endpoint) => {
                void runWithEndpointPending(endpoint, 'test', () => test.mutateAsync(endpoint));
              }}
              onShowDeliveries={setDeliveriesTarget}
              onRotateSecret={setRotateTarget}
              onDelete={setDeleteTarget}
              pendingTargets={pendingTargets}
            />
          )}
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={webhooks.data?.page || page}
            totalPages={webhooks.data?.total_pages || 1}
            totalItems={webhooks.data?.total ?? totalCount}
            disabled={webhooks.isError}
            onPageChange={handlePageChange}
            rowsPerPage={rowsPerPage}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={handleRowsPerPageChange}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </section>

      {editorTarget && (
        <WebhookEditorDialog
          endpoint={editorTarget === 'new' ? undefined : editorTarget}
          onClose={() => setEditorTarget(null)}
          onSaved={(endpoint) => {
            setEditorTarget(null);
            if (endpoint.secret) setOneTimeSecret(endpoint);
            queryClient.invalidateQueries({ queryKey: webhookKeys.all });
          }}
        />
      )}
      {deliveriesTarget && (
        <WebhookDeliveriesDialog
          key={deliveriesTarget.id}
          endpoint={deliveriesTarget}
          onClose={() => {
            setDeliveriesTarget(null);
            void queryClient.invalidateQueries({ queryKey: webhookKeys.all });
          }}
        />
      )}
      <ConfirmModal
        open={Boolean(rotateTarget)}
        title={text.webhooks.rotateSecret}
        description={text.webhooks.rotateSecretConfirm}
        confirmText={text.webhooks.rotateSecret}
        cancelText={text.common.cancel}
        confirmLoading={rotateConfirmPending}
        onConfirm={() => {
          if (rotateTarget) {
            return runWithEndpointPending(rotateTarget, 'rotateSecret', () => rotate.mutateAsync(rotateTarget));
          }
          return undefined;
        }}
        onCancel={() => setRotateTarget(null)}
      />
      <ConfirmModal
        open={bulkDeleteOpen}
        title={isZh ? `删除 ${selectedIds.length} 个 Webhook` : `Delete ${selectedIds.length} webhook(s)`}
        description={text.webhooks.deleteConfirm}
        danger
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        confirmDisabled={selectedIds.length === 0 || scopeActionsPaused}
        confirmLoading={bulkDelete.isPending}
        onConfirm={() => {
          if (scopeActionsPaused || selectedIds.length === 0) return;
          bulkDelete.mutate(selectedIds);
        }}
        onCancel={() => setBulkDeleteOpen(false)}
      />
      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={text.webhooks.delete}
        description={text.webhooks.deleteConfirm}
        danger
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        confirmLoading={deleteConfirmPending}
        onConfirm={() => {
          if (deleteTarget) {
            return runWithEndpointPending(deleteTarget, 'delete', () => remove.mutateAsync(deleteTarget));
          }
          return undefined;
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}

function webhookPendingKey(endpointId: number, action: WebhookPendingAction) {
  return `${endpointId}:${action}`;
}
