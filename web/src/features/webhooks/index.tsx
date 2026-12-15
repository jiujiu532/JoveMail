import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Layers, Plus, Radio, Webhook } from 'lucide-react';
import { toast } from 'sonner';
import type { PaginatedResponse } from '../../api';
import type { WebhookEditorTarget, WebhookEndpointDTO, WebhookPendingAction, WebhookPendingTarget } from './types';
import {
  deleteWebhook,
  useDeleteWebhookMutation,
  useRotateWebhookSecretMutation,
  useTestWebhookMutation,
  useToggleWebhookMutation,
  useWebhooksQuery,
  webhookKeys
} from './queries';
import { WebhooksTable } from './components/WebhooksTable';
import { WebhookEditorDialog } from './components/WebhookEditorDialog';
import { WebhookDeliveriesDialog } from './components/WebhookDeliveriesDialog';
import { WebhookSecretCard } from './components/WebhookSecretCard';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { useTableUrlState } from '../../hooks/useTableUrlState';
import { ConfirmModal, EmptyState, PaginationControls } from '../../components/shared';
import { Button } from '../../components/ui';
import '../../styles/automation.css';

const WEBHOOK_ROWS_PER_PAGE_OPTIONS = [10, 20, 50, 100];

export function WebhooksFeature() {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const {
    page,
    setPage,
    pageSize: rowsPerPage,
    setPageSize: setRowsPerPage
  } = useTableUrlState({
    defaultPageSize: 10,
    pageSizeParam: 'perPage',
    pageSizeOptions: WEBHOOK_ROWS_PER_PAGE_OPTIONS
  });
  const [editorTarget, setEditorTarget] = useState<WebhookEditorTarget>(null);
  const [deliveriesTarget, setDeliveriesTarget] = useState<WebhookEndpointDTO | null>(null);
  const [rotateTarget, setRotateTarget] = useState<WebhookEndpointDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WebhookEndpointDTO | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [oneTimeSecret, setOneTimeSecret] = useState<WebhookEndpointDTO | null>(null);
  const [pendingTargets, setPendingTargets] = useState<WebhookPendingTarget[]>([]);
  const pendingTargetKeys = useRef(new Set<string>());
  const webhooks = useWebhooksQuery(page, rowsPerPage);
  const endpoints = useMemo(() => webhooks.data?.items ?? [], [webhooks.data?.items]);
  const totalCount = webhooks.data?.total ?? endpoints.length;

  useEffect(() => {
    const valid = new Set(endpoints.map((item) => item.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [endpoints]);

  const summary = useMemo(() => {
    let enabledCount = 0;
    let totalFailures = 0;
    let failedEndpoints = 0;
    let scopeAllCount = 0;
    let scopeDomainCount = 0;
    let scopeMailboxCount = 0;
    for (const endpoint of endpoints) {
      if (endpoint.enabled) enabledCount += 1;
      const failures = endpoint.failure_count || 0;
      totalFailures += failures;
      if (failures > 0) failedEndpoints += 1;
      if (endpoint.scope === 'domain') scopeDomainCount += 1;
      else if (endpoint.scope === 'mailbox') scopeMailboxCount += 1;
      else scopeAllCount += 1;
    }
    return {
      enabledCount,
      disabledCount: endpoints.length - enabledCount,
      totalFailures,
      failedEndpoints,
      scopeAllCount,
      scopeDomainCount,
      scopeMailboxCount
    };
  }, [endpoints]);
  const rotateConfirmPending = rotateTarget
    ? pendingTargets.some((target) => target.endpointId === rotateTarget.id && target.action === 'rotateSecret')
    : false;
  const deleteConfirmPending = deleteTarget
    ? pendingTargets.some((target) => target.endpointId === deleteTarget.id && target.action === 'delete')
    : false;

  const toggle = useToggleWebhookMutation({
    onMutate: (endpoint) => {
      const listKey = webhookKeys.list(page, rowsPerPage);
      queryClient.setQueryData<PaginatedResponse<WebhookEndpointDTO>>(listKey, (current) =>
        current
          ? {
              ...current,
              items: current.items.map((item) =>
                item.id === endpoint.id ? { ...item, enabled: !endpoint.enabled } : item
              )
            }
          : current
      );
      void queryClient.cancelQueries({ queryKey: listKey });
    },
    onSuccess: (updated, endpoint) => {
      const listKey = webhookKeys.list(page, rowsPerPage);
      queryClient.setQueryData<PaginatedResponse<WebhookEndpointDTO>>(listKey, (current) =>
        current
          ? {
              ...current,
              items: current.items.map((item) =>
                item.id === endpoint.id ? { ...item, ...(updated || {}) } : item
              )
            }
          : current
      );
      toast.success(text.webhooks.saved);
    },
    onError: (error, endpoint) => {
      const listKey = webhookKeys.list(page, rowsPerPage);
      queryClient.setQueryData<PaginatedResponse<WebhookEndpointDTO>>(listKey, (current) =>
        current
          ? {
              ...current,
              items: current.items.map((item) =>
                item.id === endpoint.id ? { ...item, enabled: endpoint.enabled } : item
              )
            }
          : current
      );
      toast.error(error.message);
    }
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
    onSuccess: (_data, endpoint) => {
      queryClient.invalidateQueries({ queryKey: webhookKeys.deliveriesRoot(endpoint.id) });
      toast.success(text.webhooks.testQueued);
    },
    onError: (error) => toast.error(error.message)
  });
  const remove = useDeleteWebhookMutation({
    onSuccess: () => {
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      toast.success(text.webhooks.deleted);
    },
    onError: (error) => toast.error(error.message)
  });
  const bulkDelete = useMutation({
    mutationFn: async (ids: number[]) => {
      const map = new Map(endpoints.map((item) => [item.id, item]));
      let deleted = 0;
      let failed = 0;
      for (const id of ids) {
        const ep = map.get(id);
        if (!ep) continue;
        try {
          await deleteWebhook(ep);
          deleted += 1;
        } catch {
          failed += 1;
        }
      }
      return { deleted, failed };
    },
    onSuccess: ({ deleted, failed }) => {
      setBulkDeleteOpen(false);
      setSelectedIds([]);
      queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      if (failed === 0 && deleted > 0) {
        toast.success(isZh ? `已删除 ${deleted} 个 Webhook` : `Deleted ${deleted} webhook(s)`);
      } else if (failed > 0 && deleted > 0) {
        toast.warning(isZh ? `已删除 ${deleted} 个，${failed} 个失败` : `Deleted ${deleted}, ${failed} failed`);
      }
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
          <div className="console-list-head-actions">
            <Button variant="primary" size="sm" onClick={() => setEditorTarget('new')} leadingIcon={<Plus size={15} />}>
              {text.webhooks.createButton}
            </Button>
          </div>
        </header>

        <div className="console-list-body">
          {oneTimeSecret && <WebhookSecretCard endpoint={oneTimeSecret} onClose={() => setOneTimeSecret(null)} />}
          <div className="table-summary-strip" aria-label={isZh ? 'Webhooks 指标概览' : 'Webhooks summary'}>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '端点总数' : 'Total Endpoints'}</span>
                <span className="table-summary-icon" data-tone="primary" aria-hidden="true">
                  <Webhook size={15} />
                </span>
              </div>
              <div className="table-summary-value">{totalCount}</div>
              <div className="table-summary-meta">
                {isZh ? `当前页 ${endpoints.length} 个` : `${endpoints.length} on page`}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '启用中' : 'Enabled'}</span>
                <span className="table-summary-icon" data-tone="good" aria-hidden="true">
                  <Radio size={15} />
                </span>
              </div>
              <div className="table-summary-value" data-tone={summary.enabledCount > 0 ? 'good' : undefined}>
                {summary.enabledCount}
              </div>
              <div className="table-summary-meta">
                {isZh ? `已停用 ${summary.disabledCount} 个` : `${summary.disabledCount} disabled`}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '累计失败' : 'Total Failures'}</span>
                <span className="table-summary-icon" data-tone={summary.totalFailures > 0 ? 'bad' : 'good'} aria-hidden="true">
                  <AlertTriangle size={15} />
                </span>
              </div>
              <div className="table-summary-value" data-tone={summary.totalFailures > 0 ? 'bad' : undefined}>
                {summary.totalFailures}
              </div>
              <div className="table-summary-meta">
                {summary.failedEndpoints > 0
                  ? (isZh ? `${summary.failedEndpoints} 个端点异常` : `${summary.failedEndpoints} affected`)
                  : (isZh ? '投递健康' : 'All healthy')}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '覆盖范围' : 'Coverage'}</span>
                <span className="table-summary-icon" data-tone="muted" aria-hidden="true">
                  <Layers size={15} />
                </span>
              </div>
              <div className="table-summary-value">
                {isZh ? `全域 ${summary.scopeAllCount}` : `All ${summary.scopeAllCount}`}
              </div>
              <div className="table-summary-meta">
                {isZh
                  ? `域 ${summary.scopeDomainCount} · 箱 ${summary.scopeMailboxCount}`
                  : `Dom ${summary.scopeDomainCount} · Box ${summary.scopeMailboxCount}`}
              </div>
            </div>
          </div>

          {webhooks.isError ? (
            <div className="console-list-table-box">
              <EmptyState variant="table" tone="error" label={webhooks.error.message} />
            </div>
          ) : (
            <WebhooksTable
              endpoints={endpoints}
              isLoading={webhooks.isLoading}
              isRefreshing={webhooks.isFetching}
              onRefresh={() => void webhooks.refetch()}
              selectedIds={selectedIds}
              onSelectedIdsChange={setSelectedIds}
              bulkDeletePending={bulkDelete.isPending}
              onRequestBulkDelete={() => setBulkDeleteOpen(true)}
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
            onPageChange={setPage}
            rowsPerPage={rowsPerPage}
            rowsPerPageOptions={WEBHOOK_ROWS_PER_PAGE_OPTIONS}
            onRowsPerPageChange={setRowsPerPage}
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
      {deliveriesTarget && <WebhookDeliveriesDialog endpoint={deliveriesTarget} onClose={() => setDeliveriesTarget(null)} />}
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
        confirmLoading={bulkDelete.isPending}
        onConfirm={() => bulkDelete.mutate(selectedIds)}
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
