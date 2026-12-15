import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ListChecks, Loader2, RefreshCw, Search, SearchX, Send, ShieldOff, Trash2, Webhook, X } from 'lucide-react';
import { toast } from 'sonner';
import type { AdminWebhookEndpointDTO, WebhookDeliveryDTO } from '../../../api';
import {
  useAdminWebhookDeliveriesQuery,
  useAdminWebhooksQuery,
  useDeleteAdminWebhookMutation,
  useDisableAdminWebhookMutation
} from '../../webhooks/queries';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { ConfirmModal, DataTable, DataTableViewOptions, DialogShell, IconButton, InfoTip, PaginationControls, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn } from '../../../components/shared';
import { Badge } from '../../../components/ui';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';

const ADMIN_WEBHOOK_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const ADMIN_WEBHOOK_STATUS_OPTIONS = ['all', 'enabled', 'disabled'] as const;
const ADMIN_WEBHOOK_SCOPE_OPTIONS = ['any', 'all', 'domain', 'mailbox'] as const;

type AdminWebhookFilters = {
  status: (typeof ADMIN_WEBHOOK_STATUS_OPTIONS)[number];
  scope: (typeof ADMIN_WEBHOOK_SCOPE_OPTIONS)[number];
};

const DEFAULT_ADMIN_WEBHOOK_FILTERS: AdminWebhookFilters = {
  status: 'all',
  scope: 'any'
};

export function AdminWebhooksPage() {
  const text = useText();
  return (
    <AdminPageFrame title={text.page['admin-webhooks']}>
      <AdminWebhooksPanel />
    </AdminPageFrame>
  );
}

export function AdminWebhooksPanel() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [deliveriesTarget, setDeliveriesTarget] = useState<AdminWebhookEndpointDTO | null>(null);
  const [disableTarget, setDisableTarget] = useState<AdminWebhookEndpointDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminWebhookEndpointDTO | null>(null);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const webhookUrlState = useTableUrlState<AdminWebhookFilters>({
    defaultPageSize: 10,
    defaultSearch: '',
    defaultFilters: DEFAULT_ADMIN_WEBHOOK_FILTERS,
    pageParam: 'webhookPage',
    pageSizeParam: 'webhookPageSize',
    searchParam: 'webhookSearch',
    filterParams: { status: 'webhookStatus', scope: 'webhookScope' },
    filterOptions: { status: ADMIN_WEBHOOK_STATUS_OPTIONS, scope: ADMIN_WEBHOOK_SCOPE_OPTIONS },
    pageSizeOptions: ADMIN_WEBHOOK_PAGE_SIZE_OPTIONS
  });
  const { page, pageSize, search, filters, setSearch: setWebhookSearch, setFilters: setWebhookFilters } = webhookUrlState;
  const hasActiveWebhookFilters =
    filters.status !== DEFAULT_ADMIN_WEBHOOK_FILTERS.status ||
    filters.scope !== DEFAULT_ADMIN_WEBHOOK_FILTERS.scope;
  const hasActiveWebhookQuery = Boolean(search.trim()) || hasActiveWebhookFilters;
  const [pendingFilterReset, setPendingFilterReset] = useState(false);

  // useTableUrlState 的 setSearch / setFilters 各自基于当前渲染闭包写回全量状态，双条件同时清空需分步提交
  useEffect(() => {
    if (!pendingFilterReset) return;
    setPendingFilterReset(false);
    setWebhookFilters(DEFAULT_ADMIN_WEBHOOK_FILTERS, 'replace');
  }, [pendingFilterReset, setWebhookFilters]);

  const resetWebhookQuery = () => {
    const hasSearch = Boolean(search.trim());
    if (hasSearch && hasActiveWebhookFilters) {
      setWebhookSearch('', 'replace');
      setPendingFilterReset(true);
    } else if (hasSearch) {
      setWebhookSearch('', 'replace');
    } else if (hasActiveWebhookFilters) {
      setWebhookFilters(DEFAULT_ADMIN_WEBHOOK_FILTERS, 'replace');
    }
  };
  const query = buildAdminWebhooksQuery(search, filters, page, pageSize);
  const webhooks = useAdminWebhooksQuery(query);
  const list = webhooks.data?.items || [];
  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'name', header: text.webhooks.name, minWidth: '8.5rem', hideable: false, mobileTitle: true },
    { key: 'owner', header: text.admin.webhooks.colOwner, minWidth: '9rem', mobileSubtitle: true },
    { key: 'url', header: text.webhooks.url, minWidth: '11rem', hideable: true },
    { key: 'scope', header: text.webhooks.scope, align: 'center', width: '7.5rem', mobileBadge: true },
    { key: 'status', header: text.webhooks.status, align: 'center', width: '5.2rem', mobileBadge: true },
    { key: 'failures', header: text.webhooks.failures, align: 'right', width: '4.5rem', mobilePriority: 1 },
    { key: 'last-success', header: text.webhooks.lastSuccess, width: '6rem', mobilePriority: 2 },
    { key: 'last-failure', header: text.webhooks.lastFailure, width: '6rem', mobilePriority: 3 },
    { key: 'created', header: text.common.createdAt, width: '6rem', mobilePriority: 4 },
    { key: 'actions', role: 'actions', header: text.webhooks.actions, align: 'right', width: '7.2rem', hideable: false }
  ], [text]);

  const disable = useDisableAdminWebhookMutation({
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.webhooksRoot });
      setDisableTarget(null);
      toast.success(text.admin.webhooks.disabledToast);
    },
    onError: (error) => {
      toast.error(error.message);
    }
  });
  const deleteWebhook = useDeleteAdminWebhookMutation({
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.webhooksRoot });
      setDeleteTarget(null);
      toast.success(text.admin.webhooks.deletedToast);
    },
    onError: (error) => {
      toast.error(error.message);
    }
  });

  const resultCount = text.admin.webhooks.resultCount
    .replace('{shown}', String(list.length))
    .replace('{total}', String(webhooks.data?.total ?? 0));
  const disablingWebhookId = disable.isPending ? disable.variables?.id : null;
  const deletingWebhookId = deleteWebhook.isPending ? deleteWebhook.variables?.id : null;

  return (
    <>
      <div className="admin-ledger-stack" id="admin-webhooks">
        <div className="console-list-toolbar" role="toolbar" aria-label={text.admin.webhooks.title}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <label className="table-toolbar-search console-list-toolbar-search" aria-label={text.admin.webhooks.search}>
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={search}
                  onChange={(event) => webhookUrlState.setSearch(event.target.value, 'replace')}
                  placeholder={text.admin.webhooks.searchPlaceholder}
                />
                {search ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => webhookUrlState.setSearch('', 'replace')}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <div className="admin-domain-health-filters">
                <SelectDropdown
                  size="sm"
                  value={filters.status}
                  ariaLabel={text.admin.webhooks.filterStatus}
                  onChange={(value) => webhookUrlState.setFilter('status', value as AdminWebhookFilters['status'])}
                  options={[
                    { value: 'all', label: text.admin.webhooks.filterStatusAll },
                    { value: 'enabled', label: text.common.enabled },
                    { value: 'disabled', label: text.common.disabled }
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  value={filters.scope}
                  ariaLabel={text.admin.webhooks.filterScope}
                  onChange={(value) => webhookUrlState.setFilter('scope', value as AdminWebhookFilters['scope'])}
                  options={[
                    { value: 'any', label: text.admin.webhooks.filterScopeAll },
                    { value: 'all', label: text.webhooks.scopeAll },
                    { value: 'domain', label: text.webhooks.scopeDomain },
                    { value: 'mailbox', label: text.webhooks.scopeMailbox }
                  ]}
                />
              </div>
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-utils">
                <span className="admin-toolbar-stat-chip" title={text.admin.webhooks.desc}>
                  <span>{resultCount}</span>
                </span>
                <InfoTip wide text={text.admin.webhooks.desc} />
                <DataTableViewOptions
                  columns={columns}
                  hiddenColumnKeys={hiddenColumnKeys}
                  onHiddenColumnKeysChange={setHiddenColumnKeys}
                  label={text.common.view}
                  menuLabel={text.common.toggleColumns}
                  resetLabel={text.common.reset}
                  emptyLabel={text.common.noToggleColumns}
                />
                <IconButton
                  title={text.common.refresh}
                  onClick={() => webhooks.refetch()}
                  disabled={webhooks.isFetching}
                  className={webhooks.isFetching ? 'is-pending' : ''}
                >
                  <RefreshCw size={15} />
                </IconButton>
              </div>
            </div>
          </div>
        </div>
        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.webhooks.title}
            emptyLabel={text.admin.webhooks.empty}
            emptyTone={hasActiveWebhookQuery ? 'neutral' : 'accent'}
            emptyIcon={hasActiveWebhookQuery ? <SearchX size={18} strokeWidth={1.65} /> : <Webhook size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveWebhookQuery
                ? (isZh ? '当前搜索或筛选条件下没有匹配的 Webhook 端点。' : 'No webhook endpoints match the current search or filters.')
                : text.admin.webhooks.desc
            }
            emptyAction={
              hasActiveWebhookQuery ? (
                <button className="btn-ghost" type="button" onClick={resetWebhookQuery}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={webhooks.isLoading}
            loadingLabel={text.common.loading}
            error={webhooks.isError}
            errorLabel={queryErrorMessage(webhooks.error, text.admin.webhooks.empty)}
            retryLabel={text.common.retry}
            onRetry={() => webhooks.refetch()}
            retryPending={webhooks.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={list.map((endpoint) => {
              const rowPending = disablingWebhookId === endpoint.id || deletingWebhookId === endpoint.id;
              const target = webhookTargetText(endpoint, text);
              return {
                key: endpoint.id,
                cells: [
                  <span className="automation-primary-cell">{endpoint.name}</span>,
                  ownerTarget(endpoint, text),
                  <code className="automation-code">{endpoint.url}</code>,
                  scopeTarget(endpoint, text),
                  webhookStatus(endpoint, text),
                  endpoint.failure_count,
                  endpoint.last_success_at ? relativeTime(endpoint.last_success_at) : '-',
                  endpoint.last_failure_at ? relativeTime(endpoint.last_failure_at) : '-',
                  relativeTime(endpoint.created_at),
                  <div className="table-actions" data-webhook-id={endpoint.id}>
                    <IconButton title={text.webhooks.deliveries} ariaLabel={`${text.webhooks.deliveries} ${target}`} onClick={() => setDeliveriesTarget(endpoint)} disabled={rowPending}>
                      <ListChecks size={14} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      title={text.common.disabled}
                      ariaLabel={`${text.common.disabled} ${target}`}
                      onClick={() => setDisableTarget(endpoint)}
                      disabled={rowPending || !endpoint.enabled}
                    >
                      {disablingWebhookId === endpoint.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <ShieldOff size={14} aria-hidden="true" />}
                    </IconButton>
                    <IconButton
                      title={text.common.delete}
                      ariaLabel={`${text.common.delete} ${target}`}
                      onClick={() => setDeleteTarget(endpoint)}
                      disabled={rowPending}
                    >
                      {deletingWebhookId === endpoint.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
                    </IconButton>
                  </div>
                ]
              };
            })}
          />
        </div>
        <div className="console-list-pager-bar">
          <PaginationControls
            page={webhooks.data?.page || page}
            totalPages={webhooks.data?.total_pages || 1}
            totalItems={webhooks.data?.total}
            onPageChange={webhookUrlState.setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={[...ADMIN_WEBHOOK_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={webhookUrlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>
      {deliveriesTarget && <AdminWebhookDeliveriesModal endpoint={deliveriesTarget} onClose={() => setDeliveriesTarget(null)} />}
      <ConfirmModal
        open={disableTarget !== null}
        title={text.common.disabled}
        description={disableTarget ? text.admin.webhooks.disableConfirm.replace('{target}', webhookTargetText(disableTarget, text)) : ''}
        confirmText={text.common.disabled}
        cancelText={text.common.cancel}
        danger
        confirmLoading={disable.isPending}
        onConfirm={() => disableTarget ? disable.mutateAsync(disableTarget) : undefined}
        onCancel={() => {
          if (!disable.isPending) setDisableTarget(null);
        }}
      />
      <ConfirmModal
        open={deleteTarget !== null}
        title={text.common.delete}
        description={deleteTarget ? text.admin.webhooks.deleteConfirm.replace('{target}', webhookTargetText(deleteTarget, text)) : ''}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={deleteWebhook.isPending}
        onConfirm={() => deleteTarget ? deleteWebhook.mutateAsync(deleteTarget) : undefined}
        onCancel={() => {
          if (!deleteWebhook.isPending) setDeleteTarget(null);
        }}
      />
    </>
  );
}

function AdminWebhookDeliveriesModal({ endpoint, onClose }: { endpoint: AdminWebhookEndpointDTO; onClose: () => void }) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const [page, setPage] = useState(1);
  const deliveries = useAdminWebhookDeliveriesQuery(endpoint.id, page);

  return (
    <DialogShell
      className="modal-panel automation-log-modal"
      titleId="admin-webhook-deliveries-title"
      descriptionId="admin-webhook-deliveries-desc"
      onClose={onClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="admin-webhook-deliveries-title">{text.webhooks.deliveriesTitle}</h2>
          <p id="admin-webhook-deliveries-desc">{webhookTargetText(endpoint, text)}</p>
        </div>
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="automation-modal-body">
        <DataTable
          ariaLabel={text.webhooks.deliveriesTitle}
          density="compact"
          columns={[
            { key: 'delivery', header: text.webhooks.delivery, minWidth: '12rem' },
            { key: 'event', header: text.webhooks.event, width: '10rem' },
            { key: 'status', header: text.webhooks.status, align: 'center', width: '7rem' },
            { key: 'attempts', header: text.webhooks.attempts, align: 'right', width: '6rem' },
            { key: 'next', header: text.webhooks.nextAttempt, width: '8rem' },
            { key: 'response', header: text.webhooks.response, width: '7rem' },
            { key: 'error', header: text.webhooks.error, minWidth: '14rem' }
          ]}
          emptyLabel={text.webhooks.noDeliveries}
          emptyTone="neutral"
          emptyIcon={<Send size={18} strokeWidth={1.65} />}
          emptyDescription={
            isZh
              ? '该端点尚未产生投递记录，触发事件后将显示在这里。'
              : 'No delivery records yet. Records will appear here after events are dispatched.'
          }
          loading={deliveries.isLoading}
          loadingLabel={text.common.loading}
          error={deliveries.isError}
          errorLabel={queryErrorMessage(deliveries.error, text.webhooks.noDeliveries)}
          retryLabel={text.common.retry}
          onRetry={() => deliveries.refetch()}
          retryPending={deliveries.isFetching}
          rows={(deliveries.data?.items || []).map((delivery) => ({
            key: delivery.id,
            cells: [
              <code className="automation-code">{delivery.id}</code>,
              delivery.event_type,
              deliveryStatus(delivery, text),
              `${delivery.attempt_count}/${delivery.max_attempts}`,
              delivery.next_attempt_at ? relativeTime(delivery.next_attempt_at) : '-',
              delivery.response_status || '-',
              { content: <span className="automation-muted-cell">{delivery.error || delivery.response_body || '-'}</span>, title: delivery.error || delivery.response_body || undefined }
            ]
          }))}
        />
        <PaginationControls page={deliveries.data?.page || page} totalPages={deliveries.data?.total_pages || 1} totalItems={deliveries.data?.total} onPageChange={setPage} />
      </div>
    </DialogShell>
  );
}

function buildAdminWebhooksQuery(search: string, filters: AdminWebhookFilters, page: number, perPage: number) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage)
  });
  if (search.trim()) params.set('q', search.trim());
  if (filters.status !== 'all') params.set('status', filters.status);
  if (filters.scope !== 'any') params.set('scope', filters.scope);
  return params.toString();
}

function ownerTarget(endpoint: AdminWebhookEndpointDTO, text: ReturnType<typeof useText>) {
  return (
    <div className="admin-domain-cell">
      <b>{endpoint.owner_email || text.admin.webhooks.ownerUnknown}</b>
      <small>{endpoint.owner_role || `#${endpoint.owner_id}`}</small>
    </div>
  );
}

function scopeTarget(endpoint: AdminWebhookEndpointDTO, text: ReturnType<typeof useText>) {
  if (endpoint.scope === 'domain') {
    return `${text.webhooks.scopeDomain} ${endpoint.domain_name || (endpoint.domain_id ? `#${endpoint.domain_id}` : '-')}`;
  }
  if (endpoint.scope === 'mailbox') {
    return `${text.webhooks.scopeMailbox} ${endpoint.mailbox_email || (endpoint.mailbox_id ? `#${endpoint.mailbox_id}` : '-')}`;
  }
  return text.webhooks.scopeAll;
}

function webhookStatus(endpoint: AdminWebhookEndpointDTO, text: ReturnType<typeof useText>) {
  return endpoint.enabled
    ? <span className="status-pill status-ok">{text.common.enabled}</span>
    : <span className="status-pill status-bad">{text.common.disabled}</span>;
}

function webhookTargetText(endpoint: AdminWebhookEndpointDTO, text: ReturnType<typeof useText>) {
  const owner = endpoint.owner_email || `${text.admin.webhooks.ownerUnknown} #${endpoint.owner_id}`;
  return `${endpoint.name} / ${owner}`;
}

function deliveryStatus(delivery: WebhookDeliveryDTO, text: ReturnType<typeof useText>) {
  const variant = delivery.status === 'succeeded' ? 'success' : delivery.status === 'failed' ? 'danger' : 'warning';
  return <Badge variant={variant} size="sm">{text.webhooks.deliveryStatus[delivery.status] || delivery.status}</Badge>;
}
