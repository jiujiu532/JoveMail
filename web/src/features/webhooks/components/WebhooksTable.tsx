import { useCallback, useMemo, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { CheckCircle2, Edit3, ListChecks, PauseCircle, Play, RefreshCw, Search, Trash2, Webhook, X } from 'lucide-react';
import type { WebhookEndpointDTO, WebhookPendingAction, WebhookPendingTarget } from '../types';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { relativeTime } from '../../../lib/display';
import { BulkActionDock, DataTable, DataTableViewOptions, IconButton, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { isWebhookEnabled } from '../queries';

type WebhookStatusFilter = 'all' | 'enabled' | 'disabled';

export type WebhooksSummary = {
  totalCount: number;
  enabledCount: number;
  disabledCount: number;
  totalFailures: number;
  failedEndpoints: number;
  scopeAllCount: number;
  scopeDomainCount: number;
  scopeMailboxCount: number;
};

type WebhooksTableProps = {
  endpoints: WebhookEndpointDTO[];
  summary?: WebhooksSummary | null;
  tableBoxRef?: RefObject<HTMLDivElement | null>;
  isLoading: boolean;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  selectedIds: number[];
  onSelectedIdsChange: (ids: number[]) => void;
  scopeActionsPaused?: boolean;
  bulkDeletePending?: boolean;
  bulkActionPending?: boolean;
  onRequestBulkEnable?: (targets: WebhookEndpointDTO[]) => void;
  onRequestBulkDisable?: (targets: WebhookEndpointDTO[]) => void;
  onRequestBulkTest?: (targets: WebhookEndpointDTO[]) => void;
  onRequestBulkDelete: () => void;
  onToggleEnabled: (endpoint: WebhookEndpointDTO) => void;
  onEdit: (endpoint: WebhookEndpointDTO) => void;
  onTest: (endpoint: WebhookEndpointDTO) => void;
  onShowDeliveries: (endpoint: WebhookEndpointDTO) => void;
  onRotateSecret: (endpoint: WebhookEndpointDTO) => void;
  onDelete: (endpoint: WebhookEndpointDTO) => void;
  pendingTargets?: WebhookPendingTarget[];
  primaryAction?: ReactNode;
};

export function WebhooksTable({
  endpoints,
  summary = null,
  tableBoxRef,
  isLoading,
  isRefreshing = false,
  onRefresh,
  selectedIds,
  onSelectedIdsChange,
  scopeActionsPaused = false,
  bulkDeletePending = false,
  bulkActionPending = false,
  onRequestBulkEnable,
  onRequestBulkDisable,
  onRequestBulkTest,
  onRequestBulkDelete,
  onToggleEnabled,
  onEdit,
  onTest,
  onShowDeliveries,
  onRotateSecret,
  onDelete,
  pendingTargets = [],
  primaryAction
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

  // 搜索关键词、状态筛选变化或点击重置时自动清空勾选，避免误操作隐藏行
  const handleSearchChange = useCallback((value: string) => {
    setSearchTerm(value);
    onSelectedIdsChange([]);
  }, [onSelectedIdsChange]);

  const handleStatusChange = useCallback((nextStatus: WebhookStatusFilter) => {
    setStatusFilter(nextStatus);
    onSelectedIdsChange([]);
  }, [onSelectedIdsChange]);

  const resetFilters = useCallback(() => {
    setSearchTerm('');
    setStatusFilter('all');
    onSelectedIdsChange([]);
  }, [onSelectedIdsChange]);

  // 工具栏状态筛选下拉选项（含启用/停用计数，替换分段 Tabs）
  const statusOptions = useMemo(() => [
    { value: 'all', label: isZh ? `全部状态 (${statusCounts.all})` : `All (${statusCounts.all})` },
    { value: 'enabled', label: isZh ? `启用 (${statusCounts.enabled})` : `${text.common.enabled} (${statusCounts.enabled})` },
    { value: 'disabled', label: isZh ? `停用 (${statusCounts.disabled})` : `${text.common.disabled} (${statusCounts.disabled})` }
  ], [isZh, statusCounts.all, statusCounts.disabled, statusCounts.enabled, text.common.disabled, text.common.enabled]);

  const isActionPending = (endpoint: WebhookEndpointDTO, action: WebhookPendingAction) => (
    pendingTargets.some((target) => target.endpointId === endpoint.id && target.action === action)
  );
  const testDisabledHint = isZh ? '请先启用此端点再测试' : 'Enable this endpoint before testing';
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const isBulkBusy = bulkDeletePending || bulkActionPending;
  const isBulkDisabled = isBulkBusy || scopeActionsPaused;
  const selectedEndpoints = useMemo(
    () => endpoints.filter((endpoint) => selectedIdSet.has(endpoint.id)),
    [endpoints, selectedIdSet]
  );
  const disabledSelectedEndpoints = useMemo(
    () => selectedEndpoints.filter((endpoint) => !isWebhookEnabled(endpoint)),
    [selectedEndpoints]
  );
  const enabledSelectedEndpoints = useMemo(
    () => selectedEndpoints.filter((endpoint) => isWebhookEnabled(endpoint)),
    [selectedEndpoints]
  );
  const visibleSelectedCount = useMemo(
    () => filteredEndpoints.filter((endpoint) => selectedIdSet.has(endpoint.id)).length,
    [filteredEndpoints, selectedIdSet]
  );
  const allVisibleSelected = filteredEndpoints.length > 0 && visibleSelectedCount === filteredEndpoints.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;

  const toggleSelectAll = useCallback(() => {
    if (scopeActionsPaused) return;
    if (allVisibleSelected) {
      const visibleIds = new Set(filteredEndpoints.map((item) => item.id));
      onSelectedIdsChange(selectedIds.filter((id) => !visibleIds.has(id)));
      return;
    }
    const next = new Set(selectedIds);
    for (const item of filteredEndpoints) next.add(item.id);
    onSelectedIdsChange(Array.from(next));
  }, [allVisibleSelected, filteredEndpoints, onSelectedIdsChange, scopeActionsPaused, selectedIds]);

  const toggleSelectRow = (id: number) => {
    if (scopeActionsPaused) return;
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
            disabled={filteredEndpoints.length === 0 || isBulkDisabled}
            onChange={toggleSelectAll}
            aria-label={isZh ? '全选 Webhook 端点' : 'Select all webhook endpoints'}
          />
        </label>
      )
    },
    { key: 'name', header: text.webhooks.name, minWidth: '8.5rem', mobileTitle: true },
    { key: 'url', header: text.webhooks.url, minWidth: '13rem', mobileSubtitle: true },
    { key: 'scope', header: text.webhooks.scope, align: 'center', width: '6.5rem', mobileBadge: true },
    { key: 'enabled', header: text.webhooks.enabled, viewLabel: text.webhooks.enabled, align: 'center', width: '4.75rem', mobileBadge: true },
    { key: 'failures', header: text.webhooks.failures, align: 'right', width: '4.5rem', mobilePriority: 1 },
    { key: 'last-success', header: text.webhooks.lastSuccess, width: '6rem', mobilePriority: 2 },
    { key: 'last-failure', header: text.webhooks.lastFailure, width: '6rem', mobilePriority: 3 },
    { key: 'created', header: text.common.createdAt, width: '6rem', mobilePriority: 4 },
    { key: 'secret', header: text.webhooks.secret, width: '7rem', mobilePriority: 5 },
    { key: 'actions', role: 'actions', header: text.webhooks.actions, align: 'right', minWidth: '12.25rem', hideable: false }
  ], [allVisibleSelected, filteredEndpoints.length, isBulkDisabled, isZh, someVisibleSelected, text, toggleSelectAll]);

  const isFilteredEmpty = hasActiveFilter && endpoints.length > 0;

  return (
    <>
      <div
        className="console-list-toolbar is-quadrant"
        role="toolbar"
        aria-label={isZh ? 'Webhooks 筛选与操作工具栏' : 'Webhooks toolbar'}
      >
        {/* Row 1：左搜索 + 状态下拉 + 动态重置 | 右主操作 */}
        <div className="console-list-toolbar-row">
          <div className="console-list-toolbar-left">
            <label className="table-toolbar-search console-list-toolbar-search">
              <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
              <input
                type="search"
                value={searchTerm}
                onChange={(event) => handleSearchChange(event.target.value)}
                placeholder={isZh ? '搜索名称或目标 URL...' : 'Search name or endpoint URL...'}
                aria-label={isZh ? '搜索 Webhook 名称或目标 URL' : 'Search webhook name or endpoint URL'}
              />
              {searchTerm ? (
                <button
                  type="button"
                  className="table-toolbar-search-clear"
                  onClick={() => handleSearchChange('')}
                  aria-label={text.common.clear}
                  title={text.common.clear}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </label>
            <SelectDropdown
              size="sm"
              className={`console-toolbar-select${statusFilter !== 'all' ? ' is-active' : ''}`}
              value={statusFilter}
              options={statusOptions}
              onChange={(next) => handleStatusChange(next as WebhookStatusFilter)}
              ariaLabel={isZh ? '按状态筛选 Webhook 端点' : 'Filter webhook endpoints by status'}
            />
            {hasActiveFilter ? (
              <button
                type="button"
                className="console-toolbar-reset"
                onClick={resetFilters}
              >
                {text.common.reset}
              </button>
            ) : null}
          </div>
          <div className="console-list-toolbar-right">
            {primaryAction}
          </div>
        </div>

        {/* Row 2：左只读竖条统计胶囊 + 匹配提示 | 右视图列显隐 + 刷新 */}
        <div className="external-toolbar-row-secondary">
          <div className="external-stat-pills" aria-label={isZh ? 'Webhooks 统计摘要' : 'Webhooks summary'}>
            {summary != null ? (
              <>
                <span
                  className="external-stat-pill"
                  title={isZh ? `当前页 ${endpoints.length} 个` : `${endpoints.length} on this page`}
                >
                  <span className="external-stat-bar is-neutral" aria-hidden="true" />
                  <span>{isZh ? '全部' : 'All'}</span>
                  <strong className="external-stat-value">{summary.totalCount}</strong>
                </span>
                <span
                  className="external-stat-pill"
                  title={isZh ? `已停用 ${summary.disabledCount} 个` : `${summary.disabledCount} disabled`}
                >
                  <span className="external-stat-bar is-good" aria-hidden="true" />
                  <span>{isZh ? '启用' : 'Enabled'}</span>
                  <strong className="external-stat-value">{summary.enabledCount}</strong>
                </span>
                <span
                  className="external-stat-pill"
                  title={
                    summary.failedEndpoints > 0
                      ? (isZh ? `${summary.failedEndpoints} 个端点异常` : `${summary.failedEndpoints} affected`)
                      : (isZh ? '当前页无连续失败' : 'No current failures on this page')
                  }
                >
                  <span
                    className={`external-stat-bar ${summary.totalFailures > 0 ? 'is-bad' : 'is-neutral'}`}
                    aria-hidden="true"
                  />
                  <span>{isZh ? '连续失败' : 'Consecutive failures'}</span>
                  <strong className="external-stat-value">{summary.totalFailures}</strong>
                  {summary.failedEndpoints > 0 ? (
                    <span>
                      {isZh ? `(${summary.failedEndpoints} 异常)` : `(${summary.failedEndpoints} affected)`}
                    </span>
                  ) : null}
                </span>
                <span
                  className="external-stat-pill"
                  title={
                    isZh
                      ? `域 ${summary.scopeDomainCount} · 箱 ${summary.scopeMailboxCount}`
                      : `Domain ${summary.scopeDomainCount} · Mailbox ${summary.scopeMailboxCount}`
                  }
                >
                  <span className="external-stat-bar is-neutral" aria-hidden="true" />
                  <span>{isZh ? '全域' : 'All owned'}</span>
                  <strong className="external-stat-value">{summary.scopeAllCount}</strong>
                </span>
                {hasActiveFilter ? (
                  <span className="external-toolbar-match-meta">
                    {isZh
                      ? `已匹配 ${filteredEndpoints.length} / ${endpoints.length}`
                      : `Matched ${filteredEndpoints.length} / ${endpoints.length}`}
                  </span>
                ) : null}
              </>
            ) : null}
          </div>

          <div className="external-toolbar-maint">
            <DataTableViewOptions
              size="sm"
              columns={columns}
              hiddenColumnKeys={hiddenColumnKeys}
              onHiddenColumnKeysChange={setHiddenColumnKeys}
              label={text.common.view}
              menuLabel={text.common.toggleColumns}
              resetLabel={text.common.reset}
              emptyLabel={text.common.noToggleColumns}
            />
            {onRefresh ? (
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                onClick={onRefresh}
                disabled={isRefreshing}
                className={isRefreshing ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            ) : null}
          </div>
        </div>
      </div>

      <div className="console-list-table-box" ref={tableBoxRef}>
        <DataTable
          ariaLabel={text.webhooks.title}
          columns={columns}
          hiddenColumnKeys={hiddenColumnKeys}
          onHiddenColumnKeysChange={setHiddenColumnKeys}
          hiddenLabel={text.common.noColumnsSelected}
          showAllColumnsLabel={text.common.showAllColumns}
          emptyLabel={
            isFilteredEmpty
              ? (isZh ? '没有匹配的 Webhook 端点' : 'No matching webhook endpoints')
              : text.webhooks.empty
          }
          emptyDescription={
            isFilteredEmpty
              ? (isZh ? '尝试调整搜索关键词或状态筛选条件。' : 'Try adjusting the search term or status filter.')
              : text.webhooks.emptyDesc
          }
          emptyIcon={isFilteredEmpty ? <Search size={18} strokeWidth={1.65} /> : <Webhook size={18} strokeWidth={1.65} />}
          emptyTone={isFilteredEmpty ? 'neutral' : 'accent'}
          emptyAction={
            isFilteredEmpty ? (
              <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                {text.common.reset}
              </Button>
            ) : undefined
          }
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
                  disabled={isActionPending(endpoint, 'delete') || isBulkDisabled}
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
                disabled={isActionPending(endpoint, 'toggle') || isActionPending(endpoint, 'delete') || isBulkBusy}
                pending={isActionPending(endpoint, 'toggle')}
                aria-label={`${text.webhooks.enabled} · ${endpoint.name}`}
              />,
              endpoint.failure_count,
              endpoint.last_success_at ? relativeTime(endpoint.last_success_at) : '-',
              endpoint.last_failure_at ? relativeTime(endpoint.last_failure_at) : '-',
              relativeTime(endpoint.created_at),
              endpoint.secret_preview || '-',
              <div className="table-actions">
                <IconButton
                  title={text.webhooks.edit}
                  onClick={() => onEdit(endpoint)}
                  disabled={isActionPending(endpoint, 'toggle') || isActionPending(endpoint, 'delete') || isBulkBusy}
                >
                  <Edit3 size={14} />
                </IconButton>
                <span title={isWebhookEnabled(endpoint) ? undefined : testDisabledHint}>
                  <IconButton
                    title={isWebhookEnabled(endpoint) ? text.webhooks.test : testDisabledHint}
                    onClick={() => onTest(endpoint)}
                    disabled={!isWebhookEnabled(endpoint) || isActionPending(endpoint, 'test') || isActionPending(endpoint, 'toggle') || isActionPending(endpoint, 'delete') || isBulkBusy}
                  >
                    <Play size={14} />
                  </IconButton>
                </span>
                <IconButton title={text.webhooks.deliveries} onClick={() => onShowDeliveries(endpoint)}>
                  <ListChecks size={14} />
                </IconButton>
                <IconButton
                  title={text.webhooks.rotateSecret}
                  onClick={() => onRotateSecret(endpoint)}
                  disabled={isActionPending(endpoint, 'rotateSecret') || isActionPending(endpoint, 'delete') || isBulkBusy}
                >
                  <RefreshCw size={14} />
                </IconButton>
                <IconButton
                  title={text.webhooks.delete}
                  onClick={() => onDelete(endpoint)}
                  disabled={isActionPending(endpoint, 'delete') || isBulkBusy}
                >
                  <Trash2 size={14} />
                </IconButton>
              </div>
            ]
          }))}
        />
      </div>

      <BulkActionDock
        count={selectedIds.length}
        onClear={() => onSelectedIdsChange([])}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={isBulkDisabled}
        clearDisabled={isBulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || disabledSelectedEndpoints.length === 0 || !onRequestBulkEnable}
          onClick={() => onRequestBulkEnable?.(disabledSelectedEndpoints)}
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          <span>{isZh ? '启用' : 'Enable'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || enabledSelectedEndpoints.length === 0 || !onRequestBulkDisable}
          onClick={() => onRequestBulkDisable?.(enabledSelectedEndpoints)}
        >
          <PauseCircle size={13} aria-hidden="true" />
          <span>{isZh ? '停用' : 'Disable'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || enabledSelectedEndpoints.length === 0 || !onRequestBulkTest}
          onClick={() => onRequestBulkTest?.(enabledSelectedEndpoints)}
        >
          <Play size={13} aria-hidden="true" />
          <span>{isZh ? '发送测试' : 'Send test'}</span>
        </button>
        <span className="bulk-dock-sep" aria-hidden="true" />
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          disabled={isBulkDisabled}
          onClick={onRequestBulkDelete}
        >
          <Trash2 size={13} aria-hidden="true" />
          <span>{`${text.common.delete} (${selectedIds.length})`}</span>
        </button>
      </BulkActionDock>
    </>
  );
}

function scopeLabel(endpoint: WebhookEndpointDTO, text: ReturnType<typeof useText>) {
  if (endpoint.scope === 'domain') return `${text.webhooks.scopeDomain} #${endpoint.domain_id || '-'}`;
  if (endpoint.scope === 'mailbox') return `${text.webhooks.scopeMailbox} #${endpoint.mailbox_id || '-'}`;
  return text.webhooks.scopeAll;
}
