import { useCallback, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, Loader2, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { DataTable, DataTableToolbar, DataTableViewOptions, IconButton, QuotaThermometer, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableSortState, SegmentedTabItem } from '../../../components/shared';
import { Switch } from '../../../components/ui';
import { copy } from '../../../lib/clipboard';
import { formatAPIKeyExpiry, relativeTime } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { cn } from '../../../lib/utils';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { apiKeysQueryKey, revealApiKey, setApiKeyEnabled } from '../queries';
import type { APIKey } from '../types';

type ApiKeyStatusFilter = 'all' | 'enabled' | 'disabled';

type ApiKeysTableProps = {
  keys: APIKey[];
  isLoading: boolean;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  onCreateClick?: () => void;
  createButtonRef?: RefObject<HTMLButtonElement | null>;
  selectedKeyIds: number[];
  onSelectedKeyIdsChange: Dispatch<SetStateAction<number[]>>;
  deletePending: boolean;
  deletingKeyIds?: number[];
  onRequestDelete: (targets: APIKey[], targetElement: HTMLElement | null) => void;
};

export function ApiKeysTable({
  keys,
  isLoading,
  isRefreshing = false,
  onRefresh,
  onCreateClick,
  createButtonRef,
  selectedKeyIds,
  onSelectedKeyIdsChange,
  deletePending,
  deletingKeyIds = [],
  onRequestDelete
}: ApiKeysTableProps) {
  const queryClient = useQueryClient();
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [copyingKeyId, setCopyingKeyId] = useState<number | null>(null);
  const [togglingKeyIds, setTogglingKeyIds] = useState<number[]>([]);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [sortState, setSortState] = useState<DataTableSortState | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<ApiKeyStatusFilter>('all');
  const feedbackOriginRef = useRef<HTMLElement | null>(null);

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
  const togglingKeyIdSet = useMemo(() => new Set(togglingKeyIds), [togglingKeyIds]);
  const allKeysSelected = filteredKeys.length > 0 && selectedVisibleCount === filteredKeys.length;
  const someKeysSelected = selectedVisibleCount > 0 && !allKeysSelected;
  const toggleKey = useMutation({
    mutationFn: (key: APIKey) => setApiKeyEnabled(key, !key.enabled),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: apiKeysQueryKey });
      notifySuccess(text.toast.apiKeyUpdated, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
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

  const handleToggleKey = (key: APIKey, origin: HTMLElement | null) => {
    if (togglingKeyIdSet.has(key.id)) return;
    feedbackOriginRef.current = origin;
    setTogglingKeyIds((current) => current.includes(key.id) ? current : [...current, key.id]);
    toggleKey.mutate(key, {
      onSettled: () => {
        setTogglingKeyIds((current) => current.filter((id) => id !== key.id));
      }
    });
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
      width: '5.5rem',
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
          <span style={{ fontSize: '0.68rem', marginLeft: '0.25rem' }}>{text.apiKeys.selectAll}</span>
        </label>
      )
    },
    { key: 'name', header: text.apiKeys.name, minWidth: '9rem', sortable: true, sortLabel: String(text.apiKeys.name), mobileTitle: true },
    { key: 'key', header: text.apiKeys.key, minWidth: '13rem', mobileSubtitle: true },
    { key: 'enabled', header: text.apiKeys.enabled, align: 'center', width: '6rem', sortable: true, sortLabel: String(text.apiKeys.enabled), mobileBadge: true },
    { key: 'today', header: text.apiKeys.today, align: 'center', width: '8rem', sortable: true, sortLabel: String(text.apiKeys.today), mobilePriority: 1 },
    { key: 'total', header: text.apiKeys.total, align: 'center', width: '8rem', sortable: true, sortLabel: String(text.apiKeys.total), mobilePriority: 2 },
    { key: 'expires', header: text.apiKeys.expires, width: '8rem', sortable: true, sortLabel: String(text.apiKeys.expires), mobilePriority: 3 },
    { key: 'created', header: text.common.createdAt, width: '8rem', sortable: true, sortLabel: String(text.common.createdAt), mobilePriority: 4 },
    { key: 'last-used', header: text.apiKeys.lastUsed, width: '8rem', sortable: true, sortLabel: String(text.apiKeys.lastUsed), mobilePriority: 5 },
    { key: 'actions', role: 'actions', header: text.apiKeys.actions, align: 'right', width: '5rem', hideable: false }
  ], [allKeysSelected, deletePending, filteredKeys.length, someKeysSelected, text, toggleSelectAllKeys]);
  const sortedKeys = useMemo(
    () => sortApiKeys(filteredKeys, sortState),
    [filteredKeys, sortState]
  );

  const isTrulyEmpty = !isLoading && keys.length === 0;

  const emptyContent = hasActiveFilter && keys.length > 0 ? (
    <div className="table-rich-empty">
      <span className="table-rich-empty-icon" aria-hidden="true">
        <Search size={20} />
      </span>
      <p className="table-rich-empty-title">
        {isZh ? '没有匹配的 API 密钥' : 'No matching API keys'}
      </p>
      <p className="table-rich-empty-desc">
        {isZh
          ? '尝试清空搜索关键词或切换到「全部」状态查看已有密钥。'
          : 'Try clearing your search term or switching back to All to inspect existing keys.'}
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
        <KeyRound size={20} />
      </span>
      <p className="table-rich-empty-title">{text.apiKeys.empty}</p>
      <p className="table-rich-empty-desc">{text.apiKeys.quotaHint}</p>
      {onCreateClick ? (
        <div className="table-rich-empty-actions">
          <button
            type="button"
            ref={isTrulyEmpty ? createButtonRef : undefined}
            data-onboarding-target={isTrulyEmpty ? 'create-api-key' : undefined}
            className="btn-primary"
            onClick={onCreateClick}
          >
            <KeyRound size={15} />
            {text.apiKeys.createButton}
          </button>
        </div>
      ) : null}
    </div>
  );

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
              placeholder={isZh ? '搜索密钥名称或前缀...' : 'Search key name or prefix...'}
              aria-label={isZh ? '搜索密钥名称或前缀' : 'Search key name or prefix'}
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
            ariaLabel={isZh ? '按状态筛选 API 密钥' : 'Filter API keys by status'}
          />
        )}
        state={hasActiveFilter ? (
          <span className="table-toolbar-result-pill">
            {filteredKeys.length} / {keys.length}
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
      ariaLabel={text.apiKeys.title}
      columns={columns}
      hiddenColumnKeys={hiddenColumnKeys}
      onHiddenColumnKeysChange={setHiddenColumnKeys}
      sortState={sortState}
      onSortChange={setSortState}
      hiddenLabel={text.common.noColumnsSelected}
      showAllColumnsLabel={text.common.showAllColumns}
      emptyLabel={emptyContent}
      loading={isLoading}
      loadingLabel={text.common.loading}
      rows={sortedKeys.map((key) => {
        const maskedKey = maskAPIKey(key.key_prefix);
        const keyDeleting = deletingKeyIdSet.has(key.id);
        const keyToggling = togglingKeyIdSet.has(key.id);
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
              onClick={(event) => {
                feedbackOriginRef.current = event.currentTarget;
              }}
              onCheckedChange={() => handleToggleKey(key, feedbackOriginRef.current)}
              disabled={keyToggling || keyDeleting}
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
