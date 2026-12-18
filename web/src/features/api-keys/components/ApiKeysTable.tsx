import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Loader2, RefreshCw, Search, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { KeyPolicyDialog } from './KeyPolicyDialog';
import { toast } from 'sonner';
import { DataTable, DataTableViewOptions, IconButton, PaginationControls, QuotaThermometer, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableSortState, SegmentedTabItem } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { formatAPIKeyExpiry, relativeTime } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { apiKeysQueryKey, setApiKeyEnabled } from '../queries';
import type { APIKey } from '../types';

type ApiKeyStatusFilter = 'all' | 'enabled' | 'disabled';

const API_KEY_PAGE_SIZE_OPTIONS = [10, 20, 50];

type ApiKeysTableProps = {
  keys: APIKey[];
  isLoading: boolean;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  selectedKeyIds: number[];
  onSelectedKeyIdsChange: Dispatch<SetStateAction<number[]>>;
  deletePending: boolean;
  deletingKeyIds?: number[];
  deleteTriggerRef?: RefObject<HTMLButtonElement | null>;
  onRequestDelete: (targets: APIKey[], targetElement: HTMLElement | null) => void;
  onRequestBulkDelete: () => void;
};

export function ApiKeysTable({
  keys,
  isLoading,
  isRefreshing = false,
  onRefresh,
  selectedKeyIds,
  onSelectedKeyIdsChange,
  deletePending,
  deletingKeyIds = [],
  deleteTriggerRef,
  onRequestDelete,
  onRequestBulkDelete
}: ApiKeysTableProps) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [sortState, setSortState] = useState<DataTableSortState | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<ApiKeyStatusFilter>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [editing, setEditing] = useState<APIKey | null>(null);

  const statusCounts = useMemo(() => {
    let enabled = 0;
    for (const key of keys) {
      if (key.enabled) enabled += 1;
    }
    return {
      all: keys.length,
      enabled,
      disabled: keys.length - enabled
    };
  }, [keys]);

  const normalizedSearch = searchTerm.trim().toLowerCase();
  const filteredKeys = useMemo(() => (
    keys.filter((key) => {
      if (statusFilter === 'enabled' && !key.enabled) return false;
      if (statusFilter === 'disabled' && key.enabled) return false;
      if (!normalizedSearch) return true;
      return (
        key.name.toLowerCase().includes(normalizedSearch) ||
        key.key_prefix.toLowerCase().includes(normalizedSearch)
      );
    })
  ), [keys, normalizedSearch, statusFilter]);

  const hasActiveFilter = Boolean(normalizedSearch) || statusFilter !== 'all';
  const resetFilters = () => {
    setSearchTerm('');
    setStatusFilter('all');
  };

  const statusTabs = useMemo<Array<SegmentedTabItem<ApiKeyStatusFilter>>>(() => [
    { value: 'all', label: isZh ? '全部' : 'All', badge: statusCounts.all },
    { value: 'enabled', label: isZh ? '启用' : text.common.enabled, badge: statusCounts.enabled },
    { value: 'disabled', label: isZh ? '停用' : text.common.disabled, badge: statusCounts.disabled }
  ], [isZh, statusCounts.all, statusCounts.disabled, statusCounts.enabled, text.common.disabled, text.common.enabled]);

  const sortedKeys = useMemo(
    () => sortApiKeys(filteredKeys, sortState),
    [filteredKeys, sortState]
  );

  const totalPages = Math.max(1, Math.ceil(sortedKeys.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedKeys = useMemo(
    () => sortedKeys.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sortedKeys, safePage, pageSize]
  );

  const visibleKeyIds = useMemo(() => pagedKeys.map((key) => key.id), [pagedKeys]);
  const selectedVisibleCount = visibleKeyIds.filter((id) => selectedKeyIds.includes(id)).length;
  const deletingKeyIdSet = useMemo(() => new Set(deletingKeyIds), [deletingKeyIds]);
  const allKeysSelected = visibleKeyIds.length > 0 && selectedVisibleCount === visibleKeyIds.length;
  const someKeysSelected = selectedVisibleCount > 0 && !allKeysSelected;

  const toggleSelectedKey = (id: number) => {
    onSelectedKeyIdsChange((current) => (
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    ));
  };

  const toggleSelectAllKeys = useCallback(() => {
    onSelectedKeyIdsChange((current) => {
      if (allKeysSelected) {
        const visibleSet = new Set(visibleKeyIds);
        return current.filter((id) => !visibleSet.has(id));
      }
      return [...new Set([...current, ...visibleKeyIds])];
    });
  }, [allKeysSelected, visibleKeyIds, onSelectedKeyIdsChange]);

  const pageSelectionLabel = isZh ? '全选当前页' : 'Select page';
  const columns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      align: 'center',
      width: '2.75rem',
      hideable: false,
      mobileBadge: true,
      header: (
        <label className="table-select">
          <input
            type="checkbox"
            checked={allKeysSelected}
            disabled={visibleKeyIds.length === 0 || deletePending}
            ref={(node) => {
              if (node) node.indeterminate = someKeysSelected;
            }}
            onChange={toggleSelectAllKeys}
            aria-label={pageSelectionLabel}
          />
          <span className="sr-only">{pageSelectionLabel}</span>
        </label>
      )
    },
    { key: 'name', header: text.apiKeys.name, minWidth: '8.5rem', sortable: true, sortLabel: String(text.apiKeys.name), mobileTitle: true },
    { key: 'key', header: text.apiKeys.key, minWidth: '11.5rem', mobileSubtitle: true },
    { key: 'enabled', header: text.apiKeys.enabled, align: 'center', width: '4.75rem', sortable: true, sortLabel: String(text.apiKeys.enabled), mobileBadge: true },
    { key: 'today', header: text.apiKeys.today, align: 'center', width: '6.75rem', sortable: true, sortLabel: String(text.apiKeys.today), mobilePriority: 1 },
    { key: 'total', header: text.apiKeys.total, align: 'center', width: '7.25rem', sortable: true, sortLabel: String(text.apiKeys.total), mobilePriority: 2 },
    { key: 'expires', header: text.apiKeys.expires, width: '5.5rem', sortable: true, sortLabel: String(text.apiKeys.expires), mobilePriority: 3 },
    { key: 'created', header: text.common.createdAt, width: '5.5rem', sortable: true, sortLabel: String(text.common.createdAt), mobilePriority: 4 },
    { key: 'last-used', header: text.apiKeys.lastUsed, width: '5.5rem', sortable: true, sortLabel: String(text.apiKeys.lastUsed), mobilePriority: 5 },
    { key: 'actions', role: 'actions', header: text.apiKeys.actions, align: 'right', width: '6rem', hideable: false }
  ], [allKeysSelected, deletePending, visibleKeyIds.length, someKeysSelected, text, toggleSelectAllKeys, pageSelectionLabel]);

  const emptyContent = hasActiveFilter && keys.length > 0 ? (
    <div className="external-empty-stage is-compact" role="status" aria-live="polite">
      <p className="external-empty-title">
        {isZh ? '没有匹配的 API 密钥' : 'No matching API keys'}
      </p>
      <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
        {text.common.reset}
      </Button>
    </div>
  ) : (
    <div className="external-empty-stage" role="status" aria-live="polite">
      <span className="external-empty-badge" aria-hidden="true">
        <KeyRound size={18} />
      </span>
      <p className="external-empty-title">{text.apiKeys.empty}</p>
      <p className="external-empty-desc">{text.apiKeys.quotaHint}</p>
    </div>
  );

  return (
    <>
      <div
        className={`console-list-toolbar ${selectedKeyIds.length > 0 ? 'is-selection-mode' : ''}`}
        role="toolbar"
        aria-label={isZh ? 'API 密钥筛选与操作工具栏' : 'API keys toolbar'}
      >
        <div className="console-list-toolbar-row">
          <div className="console-list-toolbar-left">
            <label className="table-toolbar-search console-list-toolbar-search">
              <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
              <input
                type="search"
                value={searchTerm}
                onChange={(event) => {
                  setSearchTerm(event.target.value);
                  setPage(1);
                }}
                placeholder={isZh ? '搜索密钥名称或前缀...' : 'Search key name or prefix...'}
                aria-label={isZh ? '搜索密钥名称或前缀' : 'Search key name or prefix'}
              />
              {searchTerm ? (
                <button
                  type="button"
                  className="table-toolbar-search-clear"
                  onClick={() => {
                    setSearchTerm('');
                    setPage(1);
                  }}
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
              onValueChange={(next) => {
                setStatusFilter(next);
                setPage(1);
              }}
              ariaLabel={isZh ? '按状态筛选 API 密钥' : 'Filter API keys by status'}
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
              <span>
                {isZh
                  ? `已选 ${selectedKeyIds.length} 项（本页 ${selectedVisibleCount} 项）`
                  : `${selectedKeyIds.length} selected (${selectedVisibleCount} on this page)`}
              </span>
            </span>
            <span className="toolbar-selection-divider" aria-hidden="true" />
            <div className="toolbar-selection-actions">
              <button
                type="button"
                className="toolbar-sel-btn is-danger"
                ref={deleteTriggerRef}
                disabled={selectedKeyIds.length === 0 || deletePending}
                onClick={onRequestBulkDelete}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>
                  {selectedKeyIds.length > 0
                    ? `${text.apiKeys.deleteSelected} (${selectedKeyIds.length})`
                    : text.apiKeys.deleteSelected}
                </span>
              </button>
            </div>
          </div>
          <div className="toolbar-selection-right">
            <button
              type="button"
              className="toolbar-sel-toggle"
              disabled={visibleKeyIds.length === 0 || deletePending}
              onClick={toggleSelectAllKeys}
            >
              {allKeysSelected && <X size={13} aria-hidden="true" />}
              <span>{allKeysSelected
                ? (isZh ? '取消选择当前页' : 'Deselect page')
                : pageSelectionLabel}</span>
            </button>
            {selectedKeyIds.length > selectedVisibleCount && (
              <button
                type="button"
                className="toolbar-sel-toggle"
                disabled={deletePending}
                onClick={() => onSelectedKeyIdsChange([])}
              >
                <span>{isZh ? '清除所有选择' : 'Clear all selections'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="console-list-table-box">
        <DataTable
          ariaLabel={text.apiKeys.title}
          columns={columns}
          hiddenColumnKeys={hiddenColumnKeys}
          onHiddenColumnKeysChange={setHiddenColumnKeys}
          sortState={sortState}
          onSortChange={(nextSort) => {
            setSortState(nextSort);
            setPage(1);
          }}
          hiddenLabel={text.common.noColumnsSelected}
          showAllColumnsLabel={text.common.showAllColumns}
          emptyLabel={emptyContent}
          loading={isLoading}
          loadingLabel={text.common.loading}
          rows={pagedKeys.map((key) => {
        const maskedKey = maskAPIKey(key.key_prefix);
        const keyDeleting = deletingKeyIdSet.has(key.id);
        return {
          key: key.id,
          selected: selectedKeyIds.includes(key.id),
          cells: [
            <label className="table-select">
              <input
                type="checkbox"
                checked={selectedKeyIds.includes(key.id)}
                disabled={keyDeleting}
                onChange={() => toggleSelectedKey(key.id)}
                aria-label={`${text.apiKeys.selectKey} ${key.name}`}
              />
            </label>,
            <div className="grid min-w-0 gap-1">
              <span className="truncate" title={key.name}>{key.name}</span>
              {key.batch_task_id != null && <span className="text-xs font-medium text-[var(--primary)]">
                {isZh ? `任务 #${key.batch_task_id} 专属 · 只读` : `Task #${key.batch_task_id} only · Read-only`}
              </span>}
              {key.batch_task_id == null && key.scope && (
                <span className="text-xs text-[var(--muted)]">
                  {isZh ? `${key.scope.operations?.length ?? 0} 项操作` : `${key.scope.operations?.length ?? 0} operations`}
                  {' · '}{key.scope.all_resources ? (isZh ? '全部自有资源' : 'All owned resources') : (isZh ? '指定资源' : 'Selected resources')}
                  {!!key.scope.assignment_ids?.length && (isZh ? ` · ${key.scope.assignment_ids.length} 份租约` : ` · Leases: ${key.scope.assignment_ids.length}`)}
                </span>
              )}
              {(key.allow_api_wallet || key.auto_exchange || (key.allow_mailbox_spend && key.batch_task_id == null)) && (
                <span className="text-xs text-[var(--muted)]">
                  {[key.allow_api_wallet && (isZh ? '次数余额' : 'API wallet'), key.auto_exchange && (isZh ? '自动兑换' : 'Auto-exchange'),
                    key.allow_mailbox_spend && key.batch_task_id == null && (isZh ? '余额购箱' : 'Mailbox spending')].filter(Boolean).join(' · ')}
                </span>
              )}
              {key.auto_exchange && key.exchange_budget_low && <span className="text-xs text-[var(--bad)]">{isZh ? '兑换预算不足' : 'Low exchange budget'}</span>}
            </div>,
            <code
              className="key-copy-mask font-mono text-xs text-[var(--foreground)]"
              title={isZh ? '密钥以哈希存储，仅创建时展示一次完整明文' : 'Keys are stored as hashes and only shown once upon creation'}
            >
              {maskedKey}
            </code>,
            <ApiKeySwitch key={key.id} item={key} disabled={keyDeleting} />,
            <QuotaThermometer used={key.used_today} limit={key.daily_limit} />,
            <QuotaThermometer used={key.total_used} limit={key.total_limit} />,
            formatAPIKeyExpiry(key.expires_at),
            relativeTime(key.created_at),
            key.last_used_at ? relativeTime(key.last_used_at) : '-',
            <div className="table-actions" data-key-id={key.id}>
              <IconButton
                title={`${isZh ? '权限范围、限额与消费' : 'Access, limits and spending'} · ${key.name}`}
                disabled={keyDeleting || isRefreshing}
                onClick={() => setEditing(key)}
              >
                <SlidersHorizontal size={14} />
              </IconButton>
              <IconButton
                title={`${text.apiKeys.deleteKey}: ${key.name}`}
                aria-label={`${text.apiKeys.deleteKey} ${key.name}`}
                onClick={(event) => {
                  const row = (event.currentTarget as HTMLElement).closest('tr, .data-table-mobile-card') as HTMLElement | null;
                  onRequestDelete([key], row);
                }}
                disabled={keyDeleting}
              >
                {keyDeleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              </IconButton>
            </div>
          ]
        };
      })}
        />
      </div>

      {editing && keys.some(row => row.id === editing.id) && (
        <KeyPolicyDialog key={editing.id} item={editing} close={() => setEditing(null)} />
      )}
      <div className="console-list-pager-bar api-keys-inline-pager">
        <PaginationControls
          page={safePage}
          totalPages={totalPages}
          totalItems={sortedKeys.length}
          onPageChange={setPage}
          rowsPerPage={pageSize}
          rowsPerPageOptions={API_KEY_PAGE_SIZE_OPTIONS}
          onRowsPerPageChange={(nextSize) => {
            setPageSize(nextSize);
            setPage(1);
          }}
          rowsPerPageLabel={text.common.rowsPerPage}
        />
      </div>
    </>
  );
}

// 同一密钥跨翻页和重挂载串行写入。缓存只存服务端结果，开关显示最后一次待提交的选择。
function ApiKeySwitch({ item, disabled }: { item: APIKey; disabled: boolean }) {
  const text = useText();
  const client = useQueryClient();
  const origin = useRef<HTMLButtonElement>(null);
  const [slow, setSlow] = useState(false);
  const mutationKey = [...apiKeysQueryKey, 'enabled', item.id];
  const pending = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: (mutation) => Boolean(mutation.state.variables)
  });
  const busy = pending.length > 0;
  const checked = pending.at(-1) ?? item.enabled;
  useEffect(() => {
    if (!busy) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), 300);
    return () => clearTimeout(timer);
  }, [busy]);

  const toggle = useMutation({
    mutationKey,
    scope: { id: `api-key-enabled-${item.id}` },
    mutationFn: (enabled: boolean) => setApiKeyEnabled(item, enabled),
    onSuccess: (updated, enabled) => {
      client.setQueryData<APIKey[]>(apiKeysQueryKey, (current) => current?.map((key) =>
        key.id === item.id ? { ...key, enabled: updated?.enabled ?? enabled } : key
      ));
      if (client.isMutating({ mutationKey }) === 1) {
        notifySuccess(text.toast.apiKeyUpdated, { origin: origin.current });
      }
    },
    onError: (error) => {
      if (client.isMutating({ mutationKey }) === 1) toast.error(error.message);
    },
    onSettled: () => {
      // 最后一次写入即使丢失回执，也要重新读取，不能回滚到未确认的中间值。
      if (client.isMutating({ mutationKey }) === 1) {
        void client.invalidateQueries({ queryKey: apiKeysQueryKey, exact: true });
      }
    }
  });

  return (
    <Switch
      ref={origin}
      size="sm"
      checked={checked}
      pending={busy && slow}
      disabled={disabled}
      aria-label={checked ? text.common.enabled : text.common.disabled}
      onCheckedChange={(next) => {
        // 连续点击可能早于查询库的批量渲染通知。
        const latest = client.getMutationCache().findAll({ mutationKey, status: 'pending' }).at(-1);
        toggle.mutate(latest ? !latest.state.variables : next);
      }}
    />
  );
}

function sortApiKeys(keys: APIKey[], sortState: DataTableSortState | null) {
  if (!sortState) return keys;
  const direction = sortState.direction === 'asc' ? 1 : -1;
  return [...keys].sort((a, b) => compareApiKeys(a, b, sortState.key) * direction);
}

function compareApiKeys(a: APIKey, b: APIKey, key: string) {
  switch (key) {
    case 'name':
      return compareText(a.name, b.name);
    case 'enabled':
      return compareNumber(Number(a.enabled), Number(b.enabled));
    case 'today':
      return compareNumber(a.used_today, b.used_today);
    case 'total':
      return compareNumber(a.total_used, b.total_used);
    case 'expires':
      return compareOptionalTime(a.expires_at, b.expires_at);
    case 'created':
      return compareOptionalTime(a.created_at, b.created_at);
    case 'last-used':
      return compareOptionalTime(a.last_used_at, b.last_used_at);
    default:
      return 0;
  }
}

function compareText(a: string, b: string) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function compareNumber(a: number, b: number) {
  return a - b;
}

function compareOptionalTime(a?: string, b?: string) {
  const aTime = a ? Date.parse(a) : 0;
  const bTime = b ? Date.parse(b) : 0;
  return compareNumber(Number.isFinite(aTime) ? aTime : 0, Number.isFinite(bTime) ? bTime : 0);
}

function maskAPIKey(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const prefix = 'key-jovemail-';
  if (trimmed.startsWith(prefix) && trimmed.length > prefix.length + 6) {
    return `${prefix}${trimmed.slice(prefix.length, prefix.length + 2)}${'*'.repeat(8)}${trimmed.slice(-2)}`;
  }
  const visible = Math.min(3, Math.floor(trimmed.length / 5));
  const suffix = Math.min(2, Math.floor(trimmed.length / 6));
  const maskedLen = trimmed.length - visible - suffix;
  const starCount = maskedLen > 0 ? Math.max(8, maskedLen) : 8;
  return `${trimmed.slice(0, visible)}${'*'.repeat(starCount)}${suffix > 0 ? trimmed.slice(-suffix) : ''}`;
}
