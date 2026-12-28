import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ListChecks, Loader2, RefreshCw, Search, SearchX, Send, ShieldOff, Trash2, Webhook, X } from 'lucide-react';
import { toast } from 'sonner';
import type { AdminWebhookEndpointDTO, WebhookDeliveryDTO } from '../../../api';
import {
  deleteAdminWebhook,
  disableAdminWebhook,
  useAdminWebhookDeliveriesQuery,
  useAdminWebhooksQuery,
  useDeleteAdminWebhookMutation,
  useDisableAdminWebhookMutation
} from '../../webhooks/queries';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { runDeleteRowsEffect } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { BulkActionDock, ConfirmModal, DataTable, DataTableViewOptions, DialogShell, IconButton, InfoTip, PaginationControls, SearchScopeNotice, SelectDropdown } from '../../../components/shared';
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
  const tableBoxRef = useRef<HTMLDivElement | null>(null);
  const deleteRowRef = useRef<HTMLElement | null>(null);
  const [deliveriesTarget, setDeliveriesTarget] = useState<AdminWebhookEndpointDTO | null>(null);
  const [disableTarget, setDisableTarget] = useState<AdminWebhookEndpointDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminWebhookEndpointDTO | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [bulkDisableOpen, setBulkDisableOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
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
  const list = useMemo(() => webhooks.data?.items || [], [webhooks.data?.items]);
  const webhookStats = useMemo(() => {
    let enabled = 0;
    let disabled = 0;
    let failed = 0;
    for (const item of list) {
      if (item.enabled && !item.disabled_at) {
        enabled += 1;
      } else {
        disabled += 1;
      }
      if ((item.failure_count || 0) > 0) {
        failed += 1;
      }
    }
    return {
      total: webhooks.data?.total ?? list.length,
      enabled,
      disabled,
      failed
    };
  }, [list, webhooks.data?.total]);

  // 当前页列表变化时自动清理不再存在的勾选 ID
  useEffect(() => {
    const validIds = new Set(list.map((endpoint) => endpoint.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [list]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedWebhooks = useMemo(
    () => list.filter((endpoint) => selectedIdSet.has(endpoint.id)),
    [list, selectedIdSet]
  );
  const selectedEnabledWebhooks = useMemo(
    () => selectedWebhooks.filter((endpoint) => endpoint.enabled && !endpoint.disabled_at),
    [selectedWebhooks]
  );
  const allVisibleSelected = list.length > 0 && selectedWebhooks.length === list.length;
  const someVisibleSelected = selectedWebhooks.length > 0 && !allVisibleSelected;

  const bulkDisable = useMutation({
    mutationFn: async (targets: AdminWebhookEndpointDTO[]) => {
      let disabled = 0;
      let failed = 0;
      for (const endpoint of targets) {
        try {
          await disableAdminWebhook(endpoint);
          disabled += 1;
        } catch {
          failed += 1;
        }
      }
      return { disabled, failed };
    },
    onSuccess: ({ disabled, failed }) => {
      setBulkDisableOpen(false);
      setSelectedIds([]);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.webhooksRoot });
      if (failed === 0) {
        toast.success(isZh ? `已停用 ${disabled} 个 Webhook 端点` : `Disabled ${disabled} webhook endpoint(s)`);
      } else if (disabled > 0) {
        toast.warning(isZh ? `已停用 ${disabled} 个 Webhook 端点，${failed} 个失败` : `Disabled ${disabled} webhook endpoint(s), ${failed} failed`);
      } else {
        toast.error(isZh ? `${failed} 个 Webhook 端点停用失败` : `Failed to disable ${failed} webhook endpoint(s)`);
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.common.disabled);
    }
  });

  const bulkDelete = useMutation({
    mutationFn: async (targets: AdminWebhookEndpointDTO[]) => {
      const deletedIds: number[] = [];
      let failed = 0;
      for (const endpoint of targets) {
        try {
          await deleteAdminWebhook(endpoint);
          deletedIds.push(endpoint.id);
        } catch {
          failed += 1;
        }
      }
      return { deletedIds, failed };
    },
    onSuccess: async ({ deletedIds, failed }) => {
      const deleted = deletedIds.length;
      setBulkDeleteOpen(false);
      setSelectedIds([]);
      if (deletedIds.length > 0) {
        await runDeleteRowsEffect(deletedIds, { scope: tableBoxRef.current });
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.webhooksRoot });
      if (failed === 0) {
        toast.success(isZh ? `已删除 ${deleted} 个 Webhook 端点` : `Deleted ${deleted} webhook endpoint(s)`);
      } else if (deleted > 0) {
        toast.warning(isZh ? `已删除 ${deleted} 个 Webhook 端点，${failed} 个失败` : `Deleted ${deleted} webhook endpoint(s), ${failed} failed`);
      } else {
        toast.error(isZh ? `${failed} 个 Webhook 端点删除失败` : `Failed to delete ${failed} webhook endpoint(s)`);
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.common.delete);
    }
  });

  const isBulkBusy = bulkDisable.isPending || bulkDelete.isPending;
  const scopeActionsPaused = webhookUrlState.scopeActionsPaused;
  const isBulkDisabled = isBulkBusy || scopeActionsPaused;

  const toggleSelectAll = useCallback(() => {
    if (scopeActionsPaused) return;
    if (allVisibleSelected) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds(list.map((endpoint) => endpoint.id));
  }, [allVisibleSelected, list, scopeActionsPaused]);

  const toggleSelectRow = (id: number) => {
    if (scopeActionsPaused) return;
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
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
            disabled={list.length === 0 || isBulkDisabled}
            onChange={toggleSelectAll}
            aria-label={isZh ? '全选本页 Webhook 端点' : 'Select all webhook endpoints on this page'}
          />
        </label>
      )
    },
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
  ], [allVisibleSelected, isBulkDisabled, isZh, list.length, someVisibleSelected, text, toggleSelectAll]);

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
    onSuccess: async (_, endpoint) => {
      const targetRow = deleteRowRef.current;
      deleteRowRef.current = null;
      setDeleteTarget(null);
      setSelectedIds((prev) => prev.filter((id) => id !== endpoint.id));
      await runDeleteRowsEffect([endpoint.id], {
        singleTarget: targetRow,
        scope: tableBoxRef.current
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.webhooksRoot });
      toast.success(text.admin.webhooks.deletedToast);
    },
    onError: (error) => {
      toast.error(error.message);
    }
  });

  const disablingWebhookId = disable.isPending ? disable.variables?.id : null;
  const deletingWebhookId = deleteWebhook.isPending ? deleteWebhook.variables?.id : null;

  return (
    <>
      <div className="admin-ledger-stack" id="admin-webhooks">
        <SearchScopeNotice
          missingSearchKeyword={webhookUrlState.missingSearchKeyword}
          queryScopeDegraded={webhookUrlState.queryScopeDegraded}
          onConfirmBroadenedScope={webhookUrlState.confirmBroadenedScope}
        />
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.admin.webhooks.title}>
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
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${filters.status !== DEFAULT_ADMIN_WEBHOOK_FILTERS.status ? ' is-active' : ''}`}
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
                className={`console-toolbar-select${filters.scope !== DEFAULT_ADMIN_WEBHOOK_FILTERS.scope ? ' is-active' : ''}`}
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
              {hasActiveWebhookQuery ? (
                <button
                  type="button"
                  className="console-toolbar-reset"
                  onClick={resetWebhookQuery}
                >
                  {text.common.reset}
                </button>
              ) : null}
            </div>
          </div>

          {/* Row 2：左只读彩色竖条统计胶囊 + 说明 | 右 28px 紧凑表格维护控件 */}
          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isZh ? 'Webhook 端点统计摘要' : 'Webhook endpoints summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '全部' : 'All'}</span>
                <strong className="external-stat-value">{webhookStats.total}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '启用中' : 'Enabled'}</span>
                <strong className="external-stat-value">{webhookStats.enabled}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{isZh ? '已停用' : 'Disabled'}</span>
                <strong className="external-stat-value">{webhookStats.disabled}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-bad" aria-hidden="true" />
                <span>{isZh ? '异常失败' : 'Failing'}</span>
                <strong className="external-stat-value">{webhookStats.failed}</strong>
              </span>
              <InfoTip wide text={text.admin.webhooks.desc} />
            </div>
            <div className="external-toolbar-maint">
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
                ariaLabel={text.common.refresh}
                onClick={() => webhooks.refetch()}
                disabled={webhooks.isFetching}
                className={webhooks.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>
        <div className="console-list-table-box" ref={tableBoxRef}>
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
              const rowPending = isBulkBusy || disablingWebhookId === endpoint.id || deletingWebhookId === endpoint.id;
              const target = webhookTargetText(endpoint, text);
              return {
                key: endpoint.id,
                selected: selectedIdSet.has(endpoint.id),
                cells: [
                  <label className="table-select">
                    <input
                      type="checkbox"
                      checked={selectedIdSet.has(endpoint.id)}
                      disabled={rowPending || scopeActionsPaused}
                      onChange={() => toggleSelectRow(endpoint.id)}
                      aria-label={isZh ? `选择 Webhook ${endpoint.name}` : `Select webhook ${endpoint.name}`}
                    />
                  </label>,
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
                      onClick={(event) => {
                        deleteRowRef.current = event.currentTarget.closest('tr, .data-table-mobile-card') as HTMLElement | null;
                        setDeleteTarget(endpoint);
                      }}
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
      <BulkActionDock
        count={selectedWebhooks.length}
        onClear={() => setSelectedIds([])}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={isBulkDisabled}
        clearDisabled={isBulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || selectedEnabledWebhooks.length === 0}
          title={selectedEnabledWebhooks.length === 0 ? (isZh ? '当前所选端点均已停用' : 'All selected endpoints are already disabled') : undefined}
          onClick={() => setBulkDisableOpen(true)}
        >
          {bulkDisable.isPending
            ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            : <ShieldOff size={13} aria-hidden="true" />}
          <span>
            {isZh
              ? (selectedEnabledWebhooks.length > 0 && selectedEnabledWebhooks.length < selectedWebhooks.length
                ? `停用 (${selectedEnabledWebhooks.length})`
                : '停用')
              : (selectedEnabledWebhooks.length > 0 && selectedEnabledWebhooks.length < selectedWebhooks.length
                ? `Disable (${selectedEnabledWebhooks.length})`
                : 'Disable')}
          </span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          disabled={isBulkDisabled}
          onClick={() => setBulkDeleteOpen(true)}
        >
          {bulkDelete.isPending
            ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            : <Trash2 size={13} aria-hidden="true" />}
          <span>{`${text.common.delete} (${selectedWebhooks.length})`}</span>
        </button>
      </BulkActionDock>
      {deliveriesTarget && <AdminWebhookDeliveriesModal endpoint={deliveriesTarget} onClose={() => setDeliveriesTarget(null)} />}
      <ConfirmModal
        open={bulkDisableOpen}
        title={isZh ? `停用 ${selectedEnabledWebhooks.length} 个 Webhook 端点` : `Disable ${selectedEnabledWebhooks.length} webhook endpoint(s)`}
        description={
          isZh
            ? `确认停用已选中的 ${selectedEnabledWebhooks.length} 个启用中 Webhook 端点？停用后将不再向这些地址推送事件。`
            : `Disable ${selectedEnabledWebhooks.length} selected enabled webhook endpoint(s)? Events will stop being delivered to them.`
        }
        confirmText={isZh ? '停用' : 'Disable'}
        cancelText={text.common.cancel}
        danger
        confirmDisabled={selectedEnabledWebhooks.length === 0 || scopeActionsPaused}
        confirmLoading={bulkDisable.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          return selectedEnabledWebhooks.length > 0 ? bulkDisable.mutateAsync(selectedEnabledWebhooks) : undefined;
        }}
        onCancel={() => {
          if (!bulkDisable.isPending) setBulkDisableOpen(false);
        }}
      />
      <ConfirmModal
        open={bulkDeleteOpen}
        title={isZh ? `删除 ${selectedWebhooks.length} 个 Webhook 端点` : `Delete ${selectedWebhooks.length} webhook endpoint(s)`}
        description={
          isZh
            ? `确认永久删除已选中的 ${selectedWebhooks.length} 个 Webhook 端点？此操作不可撤销。`
            : `Permanently delete ${selectedWebhooks.length} selected webhook endpoint(s)? This action cannot be undone.`
        }
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        danger
        confirmDisabled={selectedWebhooks.length === 0 || scopeActionsPaused}
        confirmLoading={bulkDelete.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          return selectedWebhooks.length > 0 ? bulkDelete.mutateAsync(selectedWebhooks) : undefined;
        }}
        onCancel={() => {
          if (!bulkDelete.isPending) setBulkDeleteOpen(false);
        }}
      />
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
          if (!deleteWebhook.isPending) {
            deleteRowRef.current = null;
            setDeleteTarget(null);
          }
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
              { content: <span className="automation-muted-cell">{delivery.error || '-'}</span>, title: delivery.error || undefined }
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

function formatOwnerRole(role: string | undefined, ownerId: number, text: ReturnType<typeof useText>) {
  if (role === 'admin') return text.role.admin;
  if (role === 'user') return text.role.regularUser;
  return role || `#${ownerId}`;
}

function ownerTarget(endpoint: AdminWebhookEndpointDTO, text: ReturnType<typeof useText>) {
  return (
    <div className="admin-domain-cell">
      <b>{endpoint.owner_email || text.admin.webhooks.ownerUnknown}</b>
      <small>{formatOwnerRole(endpoint.owner_role, endpoint.owner_id, text)}</small>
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
