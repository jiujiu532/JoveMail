import { useCallback, useMemo, useState } from 'react';
import { Edit3, ListChecks, Play, RefreshCw, Search, Trash2, Webhook, X } from 'lucide-react';
import type { WebhookEndpointDTO, WebhookPendingAction, WebhookPendingTarget } from '../types';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { relativeTime } from '../../../lib/display';
import { DataTable, DataTableViewOptions, IconButton, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, SegmentedTabItem } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { isWebhookEnabled } from '../queries';

type WebhookStatusFilter = 'all' | 'enabled' | 'disabled';

type WebhooksTableProps = {
  endpoints: WebhookEndpointDTO[];
  isLoading: boolean;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  selectedIds: number[];
  onSelectedIdsChange: (ids: number[]) => void;
  bulkDeletePending?: boolean;
  onRequestBulkDelete: () => void;
  onToggleEnabled: (endpoint: WebhookEndpointDTO) => void;
  onEdit: (endpoint: WebhookEndpointDTO) => void;
  onTest: (endpoint: WebhookEndpointDTO) => void;
  onShowDeliveries: (endpoint: WebhookEndpointDTO) => void;
  onRotateSecret: (endpoint: WebhookEndpointDTO) => void;
  onDelete: (endpoint: WebhookEndpointDTO) => void;
  pendingTargets?: WebhookPendingTarget[];
};

export function WebhooksTable({
  endpoints,
  isLoading,
  isRefreshing = false,
  onRefresh,
  selectedIds,
  onSelectedIdsChange,
  bulkDeletePending = false,
  onRequestBulkDelete,
  onToggleEnabled,
  onEdit,
  onTest,
  onShowDeliveries,
  onRotateSecret,
  onDelete,
  pendingTargets = []
}: WebhooksTableProps) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<WebhookStatusFilter>('all');

  const statusCounts = useMemo(() => {
    let enabled = 0;
    for (const endpoint of endpoints) {
      if (isWebhookEnabled(endpoint)) enabled += 1;
    }
    return {
      all: endpoints.length,
      enabled,
      disabled: endpoints.length - enabled
    };
  }, [endpoints]);

  const normalizedSearch = searchTerm.trim().toLowerCase();
  const filteredEndpoints = useMemo(() => (
    endpoints.filter((endpoint) => {
      if (statusFilter === 'enabled' && !isWebhookEnabled(endpoint)) return false;
      if (statusFilter === 'disabled' && isWebhookEnabled(endpoint)) return false;
      if (!normalizedSearch) return true;
      return (
        endpoint.name.toLowerCase().includes(normalizedSearch) ||
        endpoint.url.toLowerCase().includes(normalizedSearch)
      );
    })
  ), [endpoints, normalizedSearch, statusFilter]);

  const hasActiveFilter = Boolean(normalizedSearch) || statusFilter !== 'all';
  const resetFilters = () => {
    setSearchTerm('');
    setStatusFilter('all');
  };

  const statusTabs = useMemo<Array<SegmentedTabItem<WebhookStatusFilter>>>(() => [
    { value: 'all', label: isZh ? '全部' : 'All', badge: statusCounts.all },
    { value: 'enabled', label: isZh ? '启用' : text.common.enabled, badge: statusCounts.enabled },
    { value: 'disabled', label: isZh ? '停用' : text.common.disabled, badge: statusCounts.disabled }
  ], [isZh, statusCounts.all, statusCounts.disabled, statusCounts.enabled, text.common.disabled, text.common.enabled]);

  const isActionPending = (endpoint: WebhookEndpointDTO, action: WebhookPendingAction) => (
    pendingTargets.some((target) => target.endpointId === endpoint.id && target.action === action)
  );
  const testDisabledHint = isZh ? '请先启用此端点再测试' : 'Enable this endpoint before testing';
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleSelectedCount = useMemo(
    () => filteredEndpoints.filter((endpoint) => selectedIdSet.has(endpoint.id)).length,
    [filteredEndpoints, selectedIdSet]
  );
  const allVisibleSelected = filteredEndpoints.length > 0 && visibleSelectedCount === filteredEndpoints.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;

  const toggleSelectAll = useCallback(() => {
    if (allVisibleSelected) {
      const visibleIds = new Set(filteredEndpoints.map((item) => item.id));
      onSelectedIdsChange(selectedIds.filter((id) => !visibleIds.has(id)));
      return;
    }
    const next = new Set(selectedIds);
    for (const item of filteredEndpoints) next.add(item.id);
    onSelectedIdsChange(Array.from(next));
  }, [allVisibleSelected, filteredEndpoints, onSelectedIdsChange, selectedIds]);

  const toggleSelectRow = (id: number) => {
    onSelectedIdsChange(selectedIds.includes(id) ? selectedIds.filter((item) => item !== id) : [...selectedIds, id]);
  };

  const columns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      width: '2.75rem',
      align: 'center',
      hideable: false,
      header: (
        <label className="table-select">
          <input
            type="checkbox"
            checked={allVisibleSelected}
            ref={(input) => {
              if (input) input.indeterminate = someVisibleSelected;
            }}
            disabled={filteredEndpoints.length === 0 || bulkDeletePending}
            onChange={toggleSelectAll}
            aria-label={isZh ? '全选 Webhook 端点' : 'Select all webhook endpoints'}
          />
        </label>
      )
    },
    { key: 'name', header: text.webhooks.name, minWidth: '10rem', mobileTitle: true },
    { key: 'url', header: text.webhooks.url, minWidth: '18rem', mobileSubtitle: true },
    { key: 'scope', header: text.webhooks.scope, align: 'center', width: '8rem', mobileBadge: true },
    { key: 'enabled', header: text.webhooks.enabled, viewLabel: text.webhooks.enabled, align: 'center', width: '7rem', mobileBadge: true },
    { key: 'failures', header: text.webhooks.failures, align: 'right', width: '6rem', mobilePriority: 1 },
    { key: 'last-success', header: text.webhooks.lastSuccess, width: '8rem', mobilePriority: 2 },
    { key: 'last-failure', header: text.webhooks.lastFailure, width: '8rem', mobilePriority: 3 },
    { key: 'created', header: text.common.createdAt, width: '8rem', mobilePriority: 4 },
    { key: 'secret', header: text.webhooks.secret, width: '9rem', mobilePriority: 5 },
    { key: 'actions', role: 'actions', header: text.webhooks.actions, align: 'right', minWidth: '16rem', hideable: false }
  ], [allVisibleSelected, bulkDeletePending, filteredEndpoints.length, isZh, someVisibleSelected, text, toggleSelectAll]);

  const emptyContent = hasActiveFilter && endpoints.length > 0 ? (
    <div className="external-empty-stage is-compact" role="status" aria-live="polite">
      <p className="external-empty-title">
        {isZh ? '没有匹配的 Webhook 端点' : 'No matching webhook endpoints'}
      </p>
      <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
        {text.common.reset}
      </Button>
    </div>
  ) : (
    <div className="external-empty-stage" role="status" aria-live="polite">
      <span className="external-empty-badge" aria-hidden="true">
        <Webhook size={18} />
      </span>
      <p className="external-empty-title">{text.webhooks.empty}</p>
      <p className="external-empty-desc">{text.webhooks.dialogDesc}</p>
    </div>
  );

  return (
    <>
      <div
        className={`console-list-toolbar ${selectedIds.length > 0 ? 'is-selection-mode' : ''}`}
        role="toolbar"
        aria-label={isZh ? 'Webhooks 筛选与操作工具栏' : 'Webhooks toolbar'}
      >
        <div className="console-list-toolbar-row">
          <div className="console-list-toolbar-left">
            <label className="table-toolbar-search console-list-toolbar-search">
              <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
              <input
                type="search"
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder={isZh ? '搜索名称或目标 URL...' : 'Search name or endpoint URL...'}
                aria-label={isZh ? '搜索 Webhook 名称或目标 URL' : 'Search webhook name or endpoint URL'}
              />
              {searchTerm ? (
                <button
                  type="button"
                  className="table-toolbar-search-clear"
                  onClick={() => setSearchTerm('')}
                  aria-label={text.common.clear}
                  title={text.common.clear}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </label>
            <SegmentedTabs
              size="sm"
              className="table-toolbar-filter-tabs"
              value={statusFilter}
              items={statusTabs}
              onValueChange={setStatusFilter}
              ariaLabel={isZh ? '按状态筛选 Webhook 端点' : 'Filter webhook endpoints by status'}
            />
          </div>
          <div className="console-list-toolbar-right">
            <div className="console-list-toolbar-utils">
              <DataTableViewOptions
                columns={columns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                label={text.common.view}
                menuLabel={isZh ? '显示列' : 'Visible columns'}
                resetLabel={text.common.reset}
                emptyLabel={text.common.noToggleColumns}
              />
              {onRefresh ? (
                <IconButton
                  title={text.common.refresh}
                  onClick={onRefresh}
                  disabled={isRefreshing}
                  className={isRefreshing ? 'is-pending' : ''}
                >
                  <RefreshCw size={15} />
                </IconButton>
              ) : null}
            </div>
          </div>
        </div>
        <div className="toolbar-selection-row">
          <div className="toolbar-selection-left">
            <span className="toolbar-selection-status">
              <span className="toolbar-selection-dot" aria-hidden="true" />
              <span>{isZh ? `已选 ${selectedIds.length} 项` : `${selectedIds.length} selected`}</span>
            </span>
            <span className="toolbar-selection-divider" aria-hidden="true" />
            <div className="toolbar-selection-actions">
              <button
                type="button"
                className="toolbar-sel-btn is-danger"
                disabled={selectedIds.length === 0 || bulkDeletePending}
                onClick={onRequestBulkDelete}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>
                  {selectedIds.length > 0
                    ? `${text.common.delete} (${selectedIds.length})`
                    : text.common.delete}
                </span>
              </button>
            </div>
          </div>
          <div className="toolbar-selection-right">
            {selectedIds.length > 0 ? (
              <button
                type="button"
                className="toolbar-sel-toggle"
                onClick={() => onSelectedIdsChange([])}
              >
                <X size={13} aria-hidden="true" />
                <span>{isZh ? '取消选择' : 'Clear'}</span>
              </button>
            ) : (
              <button
                type="button"
                className="toolbar-sel-toggle"
                disabled={filteredEndpoints.length === 0}
                onClick={toggleSelectAll}
              >
                <span>{isZh ? '全选当前页' : 'Select page'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="console-list-table-box">
        <DataTable
          ariaLabel={text.webhooks.title}
          columns={columns}
          hiddenColumnKeys={hiddenColumnKeys}
          onHiddenColumnKeysChange={setHiddenColumnKeys}
          hiddenLabel={text.common.noColumnsSelected}
          showAllColumnsLabel={text.common.showAllColumns}
          emptyLabel={emptyContent}
          loading={isLoading}
          loadingLabel={text.common.loading}
          rows={filteredEndpoints.map((endpoint) => ({
            key: endpoint.id,
            selected: selectedIdSet.has(endpoint.id),
            cells: [
              <label className="table-select">
                <input
                  type="checkbox"
                  checked={selectedIdSet.has(endpoint.id)}
                  disabled={isActionPending(endpoint, 'delete') || bulkDeletePending}
                  onChange={() => toggleSelectRow(endpoint.id)}
                  aria-label={`${isZh ? '选择 Webhook' : 'Select webhook'} ${endpoint.name}`}
                />
              </label>,
              <span className="automation-primary-cell">{endpoint.name}</span>,
              { content: <code className="automation-code">{endpoint.url}</code>, title: endpoint.url },
              scopeLabel(endpoint, text),
              <Switch
                size="sm"
                checked={isWebhookEnabled(endpoint)}
                onCheckedChange={() => onToggleEnabled(endpoint)}
                disabled={isActionPending(endpoint, 'toggle') || isActionPending(endpoint, 'delete') || bulkDeletePending}
                pending={isActionPending(endpoint, 'toggle')}
                aria-label={`${text.webhooks.enabled} · ${endpoint.name}`}
              />,
              endpoint.failure_count,
              endpoint.last_success_at ? relativeTime(endpoint.last_success_at) : '-',
              endpoint.last_failure_at ? relativeTime(endpoint.last_failure_at) : '-',
              relativeTime(endpoint.created_at),
              endpoint.secret_preview || '-',
              <div className="table-actions">
                <IconButton title={text.webhooks.edit} onClick={() => onEdit(endpoint)} disabled={isActionPending(endpoint, 'toggle')}>
                  <Edit3 size={14} />
                </IconButton>
                <span title={isWebhookEnabled(endpoint) ? undefined : testDisabledHint}>
                  <IconButton
                    title={isWebhookEnabled(endpoint) ? text.webhooks.test : testDisabledHint}
                    onClick={() => onTest(endpoint)}
                    disabled={!isWebhookEnabled(endpoint) || isActionPending(endpoint, 'test') || isActionPending(endpoint, 'toggle') || isActionPending(endpoint, 'delete') || bulkDeletePending}
                  >
                    <Play size={14} />
                  </IconButton>
                </span>
                <IconButton title={text.webhooks.deliveries} onClick={() => onShowDeliveries(endpoint)}>
                  <ListChecks size={14} />
                </IconButton>
                <IconButton title={text.webhooks.rotateSecret} onClick={() => onRotateSecret(endpoint)} disabled={isActionPending(endpoint, 'rotateSecret')}>
                  <RefreshCw size={14} />
                </IconButton>
                <IconButton title={text.webhooks.delete} onClick={() => onDelete(endpoint)} disabled={isActionPending(endpoint, 'delete')}>
                  <Trash2 size={14} />
                </IconButton>
              </div>
            ]
          }))}
        />
      </div>
    </>
  );
}

function scopeLabel(endpoint: WebhookEndpointDTO, text: ReturnType<typeof useText>) {
  if (endpoint.scope === 'domain') return `${text.webhooks.scopeDomain} #${endpoint.domain_id || '-'}`;
  if (endpoint.scope === 'mailbox') return `${text.webhooks.scopeMailbox} #${endpoint.mailbox_id || '-'}`;
  return text.webhooks.scopeAll;
}
