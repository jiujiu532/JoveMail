import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, Loader2, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { DataTable, DataTableViewOptions, IconButton, PaginationControls, QuotaThermometer, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableSortState, SegmentedTabItem } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import { copy } from '../../../lib/clipboard';
import { formatAPIKeyExpiry, relativeTime } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { cn } from '../../../lib/utils';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { apiKeysQueryKey, revealApiKey, setApiKeyEnabled } from '../queries';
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
  const queryClient = useQueryClient();
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [copyingKeyId, setCopyingKeyId] = useState<number | null>(null);
  const [slowTogglingKeyIds, setSlowTogglingKeyIds] = useState<number[]>([]);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [sortState, setSortState] = useState<DataTableSortState | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<ApiKeyStatusFilter>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const feedbackOriginRef = useRef<HTMLElement | null>(null);
  const latestToggleSeqRef = useRef<Map<number, number>>(new Map());
  const slowToggleTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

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

  const visibleKeyIds = useMemo(() => filteredKeys.map((key) => key.id), [filteredKeys]);
  const selectedVisibleCount = filteredKeys.filter((key) => selectedKeyIds.includes(key.id)).length;
  const deletingKeyIdSet = useMemo(() => new Set(deletingKeyIds), [deletingKeyIds]);
  const slowTogglingKeyIdSet = useMemo(() => new Set(slowTogglingKeyIds), [slowTogglingKeyIds]);
  const allKeysSelected = filteredKeys.length > 0 && selectedVisibleCount === filteredKeys.length;
  const someKeysSelected = selectedVisibleCount > 0 && !allKeysSelected;

  const clearSlowToggleTimer = useCallback((keyId: number) => {
    const timer = slowToggleTimersRef.current.get(keyId);
    if (timer) {
      clearTimeout(timer);
      slowToggleTimersRef.current.delete(keyId);
    }
    setSlowTogglingKeyIds((current) => (current.includes(keyId) ? current.filter((id) => id !== keyId) : current));
  }, []);

  useEffect(() => {
    const timers = slowToggleTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // 乐观开关（DawnUI 07-29 机制复刻）：点击 0ms 立即更新缓存，乱序回包按 seq 去重，失败自动回滚。
  const toggleKey = useMutation({
    mutationFn: ({ key, nextEnabled }: { key: APIKey; nextEnabled: boolean; seq: number; prevEnabled: boolean }) =>
      setApiKeyEnabled(key, nextEnabled),
    onMutate: ({ key, nextEnabled, seq }) => {
      // 先同步乐观写缓存实现 0ms 即时翻转，再取消在途查询防止旧回包覆盖。
      queryClient.setQueryData<APIKey[]>(apiKeysQueryKey, (current) =>
        current ? current.map((item) => (item.id === key.id ? { ...item, enabled: nextEnabled } : item)) : current
      );
      void queryClient.cancelQueries({ queryKey: apiKeysQueryKey });
      const prevTimer = slowToggleTimersRef.current.get(key.id);
      if (prevTimer) clearTimeout(prevTimer);
      slowToggleTimersRef.current.set(
        key.id,
        setTimeout(() => {
          if (latestToggleSeqRef.current.get(key.id) === seq) {
            setSlowTogglingKeyIds((current) => (current.includes(key.id) ? current : [...current, key.id]));
          }
        }, 300)
      );
    },
    onSuccess: (updated, { key, nextEnabled, seq }) => {
      if (latestToggleSeqRef.current.get(key.id) !== seq) return;
      clearSlowToggleTimer(key.id);
      queryClient.setQueryData<APIKey[]>(apiKeysQueryKey, (current) =>
        current
          ? current.map((item) =>
              item.id === key.id
                ? { ...item, ...(updated && typeof updated === 'object' ? updated : {}), enabled: updated?.enabled ?? nextEnabled }
                : item
            )
          : current
      );
      notifySuccess(text.toast.apiKeyUpdated, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error, { key, prevEnabled, seq }) => {
      if (latestToggleSeqRef.current.get(key.id) !== seq) return;
      clearSlowToggleTimer(key.id);
      queryClient.setQueryData<APIKey[]>(apiKeysQueryKey, (current) =>
        current ? current.map((item) => (item.id === key.id ? { ...item, enabled: prevEnabled } : item)) : current
      );
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });

  const handleCopyKey = async (key: APIKey) => {
    setCopyingKeyId(key.id);
    try {
      const data = await revealApiKey(key.id);
      // 常规复制不撒花（仅创建密钥时庆祝）；label 省略则 burst 不带文字标签。
      await copy(data.plain_key, {
        toastMessage: text.apiKeys.copiedSecret
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : text.apiKeys.copyUnavailable);
    } finally {
      setCopyingKeyId(null);
    }
  };

  const handleToggleKey = (key: APIKey, nextEnabled: boolean, origin: HTMLElement | null) => {
    feedbackOriginRef.current = origin;
    const seq = (latestToggleSeqRef.current.get(key.id) ?? 0) + 1;
    latestToggleSeqRef.current.set(key.id, seq);
    toggleKey.mutate({ key, nextEnabled, seq, prevEnabled: key.enabled });
  };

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
            disabled={filteredKeys.length === 0 || deletePending}
            ref={(node) => {
              if (node) node.indeterminate = someKeysSelected;
            }}
            onChange={toggleSelectAllKeys}
            aria-label={text.apiKeys.selectAll}
          />
          <span className="sr-only">{text.apiKeys.selectAll}</span>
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
    { key: 'actions', role: 'actions', header: text.apiKeys.actions, align: 'right', width: '4rem', hideable: false }
  ], [allKeysSelected, deletePending, filteredKeys.length, someKeysSelected, text, toggleSelectAllKeys]);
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
              <span>{isZh ? `已选 ${selectedKeyIds.length} 项` : `${selectedKeyIds.length} selected`}</span>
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
            {selectedKeyIds.length > 0 ? (
              <button
                type="button"
                className="toolbar-sel-toggle"
                onClick={() => onSelectedKeyIdsChange([])}
              >
                <X size={13} aria-hidden="true" />
                <span>{isZh ? '取消选择' : 'Clear'}</span>
              </button>
            ) : (
              <button
                type="button"
                className="toolbar-sel-toggle"
                disabled={filteredKeys.length === 0}
                onClick={toggleSelectAllKeys}
              >
                <span>{isZh ? '全选当前页' : 'Select page'}</span>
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
        const keySlowToggling = slowTogglingKeyIdSet.has(key.id);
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
            key.name,
            <button
              onClick={(event) => {
                event.preventDefault();
                handleCopyKey(key);
              }}
              disabled={copyingKeyId === key.id}
              className={cn('key-copy', copyingKeyId === key.id && 'key-copy-loading')}
            >
              <span className="key-copy-mask">{maskedKey}</span>
              {copyingKeyId === key.id ? <Loader2 size={13} className="animate-spin" /> : <Copy size={13} />}
            </button>,
            <Switch
              size="sm"
              checked={key.enabled}
              pending={keySlowToggling}
              onClick={(event) => {
                feedbackOriginRef.current = event.currentTarget;
              }}
              onCheckedChange={(nextChecked) => handleToggleKey(key, nextChecked, feedbackOriginRef.current)}
              disabled={keyDeleting}
              aria-label={key.enabled ? text.common.enabled : text.common.disabled}
            />,
            <QuotaThermometer used={key.used_today} limit={key.daily_limit} />,
            <QuotaThermometer used={key.total_used} limit={key.total_limit} />,
            formatAPIKeyExpiry(key.expires_at),
            relativeTime(key.created_at),
            key.last_used_at ? relativeTime(key.last_used_at) : '-',
            <div className="table-actions" data-key-id={key.id}>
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
