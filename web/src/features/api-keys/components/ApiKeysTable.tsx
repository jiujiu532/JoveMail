import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, KeyRound, Loader2, PauseCircle, RefreshCw, Search, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { KeyPolicyDialog } from './KeyPolicyDialog';
import { toast } from 'sonner';
import {
  BulkActionDock,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  IconButton,
  PaginationControls,
  QuotaThermometer,
  STANDARD_PAGE_SIZE_OPTIONS,
  SearchScopeNotice,
  SelectDropdown
} from '../../../components/shared';
import type { DataTableColumn, DataTableSortState } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { buildPageMemberSignature } from '../../../hooks/useTableSelection';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { formatAPIKeyExpiry, relativeTime } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { apiKeysQueryKey, setApiKeyEnabled } from '../queries';
import type { APIKey, KeyScope } from '../types';

type ApiKeyStatusFilter = 'all' | 'enabled' | 'disabled';

const API_KEY_STATUS_OPTIONS: readonly ApiKeyStatusFilter[] = ['all', 'enabled', 'disabled'];
const DEFAULT_API_KEY_FILTERS: { status: ApiKeyStatusFilter } = { status: 'all' };
const API_KEY_SORT_KEYS = ['name', 'enabled', 'today', 'total', 'expires', 'created', 'last-used'] as const;

// 仅包含查询/下载/读取类操作；含其余修改或建箱操作则归类为「读写」
const READ_ONLY_SCOPE_OPERATIONS = new Set<string>([
  'listMailboxes',
  'listEmails',
  'getEmail',
  'downloadEmailAttachment',
  'downloadEmailRaw',
  'stats',
  'availableDomains',
  'listRemoteMailAccounts',
  'listRemoteMail',
  'getRemoteMailMessage',
  'nextRemoteMail'
]);

export function formatScopeSummary(scope: KeyScope | undefined, isZh: boolean): string {
  if (!scope || !Array.isArray(scope.operations) || scope.operations.length === 0) {
    return isZh ? '未配置权限范围' : 'No permissions configured';
  }
  const count = scope.operations.length;
  const hasWriteOp = scope.operations.some((op) => !READ_ONLY_SCOPE_OPERATIONS.has(op));
  const categoryLabel = hasWriteOp
    ? (isZh ? `读写 · ${count} 项` : `Read/Write · ${count} ops`)
    : (isZh ? `只读 · ${count} 项` : `Read-only · ${count} ops`);
  const resourceLabel = scope.all_resources
    ? (isZh ? '全部资源' : 'All resources')
    : (isZh ? '指定资源' : 'Selected resources');
  const leaseCount = scope.assignment_ids?.length ?? 0;
  const leaseSuffix = leaseCount > 0
    ? (isZh ? ` · ${leaseCount} 份租约` : ` · ${leaseCount} ${leaseCount === 1 ? 'lease' : 'leases'}`)
    : '';
  return `${categoryLabel} · ${resourceLabel}${leaseSuffix}`;
}

export type ApiKeyMailboxUsage = {
  known: boolean;
  today?: number;
  limit?: number;
  remaining?: number;
};

type ApiKeysTableProps = {
  keys: APIKey[];
  isLoading: boolean;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  mailboxUsage?: ApiKeyMailboxUsage;
  selectedKeyIds: number[];
  onSelectedKeyIdsChange: Dispatch<SetStateAction<number[]>>;
  deletePending: boolean;
  deletingKeyIds?: number[];
  deleteTriggerRef?: RefObject<HTMLButtonElement | null>;
  onRequestDelete: (targets: APIKey[], targetElement: HTMLElement | null) => void;
  onRequestBulkDelete: () => void;
  bulkTogglePending?: boolean;
  onRequestBulkEnable?: (targets: APIKey[]) => void;
  onRequestBulkDisable?: (targets: APIKey[]) => void;
  toolbarExtra?: ReactNode;
  primaryAction?: ReactNode;
};

export function ApiKeysTable({
  keys,
  isLoading,
  isRefreshing = false,
  onRefresh,
  mailboxUsage,
  selectedKeyIds,
  onSelectedKeyIdsChange,
  deletePending,
  deletingKeyIds = [],
  deleteTriggerRef,
  onRequestDelete,
  onRequestBulkDelete,
  bulkTogglePending = false,
  onRequestBulkEnable,
  onRequestBulkDisable,
  toolbarExtra,
  primaryAction
}: ApiKeysTableProps) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    search,
    setSearch,
    filters,
    setFilter,
    sort,
    direction,
    setSort,
    resetAll,
    clampPage,
    missingSearchKeyword,
    queryScopeDegraded,
    scopeActionsPaused,
    confirmBroadenedScope
  } = useTableUrlState<{ status: ApiKeyStatusFilter }>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_API_KEY_FILTERS,
    filterOptions: { status: API_KEY_STATUS_OPTIONS },
    sortParam: 'sort',
    directionParam: 'direction',
    sortOptions: API_KEY_SORT_KEYS
  });

  const statusFilter = filters.status;
  const [searchDraft, setSearchDraft] = useState(search);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [editing, setEditing] = useState<APIKey | null>(null);

  useEffect(() => {
    setSearchDraft(search);
  }, [search]);

  const sortState = useMemo<DataTableSortState | null>(
    () => (sort ? { key: sort, direction } : null),
    [direction, sort]
  );

  const summary = useMemo(() => {
    let enabled = 0;
    let todayCalls = 0;
    let totalCalls = 0;
    for (const key of keys) {
      if (key.enabled) enabled += 1;
      todayCalls += key.used_today || 0;
      totalCalls += key.total_used || 0;
    }
    return {
      all: keys.length,
      enabled,
      disabled: keys.length - enabled,
      todayCalls,
      totalCalls
    };
  }, [keys]);

  const boxToday = mailboxUsage?.today;
  const boxLimit = mailboxUsage?.limit;
  const boxRemaining = mailboxUsage?.remaining;
  const usageKnown = Boolean(mailboxUsage?.known) && boxToday != null && boxLimit != null && boxRemaining != null;
  const quotaBarClass = usageKnown && boxLimit > 0
    ? (boxRemaining === 0 ? 'is-bad' : boxRemaining <= boxLimit * 0.2 ? 'is-warn' : 'is-neutral')
    : 'is-neutral';

  const normalizedSearch = search.trim().toLowerCase();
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

  const hasActiveFilter =
    Boolean(searchDraft.trim()) ||
    Boolean(normalizedSearch) ||
    statusFilter !== 'all' ||
    missingSearchKeyword ||
    queryScopeDegraded;

  // 工具栏状态筛选下拉选项（含启用/停用计数，替换分段 Tabs）
  const statusOptions = useMemo(() => [
    { value: 'all', label: isZh ? `全部状态 (${summary.all})` : `All (${summary.all})` },
    { value: 'enabled', label: isZh ? `启用 (${summary.enabled})` : `${text.common.enabled} (${summary.enabled})` },
    { value: 'disabled', label: isZh ? `停用 (${summary.disabled})` : `${text.common.disabled} (${summary.disabled})` }
  ], [isZh, summary.all, summary.disabled, summary.enabled, text.common.disabled, text.common.enabled]);

  const sortedKeys = useMemo(
    () => sortApiKeys(filteredKeys, sortState),
    [filteredKeys, sortState]
  );

  const totalPages = Math.max(1, Math.ceil(sortedKeys.length / pageSize));
  const safePage = Math.min(page, totalPages);

  useEffect(() => {
    if (!isLoading) {
      clampPage(totalPages);
    }
  }, [clampPage, isLoading, totalPages]);

  const pagedKeys = useMemo(
    () => sortedKeys.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sortedKeys, safePage, pageSize]
  );

  const visibleKeyIds = useMemo(() => pagedKeys.map((key) => key.id), [pagedKeys]);
  const selectionScopeKey = `${safePage}|${pageSize}|${search}|${statusFilter}|${sort}|${direction}`;
  const pageMemberSignature = useMemo(() => buildPageMemberSignature(visibleKeyIds), [visibleKeyIds]);

  const prevScopeKeyRef = useRef(selectionScopeKey);
  const prevMemberSigRef = useRef(pageMemberSignature);
  const selectedIdsRef = useRef(selectedKeyIds);
  selectedIdsRef.current = selectedKeyIds;

  // Q22：查询范围变更或同页全体成员 ID 集合变化时清空勾选，同页成员变化额外轻提示
  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== selectionScopeKey;
    const membersChanged = prevMemberSigRef.current !== pageMemberSignature;
    prevScopeKeyRef.current = selectionScopeKey;
    prevMemberSigRef.current = pageMemberSignature;

    if (!scopeChanged && !membersChanged) return;
    if (selectedIdsRef.current.length === 0) return;

    if (scopeChanged) {
      onSelectedKeyIdsChange([]);
      return;
    }

    if (membersChanged && !isLoading) {
      onSelectedKeyIdsChange([]);
      toast.info(
        isZh
          ? '当前页 API 密钥列表已变更，已清空原勾选，请重新确认。'
          : 'Current page API keys changed; selection was cleared.'
      );
    }
  }, [isLoading, isZh, onSelectedKeyIdsChange, pageMemberSignature, selectionScopeKey]);

  const submitSearch = (value: string) => {
    const trimmed = value.trim();
    setSearchDraft(trimmed);
    onSelectedKeyIdsChange([]);
    setSearch(trimmed);
  };

  const resetFilters = () => {
    setSearchDraft('');
    onSelectedKeyIdsChange([]);
    resetAll({ keepPageSize: true });
  };

  const visibleKeyIdSet = useMemo(() => new Set(visibleKeyIds), [visibleKeyIds]);
  const activeSelectedIds = useMemo(
    () => (scopeActionsPaused ? [] : selectedKeyIds.filter((id) => visibleKeyIdSet.has(id))),
    [scopeActionsPaused, selectedKeyIds, visibleKeyIdSet]
  );
  const selectedKeyIdSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const selectedKeys = useMemo(() => keys.filter((key) => selectedKeyIdSet.has(key.id)), [keys, selectedKeyIdSet]);
  const disabledSelectedKeys = useMemo(() => selectedKeys.filter((key) => !key.enabled), [selectedKeys]);
  const enabledSelectedKeys = useMemo(() => selectedKeys.filter((key) => key.enabled), [selectedKeys]);
  const bulkBusy = deletePending || bulkTogglePending;
  const deletingKeyIdSet = useMemo(() => new Set(deletingKeyIds), [deletingKeyIds]);
  const allKeysSelected = visibleKeyIds.length > 0 && activeSelectedIds.length === visibleKeyIds.length;
  const someKeysSelected = activeSelectedIds.length > 0 && !allKeysSelected;

  const toggleSelectedKey = (id: number) => {
    if (scopeActionsPaused) return;
    onSelectedKeyIdsChange((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    );
  };

  const toggleSelectAllKeys = useCallback(() => {
    if (scopeActionsPaused) return;
    onSelectedKeyIdsChange((current) => {
      if (allKeysSelected) {
        const visibleSet = new Set(visibleKeyIds);
        return current.filter((id) => !visibleSet.has(id));
      }
      return [...new Set([...current, ...visibleKeyIds])];
    });
  }, [allKeysSelected, onSelectedKeyIdsChange, scopeActionsPaused, visibleKeyIds]);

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
            disabled={visibleKeyIds.length === 0 || bulkBusy || scopeActionsPaused}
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
    { key: 'expires', header: text.apiKeys.expires, width: '7.5rem', sortable: true, sortLabel: String(text.apiKeys.expires), mobilePriority: 3 },
    { key: 'created', header: text.common.createdAt, width: '5.5rem', sortable: true, sortLabel: String(text.common.createdAt), mobilePriority: 4 },
    { key: 'last-used', header: text.apiKeys.lastUsed, width: '5.5rem', sortable: true, sortLabel: String(text.apiKeys.lastUsed), mobilePriority: 5 },
    { key: 'actions', role: 'actions', header: text.apiKeys.actions, align: 'right', width: '6rem', hideable: false }
  ], [allKeysSelected, bulkBusy, visibleKeyIds.length, someKeysSelected, scopeActionsPaused, text, toggleSelectAllKeys, pageSelectionLabel]);

  const isFilteredEmpty = hasActiveFilter && keys.length > 0;

  return (
    <>
      <SearchScopeNotice
        missingSearchKeyword={missingSearchKeyword}
        queryScopeDegraded={queryScopeDegraded}
        onConfirmBroadenedScope={confirmBroadenedScope}
      />
      <div
        className="console-list-toolbar is-quadrant"
        role="toolbar"
        aria-label={isZh ? 'API 密钥筛选与操作工具栏' : 'API keys toolbar'}
      >
        {/* Row 1：左搜索 + 状态筛选 + 重置 | 右建箱协议 + 创建密钥 */}
        <div className="console-list-toolbar-row">
          <div className="console-list-toolbar-left">
            <form
              className="table-toolbar-search console-list-toolbar-search"
              onSubmit={(event) => {
                event.preventDefault();
                submitSearch(searchDraft);
              }}
            >
              <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
              <input
                type="search"
                value={searchDraft}
                onChange={(event) => setSearchDraft(event.target.value)}
                placeholder={isZh ? '搜索密钥名称或前缀...' : 'Search key name or prefix...'}
                aria-label={isZh ? '搜索密钥名称或前缀' : 'Search key name or prefix'}
              />
              {searchDraft || search ? (
                <button
                  type="button"
                  className="table-toolbar-search-clear"
                  onClick={() => submitSearch('')}
                  aria-label={text.common.clear}
                  title={text.common.clear}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </form>
            <SelectDropdown
              size="sm"
              className={`console-toolbar-select${statusFilter !== 'all' ? ' is-active' : ''}`}
              value={statusFilter}
              options={statusOptions}
              onChange={(next) => {
                onSelectedKeyIdsChange([]);
                setFilter('status', next as ApiKeyStatusFilter);
              }}
              ariaLabel={isZh ? '按状态筛选 API 密钥' : 'Filter API keys by status'}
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
            <div className="external-toolbar-ops">
              {toolbarExtra}
              {primaryAction}
            </div>
          </div>
        </div>

        {/* Row 2：左只读竖条统计胶囊 + 匹配提示 | 右视图列显隐 + 刷新 */}
        <div className="external-toolbar-row-secondary">
          <div className="external-stat-pills" aria-label={isZh ? 'API 密钥指标概览' : 'API keys summary'}>
            <span
              className="external-stat-pill"
              title={isZh ? `已停用 ${summary.disabled} 个` : `${summary.disabled} disabled`}
            >
              <span className="external-stat-bar is-neutral" aria-hidden="true" />
              <span>{isZh ? '全部' : 'Total'}</span>
              <strong className="external-stat-value">{summary.all}</strong>
            </span>
            <span className="external-stat-pill">
              <span className="external-stat-bar is-good" aria-hidden="true" />
              <span>{isZh ? '启用' : 'Enabled'}</span>
              <strong className="external-stat-value">{summary.enabled}</strong>
            </span>
            <span
              className="external-stat-pill"
              title={isZh ? `累计调用 ${summary.totalCalls} 次` : `${summary.totalCalls} total calls`}
            >
              <span className="external-stat-bar is-warn" aria-hidden="true" />
              <span>{isZh ? '今日调用' : 'Calls today'}</span>
              <strong className="external-stat-value">{summary.todayCalls}</strong>
            </span>
            <span
              className="external-stat-pill"
              title={
                isZh
                  ? `公共与私有域名共用${usageKnown && boxLimit > 0 ? ` · 剩余 ${boxRemaining}` : ''}`
                  : `Public and private domains combined${usageKnown && boxLimit > 0 ? ` · ${boxRemaining} left` : ''}`
              }
            >
              <span className={`external-stat-bar ${quotaBarClass}`} aria-hidden="true" />
              <span>{isZh ? '今日建箱' : 'Boxes today'}</span>
              <strong className="external-stat-value">
                {usageKnown ? `${boxToday} / ${boxLimit > 0 ? boxLimit : text.apiKeys.unlimitedShort}` : '—'}
              </strong>
              {usageKnown && boxLimit > 0 ? (
                <span className="sr-only">
                  {isZh ? `，剩余 ${boxRemaining}` : `, ${boxRemaining} left`}
                </span>
              ) : null}
            </span>
            {hasActiveFilter ? (
              <span className="external-toolbar-match-meta">
                {isZh
                  ? `已匹配 ${filteredKeys.length} / ${keys.length}`
                  : `Matched ${filteredKeys.length} / ${keys.length}`}
              </span>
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

      <div className="console-list-table-box">
        <DataTable
          ariaLabel={text.apiKeys.title}
          columns={columns}
          hiddenColumnKeys={hiddenColumnKeys}
          onHiddenColumnKeysChange={setHiddenColumnKeys}
          sortState={sortState}
          onSortChange={(nextSort) => {
            onSelectedKeyIdsChange([]);
            if (nextSort) {
              setSort(nextSort.key, nextSort.direction);
            } else {
              setSort('', undefined);
            }
          }}
          hiddenLabel={text.common.noColumnsSelected}
          showAllColumnsLabel={text.common.showAllColumns}
          emptyLabel={
            isFilteredEmpty
              ? (isZh ? '没有匹配的 API 密钥' : 'No matching API keys')
              : text.apiKeys.empty
          }
          emptyDescription={
            isFilteredEmpty
              ? (isZh ? '尝试调整搜索关键词或状态筛选条件。' : 'Try adjusting the search term or status filter.')
              : text.apiKeys.quotaHint
          }
          emptyIcon={isFilteredEmpty ? <Search size={18} strokeWidth={1.65} /> : <KeyRound size={18} strokeWidth={1.65} />}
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
          rows={pagedKeys.map((key) => {
        const maskedKey = maskAPIKey(key.key_prefix);
        const keyDeleting = deletingKeyIdSet.has(key.id);
        return {
          key: key.id,
          selected: activeSelectedIds.includes(key.id),
          cells: [
            <label className="table-select">
              <input
                type="checkbox"
                checked={activeSelectedIds.includes(key.id)}
                disabled={keyDeleting || bulkTogglePending || scopeActionsPaused}
                onChange={() => toggleSelectedKey(key.id)}
                aria-label={`${text.apiKeys.selectKey} ${key.name}`}
              />
            </label>,
            <div className="grid min-w-0 gap-1">
              <span className="truncate" title={key.name}>{key.name}</span>
              {key.batch_task_id != null && <span className="text-xs font-medium text-[var(--primary)]">
                {isZh ? `任务 #${key.batch_task_id} 专属 · 只读` : `Task #${key.batch_task_id} only · Read-only`}
              </span>}
              {key.batch_task_id == null && (
                <span className="text-xs text-[var(--muted)]">
                  {formatScopeSummary(key.scope, isZh)}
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
            <ApiKeySwitch key={key.id} item={key} disabled={keyDeleting || bulkTogglePending} />,
            <QuotaThermometer used={key.used_today} limit={key.daily_limit} />,
            <QuotaThermometer used={key.total_used} limit={key.total_limit} />,
            formatAPIKeyExpiry(key.expires_at),
            relativeTime(key.created_at),
            key.last_used_at ? relativeTime(key.last_used_at) : '-',
            <div className="table-actions" data-key-id={key.id}>
              <IconButton
                title={`${isZh ? '编辑 API 密钥' : 'Edit API key'} · ${key.name}`}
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
          onPageChange={(nextPage) => {
            setPage(nextPage);
            onSelectedKeyIdsChange([]);
          }}
          rowsPerPage={pageSize}
          rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
          onRowsPerPageChange={(nextSize) => {
            setPageSize(nextSize);
            onSelectedKeyIdsChange([]);
          }}
          rowsPerPageLabel={text.common.rowsPerPage}
        />
      </div>

      <BulkActionDock
        count={activeSelectedIds.length}
        onClear={() => onSelectedKeyIdsChange([])}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={bulkBusy || scopeActionsPaused}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkBusy || scopeActionsPaused || disabledSelectedKeys.length === 0 || !onRequestBulkEnable}
          onClick={() => onRequestBulkEnable?.(disabledSelectedKeys)}
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          <span>{isZh ? '启用' : 'Enable'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkBusy || scopeActionsPaused || enabledSelectedKeys.length === 0 || !onRequestBulkDisable}
          onClick={() => onRequestBulkDisable?.(enabledSelectedKeys)}
        >
          <PauseCircle size={13} aria-hidden="true" />
          <span>{isZh ? '停用' : 'Disable'}</span>
        </button>
        <span className="bulk-dock-sep" aria-hidden="true" />
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          ref={deleteTriggerRef}
          disabled={bulkBusy || scopeActionsPaused}
          onClick={onRequestBulkDelete}
        >
          <Trash2 size={13} aria-hidden="true" />
          <span>{`${text.apiKeys.deleteSelected} (${activeSelectedIds.length})`}</span>
        </button>
      </BulkActionDock>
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
