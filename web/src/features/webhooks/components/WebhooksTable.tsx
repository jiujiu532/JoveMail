import { useMemo, useState } from 'react';
import { Edit3, ListChecks, Play, Plus, RefreshCw, Search, Trash2, Webhook, X } from 'lucide-react';
import type { WebhookEndpointDTO, WebhookPendingAction, WebhookPendingTarget } from '../types';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { relativeTime } from '../../../lib/display';
import { DataTable, DataTableToolbar, DataTableViewOptions, IconButton, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, SegmentedTabItem } from '../../../components/shared';
import { Switch } from '../../../components/ui';

type WebhookStatusFilter = 'all' | 'enabled' | 'disabled';

type WebhooksTableProps = {
  endpoints: WebhookEndpointDTO[];
  isLoading: boolean;
  isTrulyEmpty?: boolean;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  onCreateClick?: () => void;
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
  isTrulyEmpty: isTrulyEmptyProp,
  isRefreshing = false,
  onRefresh,
  onCreateClick,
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
      if (endpoint.enabled) enabled += 1;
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
      if (statusFilter === 'enabled' && !endpoint.enabled) return false;
      if (statusFilter === 'disabled' && endpoint.enabled) return false;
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
  const columns = useMemo<DataTableColumn[]>(() => [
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
  ], [text]);

  const emptyContent = hasActiveFilter && endpoints.length > 0 ? (
    <div className="table-rich-empty">
      <span className="table-rich-empty-icon" aria-hidden="true">
        <Search size={20} />
      </span>
      <p className="table-rich-empty-title">
        {isZh ? '没有匹配的 Webhook 端点' : 'No matching webhook endpoints'}
      </p>
      <p className="table-rich-empty-desc">
        {isZh
          ? '尝试调整搜索关键词或切换到「全部」状态查看当前页其他端点。'
          : 'Try adjusting your search query or switching back to All to inspect other endpoints.'}
      </p>
      <div className="table-rich-empty-actions">
        <button type="button" className="btn-secondary" onClick={resetFilters}>
          {text.common.reset}
        </button>
      </div>
    </div>
  ) : (
    <div className="table-rich-empty">
      <span className="table-rich-empty-icon" aria-hidden="true">
        <Webhook size={20} />
      </span>
      <p className="table-rich-empty-title">{text.webhooks.empty}</p>
      <p className="table-rich-empty-desc">{text.webhooks.dialogDesc}</p>
      {onCreateClick ? (
        <div className="table-rich-empty-actions">
          <button type="button" className="btn-primary" onClick={onCreateClick}>
            <Plus size={15} />
            {text.webhooks.createButton}
          </button>
        </div>
      ) : null}
    </div>
  );

  const isTrulyEmpty = isTrulyEmptyProp ?? (!isLoading && endpoints.length === 0 && !hasActiveFilter);

  if (isTrulyEmpty) {
    return (
      <div className="table-empty-stage" role="status" aria-live="polite">
        {emptyContent}
      </div>
    );
  }

  return (
    <>
      <DataTableToolbar
        className="table-open-toolbar"
        search={(
          <label className="table-toolbar-search">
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
        )}
        filters={(
          <SegmentedTabs
            size="sm"
            className="table-toolbar-filter-tabs"
            value={statusFilter}
            items={statusTabs}
            onValueChange={setStatusFilter}
            ariaLabel={isZh ? '按状态筛选 Webhook 端点' : 'Filter webhook endpoints by status'}
          />
        )}
        state={hasActiveFilter ? (
          <span className="table-toolbar-result-pill">
            {filteredEndpoints.length} / {endpoints.length}
          </span>
        ) : undefined}
        viewOptions={(
          <div className="table-toolbar-right-group">
            {onRefresh ? (
              <button
                type="button"
                className="table-toolbar-refresh"
                onClick={onRefresh}
                disabled={isRefreshing}
                aria-label={text.common.refresh}
                title={text.common.refresh}
              >
                <RefreshCw size={14} className={isRefreshing ? 'animate-spin' : undefined} aria-hidden="true" />
                <span>{text.common.refresh}</span>
              </button>
            ) : null}
            <DataTableViewOptions
              columns={columns}
              hiddenColumnKeys={hiddenColumnKeys}
              onHiddenColumnKeysChange={setHiddenColumnKeys}
              label={text.common.view}
              menuLabel={isZh ? '显示列' : 'Visible columns'}
              resetLabel={text.common.reset}
              emptyLabel={text.common.noToggleColumns}
            />
          </div>
        )}
      />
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
        cells: [
          <span className="automation-primary-cell">{endpoint.name}</span>,
          { content: <code className="automation-code">{endpoint.url}</code>, title: endpoint.url },
          scopeLabel(endpoint, text),
          <Switch
            size="sm"
            checked={endpoint.enabled}
            onCheckedChange={() => onToggleEnabled(endpoint)}
            disabled={isActionPending(endpoint, 'toggle')}
            aria-label={endpoint.enabled ? text.common.enabled : text.common.disabled}
          />,
          endpoint.failure_count,
          endpoint.last_success_at ? relativeTime(endpoint.last_success_at) : '-',
          endpoint.last_failure_at ? relativeTime(endpoint.last_failure_at) : '-',
          relativeTime(endpoint.created_at),
          endpoint.secret_preview || '-',
          <div className="table-actions">
            <IconButton title={text.webhooks.edit} onClick={() => onEdit(endpoint)}>
              <Edit3 size={14} />
            </IconButton>
            <IconButton title={text.webhooks.test} onClick={() => onTest(endpoint)} disabled={isActionPending(endpoint, 'test')}>
              <Play size={14} />
            </IconButton>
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
    </>
  );
}

function scopeLabel(endpoint: WebhookEndpointDTO, text: ReturnType<typeof useText>) {
  if (endpoint.scope === 'domain') return `${text.webhooks.scopeDomain} #${endpoint.domain_id || '-'}`;
  if (endpoint.scope === 'mailbox') return `${text.webhooks.scopeMailbox} #${endpoint.mailbox_id || '-'}`;
  return text.webhooks.scopeAll;
}
