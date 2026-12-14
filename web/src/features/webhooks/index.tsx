import { useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Layers, Plus, Radio, Webhook } from 'lucide-react';
import { toast } from 'sonner';
import type { WebhookEditorTarget, WebhookEndpointDTO, WebhookPendingAction, WebhookPendingTarget } from './types';
import {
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
import { ConfirmModal, EmptyState, InfoTip, PaginationControls } from '../../components/shared';
import { Button, PageHeader, Panel } from '../../components/ui';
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
  const [oneTimeSecret, setOneTimeSecret] = useState<WebhookEndpointDTO | null>(null);
  const [pendingTargets, setPendingTargets] = useState<WebhookPendingTarget[]>([]);
  const pendingTargetKeys = useRef(new Set<string>());
  const webhooks = useWebhooksQuery(page, rowsPerPage);
  const endpoints = useMemo(() => webhooks.data?.items ?? [], [webhooks.data?.items]);
  const totalCount = webhooks.data?.total ?? endpoints.length;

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
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: webhookKeys.all });
      toast.success(text.webhooks.saved);
    },
    onError: (error) => toast.error(error.message)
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
    <div className="grid gap-4">
      <Panel className="webhooks-panel">
        <PageHeader
          className="api-key-panel-header"
          title={
            <span className="page-title-with-tip">
              <span>{text.webhooks.title}</span>
              <InfoTip
                wide
                label={text.common.helpFor.replace('{title}', text.webhooks.title)}
                text={text.webhooks.desc}
              />
            </span>
          }
          description={`${webhooks.data?.total ?? 0} ${text.webhooks.count}`}
          actions={
            <Button variant="primary" onClick={() => setEditorTarget('new')} leadingIcon={<Plus size={16} />}>
              {text.webhooks.createButton}
            </Button>
          }
        />
        {oneTimeSecret && <WebhookSecretCard endpoint={oneTimeSecret} onClose={() => setOneTimeSecret(null)} />}
        <div className="table-summary-strip" aria-label={isZh ? 'Webhooks 指标概览' : 'Webhooks summary'}>
          <div className="table-summary-card">
            <span className="table-summary-icon" data-tone="primary" aria-hidden="true">
              <Webhook size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '端点总数' : 'Total Endpoints'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value">{totalCount}</span>
                <span className="table-summary-meta">
                  {isZh ? `当前页 ${endpoints.length} 个` : `${endpoints.length} on page`}
                </span>
              </div>
            </div>
          </div>
          <div className="table-summary-card">
            <span className="table-summary-icon" data-tone="good" aria-hidden="true">
              <Radio size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '启用中' : 'Enabled'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value" data-tone={summary.enabledCount > 0 ? 'good' : undefined}>
                  {summary.enabledCount}
                </span>
                <span className="table-summary-meta">
                  {isZh ? `已停用 ${summary.disabledCount} 个` : `${summary.disabledCount} disabled`}
                </span>
              </div>
            </div>
          </div>
          <div className="table-summary-card">
            <span className="table-summary-icon" data-tone={summary.totalFailures > 0 ? 'bad' : 'good'} aria-hidden="true">
              <AlertTriangle size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '累计失败' : 'Total Failures'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value" data-tone={summary.totalFailures > 0 ? 'bad' : undefined}>
                  {summary.totalFailures}
                </span>
                <span className="table-summary-meta">
                  {summary.failedEndpoints > 0
                    ? (isZh ? `${summary.failedEndpoints} 个端点异常` : `${summary.failedEndpoints} affected`)
                    : (isZh ? '投递健康' : 'All healthy')}
                </span>
              </div>
            </div>
          </div>
          <div className="table-summary-card">
            <span className="table-summary-icon" data-tone="muted" aria-hidden="true">
              <Layers size={16} />
            </span>
            <div className="table-summary-body">
              <span className="table-summary-label">{isZh ? '覆盖范围' : 'Coverage'}</span>
              <div className="table-summary-value-row">
                <span className="table-summary-value">
                  {isZh ? `全域 ${summary.scopeAllCount}` : `All ${summary.scopeAllCount}`}
                </span>
                <span className="table-summary-meta">
                  {isZh
                    ? `域 ${summary.scopeDomainCount} · 箱 ${summary.scopeMailboxCount}`
                    : `Dom ${summary.scopeDomainCount} · Box ${summary.scopeMailboxCount}`}
                </span>
              </div>
            </div>
          </div>
        </div>
        {webhooks.isError ? (
          <EmptyState label={webhooks.error.message} />
        ) : (
          <WebhooksTable
            endpoints={endpoints}
            isLoading={webhooks.isLoading}
            isRefreshing={webhooks.isFetching}
            onRefresh={() => void webhooks.refetch()}
            onCreateClick={() => setEditorTarget('new')}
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
        <PaginationControls
          page={webhooks.data?.page || page}
          totalPages={webhooks.data?.total_pages || 1}
          onPageChange={setPage}
          rowsPerPage={rowsPerPage}
          rowsPerPageOptions={WEBHOOK_ROWS_PER_PAGE_OPTIONS}
          onRowsPerPageChange={setRowsPerPage}
          rowsPerPageLabel={text.common.rowsPerPage}
        />
      </Panel>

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
