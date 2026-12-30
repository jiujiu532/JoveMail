import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Copy,
  Download,
  History,
  ListChecks,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  BulkCreateShareLinkFailure,
  BulkDeleteShareLinksResponse,
  PaginatedResponse,
  RevealShareLinksResponse,
  ShareLinkAccessLogDTO,
  ShareLinkDTO,
  ShareLinkSummaryDTO,
  ShareLinksListResponse
} from '../api';
import { api, postJSON } from '../api';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import { notifySuccess, runDeleteRowsEffect } from '../lib/feedback';
import { useCopyState } from '../hooks/useCopyState';
import { useTableSelection } from '../hooks/useTableSelection';
import { useTableUrlState } from '../hooks/useTableUrlState';
import {
  BulkActionDock,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DialogShell,
  EmptyState,
  IconButton,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SearchScopeNotice,
  SelectDropdown
} from '../components/shared';
import type { DataTableColumn } from '../components/shared';
import { Button } from '../components/ui';
import {
  BatchShareResultDialog,
  CreateShareLinkDialog,
  EditShareLinkDialog,
  formatDateTime,
  formatRemoteProviderBadge,
  formatShareAccessSummary,
  isShareLinkActive,
  publicShareURL,
  revealedItemToResultRow,
  shareErrorMessage,
  shareLinkToResultRow,
  shareTargetText,
  type ShareResultRow
} from '../features/share-links';
import '../styles/admin.css';
import '../styles/automation.css';

export { shareErrorMessage };

type ShareResourceTypeFilter = 'all' | 'mailbox' | 'remote_connection';
type ShareStatusFilter = 'all' | 'active' | 'inactive';

const SHARE_RESOURCE_TYPE_OPTIONS: readonly ShareResourceTypeFilter[] = ['all', 'mailbox', 'remote_connection'];
const SHARE_STATUS_OPTIONS: readonly ShareStatusFilter[] = ['all', 'active', 'inactive'];
const DEFAULT_SHARE_FILTERS: { resourceType: ShareResourceTypeFilter; status: ShareStatusFilter } = {
  resourceType: 'all',
  status: 'all'
};

type BatchResultDialogState = {
  mode: 'created' | 'export';
  rows: ShareResultRow[];
  failed?: BulkCreateShareLinkFailure[];
  unrecoverableCount?: number;
};

function buildShareLinksQuery(
  search: string,
  resourceType: ShareResourceTypeFilter,
  status: ShareStatusFilter,
  page: number,
  perPage: number
) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage)
  });
  const trimmed = search.trim();
  if (trimmed) params.set('q', trimmed);
  if (resourceType !== 'all') params.set('resource_type', resourceType);
  if (status !== 'all') params.set('status', status);
  return params.toString();
}

export function ShareLinksPage() {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    search,
    setSearch,
    filters,
    setFilter,
    resetAll,
    clampPage,
    missingSearchKeyword,
    queryScopeDegraded,
    scopeActionsPaused,
    confirmBroadenedScope
  } = useTableUrlState<{ resourceType: ShareResourceTypeFilter; status: ShareStatusFilter }>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_SHARE_FILTERS,
    filterParams: {
      resourceType: 'resource_type',
      status: 'status'
    },
    filterOptions: {
      resourceType: SHARE_RESOURCE_TYPE_OPTIONS,
      status: SHARE_STATUS_OPTIONS
    }
  });

  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [searchDraft, setSearchDraft] = useState(search);
  const resourceTypeFilter = filters.resourceType;
  const statusFilter = filters.status;

  useEffect(() => {
    setSearchDraft(search);
  }, [search]);

  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ShareLinkDTO | null>(null);
  const [logsTarget, setLogsTarget] = useState<ShareLinkDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ShareLinkDTO | null>(null);
  const [oneTimeLink, setOneTimeLink] = useState<ShareLinkDTO | null>(null);
  const [batchResult, setBatchResult] = useState<BatchResultDialogState | null>(null);
  const [dissolveTarget, setDissolveTarget] = useState<HTMLElement | null>(null);
  const [singleDeleteAnimatingId, setSingleDeleteAnimatingId] = useState<number | null>(null);
  const tableBoxRef = useRef<HTMLDivElement | null>(null);

  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [cleanInactiveOpen, setCleanInactiveOpen] = useState(false);

  const [copiedRowId, setCopiedRowId] = useState<number | null>(null);
  const copiedRowTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedRowTimerRef.current !== null) {
        window.clearTimeout(copiedRowTimerRef.current);
      }
    };
  }, []);

  const links = useQuery({
    queryKey: ['share-links', page, pageSize, search, resourceTypeFilter, statusFilter],
    queryFn: ({ signal }) =>
      api<ShareLinksListResponse>(
        `/api/share-links?${buildShareLinksQuery(search, resourceTypeFilter, statusFilter, page, pageSize)}`,
        { signal }
      ),
    retry: false
  });

  useEffect(() => {
    if (links.isSuccess && links.data) {
      clampPage(links.data.total_pages || 1);
    }
  }, [clampPage, links.data, links.isSuccess]);

  const [mountNow] = useState(() => Date.now());
  const nowMs = links.dataUpdatedAt || mountNow;
  const list = useMemo(() => links.data?.items ?? [], [links.data?.items]);
  const totalCount = links.data?.total ?? list.length;

  const pageItemIds = useMemo(() => list.map((item) => item.id), [list]);
  const selectionScopeKey = `${page}|${pageSize}|${search}|${resourceTypeFilter}|${statusFilter}`;
  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: links.isSuccess ? totalCount : null,
    scopeKey: selectionScopeKey,
    loading: links.isLoading,
    error: links.isError,
    scopeActionsPaused,
    onMembersInvalidated: () => {
      toast.info(
        isZh
          ? '当前页分享链接列表已变更，已清空原勾选，请重新确认。'
          : 'Current page share links changed; selection was cleared.'
      );
    }
  });
  const selectedIds = selection.selectedIds;

  // 优先使用后端全量统计，旧响应缺失 summary 时安全回退到当前列表计算
  const summary = useMemo<ShareLinkSummaryDTO>(() => {
    if (links.data?.summary) {
      return links.data.summary;
    }
    let active = 0;
    let totalAccesses = 0;
    let keySet = 0;
    for (const item of list) {
      if (isShareLinkActive(item, nowMs)) active += 1;
      totalAccesses += item.access_count || 0;
      if (item.key_set) keySet += 1;
    }
    return {
      total: links.data?.total ?? list.length,
      active,
      inactive: Math.max(0, list.length - active),
      total_accesses: totalAccesses,
      key_set: keySet
    };
  }, [links.data?.summary, links.data?.total, list, nowMs]);

  const hasActiveFilter =
    Boolean(searchDraft.trim()) ||
    Boolean(search.trim()) ||
    resourceTypeFilter !== 'all' ||
    statusFilter !== 'all' ||
    missingSearchKeyword ||
    queryScopeDegraded;

  const handlePageChange = useCallback((nextPage: number) => {
    selection.clearSelection();
    setPage(nextPage);
  }, [selection, setPage]);

  const handlePageSizeChange = useCallback((nextSize: number) => {
    selection.clearSelection();
    setPageSize(nextSize);
  }, [selection, setPageSize]);

  const submitSearch = useCallback((value: string) => {
    const trimmed = value.trim();
    setSearchDraft(trimmed);
    selection.clearSelection();
    setSearch(trimmed);
  }, [selection, setSearch]);

  const handleResourceTypeChange = useCallback((nextType: ShareResourceTypeFilter) => {
    selection.clearSelection();
    setFilter('resourceType', nextType);
  }, [selection, setFilter]);

  const handleStatusChange = useCallback((nextStatus: ShareStatusFilter) => {
    selection.clearSelection();
    setFilter('status', nextStatus);
  }, [selection, setFilter]);

  const resetFilters = useCallback(() => {
    setSearchDraft('');
    selection.clearSelection();
    resetAll({ keepPageSize: true });
  }, [resetAll, selection]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allVisibleSelected = selection.allPageSelected;
  const someVisibleSelected = selection.somePageSelected;

  const toggleSelectAll = useCallback(() => {
    if (scopeActionsPaused) return;
    selection.toggleAllOnPage();
  }, [scopeActionsPaused, selection]);

  const toggleSelectRow = useCallback((id: number) => {
    if (scopeActionsPaused) return;
    selection.toggleRow(id);
  }, [scopeActionsPaused, selection]);

  const resourceTypeOptions = useMemo(() => [
    { value: 'all', label: text.shareLinks.filterTypeAll },
    { value: 'mailbox', label: text.shareLinks.typeMailbox },
    { value: 'remote_connection', label: text.shareLinks.typeRemote }
  ], [text.shareLinks.filterTypeAll, text.shareLinks.typeMailbox, text.shareLinks.typeRemote]);

  const statusOptions = useMemo(() => [
    { value: 'all', label: text.shareLinks.filterStatusAll },
    { value: 'active', label: text.shareLinks.statusActive },
    { value: 'inactive', label: text.shareLinks.statusInactive }
  ], [text.shareLinks.filterStatusAll, text.shareLinks.statusActive, text.shareLinks.statusInactive]);

  const revealSingle = useMutation({
    mutationFn: (link: ShareLinkDTO) =>
      postJSON<RevealShareLinksResponse>('/api/share-links/reveal', { ids: [link.id] }),
    onSuccess: async (data, link) => {
      const revealed = data?.items?.find((item) => item.id === link.id) ?? data?.items?.[0];
      if (!revealed || !revealed.recoverable) {
        toast.warning(text.shareLinks.unrecoverableCopyHint);
        return;
      }
      const directUrl = publicShareURL({
        access_url: revealed.access_url,
        share_url: revealed.share_url,
        access_key: revealed.access_key
      });
      if (!directUrl) {
        toast.warning(text.shareLinks.unrecoverableCopyHint);
        return;
      }
      const copied = await copy(directUrl, { toastMessage: text.shareLinks.linkCopiedToast });
      if (copied) {
        setCopiedRowId(link.id);
        if (copiedRowTimerRef.current !== null) {
          window.clearTimeout(copiedRowTimerRef.current);
        }
        copiedRowTimerRef.current = window.setTimeout(() => {
          setCopiedRowId((current) => (current === link.id ? null : current));
          copiedRowTimerRef.current = null;
        }, 1800);
      }
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });

  const exportSelected = useMutation({
    mutationFn: (ids: number[]) =>
      postJSON<RevealShareLinksResponse>('/api/share-links/reveal', { ids }),
    onSuccess: (data) => {
      const items = data?.items ?? [];
      const rows = items.map((item) => revealedItemToResultRow(item, text, isZh));
      const recoverableRows = rows.filter((row) => row.recoverable && Boolean(row.directUrl));
      const unrecoverable =
        typeof data?.unrecoverable_count === 'number'
          ? data.unrecoverable_count
          : Math.max(0, rows.length - recoverableRows.length);

      setBatchResult({
        mode: 'export',
        rows,
        unrecoverableCount: unrecoverable
      });
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });

  const bulkDeleteLinks = useMutation({
    mutationFn: (payload: { ids: number[] } | { inactive_only: true }) =>
      postJSON<BulkDeleteShareLinksResponse>('/api/share-links/bulk-delete', payload),
    onSuccess: async (data, variables) => {
      const deleted = data?.deleted ?? 0;
      // 在刷新列表前捕获当前可见待消散行，避免缓存失效后找不到行节点
      const dissolveIds =
        'inactive_only' in variables
          ? list.filter((item) => !isShareLinkActive(item, nowMs)).map((item) => item.id)
          : variables.ids;
      setBulkDeleteOpen(false);
      setCleanInactiveOpen(false);
      selection.clearSelection();
      if (deleted > 0 && dissolveIds.length > 0) {
        await runDeleteRowsEffect(dissolveIds, { scope: tableBoxRef.current });
      }
      queryClient.invalidateQueries({ queryKey: ['share-links'] });
      if ('inactive_only' in variables) {
        notifySuccess(
          isZh ? `已清理 ${deleted} 条失效分享链接` : `Cleaned ${deleted} inactive share link(s)`,
          { burst: false }
        );
      } else {
        notifySuccess(
          isZh ? `已删除 ${deleted} 条分享链接` : `Deleted ${deleted} share link(s)`,
          { burst: false }
        );
      }
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : text.shareLinks.deleteConfirmDesc)
  });

  const deleteLink = useMutation({
    mutationFn: (link: ShareLinkDTO) => api(`/api/share-links/${link.id}`, { method: 'DELETE' })
  });

  const deletingLinkId = deleteLink.isPending
    ? (deleteLink.variables?.id ?? null)
    : singleDeleteAnimatingId;
  const copyingRowId = revealSingle.isPending ? revealSingle.variables?.id : null;
  const bulkActionPending = bulkDeleteLinks.isPending || exportSelected.isPending;

  // 精简为 7 列：勾选 / 分享目标（含备注） / 状态 / 提取码 / 过期时间 / 访问统计 / 操作（固定 4 键）
  const shareLinkColumns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      width: '2.75rem',
      align: 'center',
      hideable: false,
      mobileBadge: true,
      header: (
        <label className="table-select">
          <input
            type="checkbox"
            checked={allVisibleSelected}
            ref={(input) => {
              if (input) input.indeterminate = someVisibleSelected;
            }}
            disabled={list.length === 0 || bulkActionPending || scopeActionsPaused}
            onChange={toggleSelectAll}
            aria-label={isZh ? '全选分享链接' : 'Select all share links'}
          />
        </label>
      )
    },
    { key: 'target', header: text.shareLinks.targetHeader, minWidth: '15rem', mobileTitle: true },
    { key: 'status', header: text.shareLinks.status, align: 'center', width: '6.5rem', hideable: true, mobileBadge: true },
    { key: 'shareKey', header: text.shareLinks.shareKeySet, align: 'center', width: '6.5rem', hideable: true, mobilePriority: 2 },
    { key: 'expires', header: text.shareLinks.expiresAt, width: '10.5rem', hideable: true, mobilePriority: 1 },
    { key: 'accessStats', header: text.shareLinks.accessStats, width: '10.5rem', hideable: true, mobilePriority: 3 },
    { key: 'actions', role: 'actions', header: text.shareLinks.actions, align: 'right', width: '9.5rem', hideable: false }
  ], [allVisibleSelected, bulkActionPending, isZh, list.length, scopeActionsPaused, someVisibleSelected, text, toggleSelectAll]);

  const isFilteredEmpty = hasActiveFilter && summary.total > 0;

  return (
    <div className="console-list-page share-links-page">
      <section className="console-list-shell">
        <header className="console-list-head">
          <div className="console-list-title">
            <h1>{text.shareLinks.title}</h1>
          </div>
        </header>

        <div className="console-list-body">
          {oneTimeLink && <OneTimeLinkCard link={oneTimeLink} onClose={() => setOneTimeLink(null)} />}
          <SearchScopeNotice
            missingSearchKeyword={missingSearchKeyword}
            queryScopeDegraded={queryScopeDegraded}
            onConfirmBroadenedScope={confirmBroadenedScope}
          />

          <div
            className="console-list-toolbar is-quadrant"
            role="toolbar"
            aria-label={isZh ? '分享链接筛选与操作工具栏' : 'Share links toolbar'}
          >
            {/* Row 1：左搜索（邮箱/备注/链接标识）+ 类型/状态下拉 + 重置 | 右 清理已失效 + 创建分享 */}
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
                    placeholder={text.shareLinks.searchPlaceholder}
                    aria-label={text.shareLinks.searchAria}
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
                  className={`console-toolbar-select${resourceTypeFilter !== 'all' ? ' is-active' : ''}`}
                  value={resourceTypeFilter}
                  options={resourceTypeOptions}
                  onChange={(next) => handleResourceTypeChange(next as ShareResourceTypeFilter)}
                  ariaLabel={text.shareLinks.filterTypeAria}
                />
                <SelectDropdown
                  size="sm"
                  className={`console-toolbar-select${statusFilter !== 'all' ? ' is-active' : ''}`}
                  value={statusFilter}
                  options={statusOptions}
                  onChange={(next) => handleStatusChange(next as ShareStatusFilter)}
                  ariaLabel={text.shareLinks.filterStatusAria}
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
                  <Button
                    type="button"
                    variant="danger-soft"
                    size="sm"
                    leadingIcon={<Trash2 size={14} />}
                    disabled={summary.inactive <= 0 || bulkDeleteLinks.isPending || scopeActionsPaused}
                    onClick={() => setCleanInactiveOpen(true)}
                  >
                    {summary.inactive > 0
                      ? `${text.shareLinks.cleanInactive} (${summary.inactive})`
                      : text.shareLinks.cleanInactive}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    leadingIcon={<Plus size={15} />}
                    onClick={() => setCreateOpen(true)}
                  >
                    {text.shareLinks.createButton}
                  </Button>
                </div>
              </div>
            </div>

            {/* Row 2：左只读竖条统计胶囊 + 匹配计数 | 右视图列显隐 + 刷新 */}
            <div className="external-toolbar-row-secondary">
              <div className="external-stat-pills" aria-label={text.shareLinks.statsAria}>
                <span className="external-stat-pill">
                  <span className="external-stat-bar is-neutral" aria-hidden="true" />
                  <span>{text.shareLinks.statAll}</span>
                  <strong className="external-stat-value">
                    {links.isLoading || links.isError ? '—' : summary.total}
                  </strong>
                </span>
                <span className="external-stat-pill">
                  <span className="external-stat-bar is-good" aria-hidden="true" />
                  <span>{text.shareLinks.statActive}</span>
                  <strong className="external-stat-value">
                    {links.isLoading || links.isError ? '—' : summary.active}
                  </strong>
                </span>
                <span className="external-stat-pill">
                  <span className="external-stat-bar is-warn" aria-hidden="true" />
                  <span>{text.shareLinks.statInactive}</span>
                  <strong className="external-stat-value">
                    {links.isLoading || links.isError ? '—' : summary.inactive}
                  </strong>
                </span>
                <span className="external-stat-pill">
                  <span className="external-stat-bar is-neutral" aria-hidden="true" />
                  <span>{text.shareLinks.statAccesses}</span>
                  <strong className="external-stat-value">
                    {links.isLoading || links.isError ? '—' : summary.total_accesses}
                  </strong>
                </span>
                {hasActiveFilter && !links.isLoading && !links.isError ? (
                  <span className="external-toolbar-match-meta">
                    {isZh
                      ? `已匹配 ${totalCount} / ${summary.total}`
                      : `Matched ${totalCount} / ${summary.total}`}
                  </span>
                ) : null}
              </div>

              <div className="external-toolbar-maint">
                <DataTableViewOptions
                  size="sm"
                  columns={shareLinkColumns}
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
                  onClick={() => void links.refetch()}
                  disabled={links.isFetching}
                  className={links.isFetching ? 'is-pending' : ''}
                >
                  <RefreshCw size={14} />
                </IconButton>
              </div>
            </div>
          </div>

          <div className="console-list-table-box" ref={tableBoxRef}>
            {links.isError ? (
              <EmptyState label={links.error.message} tone="error" />
            ) : (
              <DataTable
                ariaLabel={text.shareLinks.title}
                columns={shareLinkColumns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                hiddenLabel={text.common.noColumnsSelected}
                showAllColumnsLabel={text.common.showAllColumns}
                emptyLabel={
                  isFilteredEmpty
                    ? (isZh ? '没有匹配的分享链接' : 'No matching share links')
                    : text.shareLinks.empty
                }
                emptyDescription={
                  isFilteredEmpty
                    ? (isZh ? '尝试调整搜索关键词、资源类型或状态筛选条件。' : 'Try adjusting your search term, resource type, or status filters.')
                    : text.shareLinks.desc
                }
                emptyIcon={isFilteredEmpty ? <Search size={18} strokeWidth={1.65} /> : <Share2 size={18} strokeWidth={1.65} />}
                emptyTone={isFilteredEmpty ? 'neutral' : 'accent'}
                emptyAction={
                  isFilteredEmpty ? (
                    <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                      {text.common.reset}
                    </Button>
                  ) : undefined
                }
                loading={links.isLoading}
                loadingLabel={text.common.loading}
                rows={list.map((link) => {
                  const canCopy = Boolean(link.can_copy);
                  const isCopying = copyingRowId === link.id;
                  const isCopied = copiedRowId === link.id;
                  const isRowDeleting = deletingLinkId === link.id;
                  const rowActionsDisabled = isRowDeleting || bulkActionPending;
                  const copyTitle = canCopy ? text.shareLinks.copyLink : text.shareLinks.copyDisabledLegacy;
                  return {
                    key: link.id,
                    selected: selectedIdSet.has(link.id),
                    cells: [
                      <label className="table-select">
                        <input
                          type="checkbox"
                          checked={selectedIdSet.has(link.id)}
                          disabled={rowActionsDisabled || scopeActionsPaused}
                          onChange={() => toggleSelectRow(link.id)}
                          aria-label={`${isZh ? '选择分享链接' : 'Select share link'} ${link.token_prefix}`}
                        />
                      </label>,
                      shareTargetCell(link, text, isZh),
                      shareStatusPill(link, text, nowMs),
                      link.key_set ? (
                        <span className="status-pill status-ok">{text.shareLinks.keyEnabled}</span>
                      ) : (
                        <span className="badge">{text.shareLinks.keyNone}</span>
                      ),
                      formatDateTime(link.expires_at, text.shareLinks.noExpiry),
                      {
                        content: (
                          <span className="share-access-stats">
                            {formatShareAccessSummary(link.access_count, link.last_accessed_at, text)}
                          </span>
                        ),
                        title: link.last_accessed_at ? formatDateTime(link.last_accessed_at, '-') : undefined
                      },
                      <div className="table-actions" data-share-link-id={link.id}>
                        <IconButton
                          title={copyTitle}
                          ariaLabel={copyTitle}
                          disabled={!canCopy || isCopying || rowActionsDisabled}
                          onClick={() => revealSingle.mutate(link)}
                        >
                          {isCopying ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : isCopied ? (
                            <Check size={14} />
                          ) : (
                            <Copy size={14} />
                          )}
                        </IconButton>
                        <IconButton
                          title={text.shareLinks.editLink}
                          ariaLabel={text.shareLinks.editLink}
                          disabled={rowActionsDisabled}
                          onClick={() => setEditTarget(link)}
                        >
                          <Pencil size={14} />
                        </IconButton>
                        <IconButton
                          title={text.shareLinks.accessRecords}
                          ariaLabel={text.shareLinks.accessRecords}
                          disabled={rowActionsDisabled}
                          onClick={() => setLogsTarget(link)}
                        >
                          <ListChecks size={14} />
                        </IconButton>
                        <IconButton
                          title={text.shareLinks.deleteLink}
                          ariaLabel={text.shareLinks.deleteLink}
                          onClick={(event) => {
                            const row = (event.currentTarget as HTMLElement).closest('tr, .data-table-mobile-card') as HTMLElement | null;
                            setDissolveTarget(row);
                            setDeleteTarget(link);
                          }}
                          disabled={rowActionsDisabled}
                        >
                          {isRowDeleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                        </IconButton>
                      </div>
                    ]
                  };
                })}
              />
            )}
          </div>
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={links.data?.page || page}
            totalPages={links.data?.total_pages || 1}
            totalItems={links.isLoading || links.isError ? undefined : (links.data?.total ?? totalCount)}
            disabled={links.isError}
            onPageChange={handlePageChange}
            rowsPerPage={pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={handlePageSizeChange}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </section>

      {createOpen && (
        <CreateShareLinkDialog
          onClose={() => setCreateOpen(false)}
          onCreatedSingle={(link) => {
            setOneTimeLink(link);
            setCreateOpen(false);
            queryClient.invalidateQueries({ queryKey: ['share-links'] });
          }}
          onCreatedBatch={(result) => {
            setCreateOpen(false);
            queryClient.invalidateQueries({ queryKey: ['share-links'] });
            setBatchResult({
              mode: 'created',
              rows: (result.items ?? []).map((item) => shareLinkToResultRow(item, text, isZh)),
              failed: result.failed ?? []
            });
          }}
        />
      )}

      {editTarget && (
        <EditShareLinkDialog
          link={editTarget}
          onClose={() => setEditTarget(null)}
          onUpdated={(updated, rotatedToken) => {
            setEditTarget(null);
            queryClient.invalidateQueries({ queryKey: ['share-links'] });
            if (rotatedToken || updated.access_key || updated.share_url || updated.access_url) {
              setOneTimeLink(updated);
            }
          }}
        />
      )}

      {batchResult && (
        <BatchShareResultDialog
          mode={batchResult.mode}
          rows={batchResult.rows}
          failed={batchResult.failed}
          unrecoverableCount={batchResult.unrecoverableCount}
          onClose={() => setBatchResult(null)}
        />
      )}

      {logsTarget && <ShareAccessLogsModal link={logsTarget} onClose={() => setLogsTarget(null)} />}

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={text.shareLinks.deleteLink}
        description={text.shareLinks.deleteConfirmDesc}
        danger
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        confirmLoading={deleteLink.isPending}
        onConfirm={async () => {
          const target = deleteTarget;
          const targetEl = dissolveTarget;
          if (!target || deleteLink.isPending || singleDeleteAnimatingId !== null) return;
          try {
            await deleteLink.mutateAsync(target);
          } catch (error) {
            toast.error(error instanceof Error ? error.message : text.shareLinks.deleteConfirmDesc);
            return;
          }
          setDeleteTarget(null);
          setDissolveTarget(null);
          selection.clearSelection();
          setSingleDeleteAnimatingId(target.id);
          try {
            await runDeleteRowsEffect([target.id], {
              singleTarget: targetEl,
              scope: tableBoxRef.current
            });
            queryClient.invalidateQueries({ queryKey: ['share-links'] });
            notifySuccess(text.shareLinks.deletedToast, { burst: false });
          } finally {
            setSingleDeleteAnimatingId(null);
          }
        }}
        onCancel={() => {
          setDeleteTarget(null);
          setDissolveTarget(null);
        }}
      />

      <BulkActionDock
        count={selectedIds.length}
        onClear={selection.clearSelection}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={bulkActionPending || scopeActionsPaused}
        clearDisabled={bulkActionPending}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={bulkActionPending || scopeActionsPaused}
          onClick={() => exportSelected.mutate(selectedIds)}
        >
          {exportSelected.isPending
            ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            : <Download size={13} aria-hidden="true" />}
          <span>{text.shareLinks.bulkExport}</span>
        </button>
        <span className="bulk-dock-sep" aria-hidden="true" />
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          disabled={bulkActionPending || scopeActionsPaused}
          onClick={() => setBulkDeleteOpen(true)}
        >
          {bulkDeleteLinks.isPending
            ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            : <Trash2 size={13} aria-hidden="true" />}
          <span>{`${text.shareLinks.bulkDelete} (${selectedIds.length})`}</span>
        </button>
      </BulkActionDock>

      <ConfirmModal
        open={bulkDeleteOpen}
        title={isZh ? `删除 ${selectedIds.length} 条分享链接` : `Delete ${selectedIds.length} share link(s)`}
        description={text.shareLinks.deleteConfirmDesc}
        danger
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        confirmDisabled={selectedIds.length === 0 || scopeActionsPaused}
        confirmLoading={bulkDeleteLinks.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          bulkDeleteLinks.mutate({ ids: selectedIds });
        }}
        onCancel={() => setBulkDeleteOpen(false)}
      />

      <ConfirmModal
        open={cleanInactiveOpen}
        title={text.shareLinks.cleanInactiveTitle}
        description={text.shareLinks.cleanInactiveDesc}
        danger
        confirmText={text.shareLinks.cleanInactive}
        cancelText={text.common.cancel}
        confirmDisabled={scopeActionsPaused}
        confirmLoading={bulkDeleteLinks.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          bulkDeleteLinks.mutate({ inactive_only: true });
        }}
        onCancel={() => setCleanInactiveOpen(false)}
      />
    </div>
  );
}

/** 创建或换新分享链接后的回执卡：兼容有提取码（直达链接 + 短提取码）与免提取码（仅直达链接）两种形态。 */
export function OneTimeLinkCard({ link, onClose }: { link: ShareLinkDTO; onClose?: () => void }) {
  const text = useText();
  const [copiedLink, markCopiedLink] = useCopyState();
  const [copiedKey, markCopiedKey] = useCopyState();
  const shareURL = useMemo(() => publicShareURL(link), [link]);
  const accessKey = (link.access_key || '').trim();

  if (!shareURL && !accessKey) return null;

  // 仅变更/重置提取码回执（无新分享网址）
  if (!shareURL && accessKey) {
    return (
      <div className="one-time-secret-card" role="status" aria-live="polite">
        <div className="min-w-0">
          <strong>{text.shareLinks.oneTimeKeyTitle}</strong>
          <p>{text.shareLinks.oneTimeKeyHint}</p>
          <code>{accessKey}</code>
        </div>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            copy(accessKey);
            markCopiedKey();
          }}
        >
          {copiedKey ? <Check size={16} /> : <Copy size={16} />}
          {copiedKey ? text.common.copied : text.shareLinks.copyAccessKey}
        </button>
        {onClose && (
          <IconButton title={text.common.close} onClick={onClose}>
            <X size={14} />
          </IconButton>
        )}
      </div>
    );
  }

  const isNoKey = !accessKey && link.key_set !== true;

  return (
    <div className="one-time-secret-card one-time-share-card" role="status" aria-live="polite">
      <div className="one-time-share-card-header">
        <div className="min-w-0">
          <strong>{isNoKey ? text.shareLinks.oneTimeTitleNoKey : text.shareLinks.oneTimeTitle}</strong>
          <p>{isNoKey ? text.shareLinks.oneTimeHintNoKey : text.shareLinks.oneTimeHint}</p>
        </div>
        {onClose && (
          <IconButton title={text.common.close} onClick={onClose}>
            <X size={14} />
          </IconButton>
        )}
      </div>
      <div className="one-time-share-row">
        <span className="one-time-share-label">
          {isNoKey ? text.shareLinks.oneTimeNoKeyLinkLabel : text.shareLinks.oneTimeDirectLinkLabel}
        </span>
        <code>{shareURL}</code>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            copy(shareURL);
            markCopiedLink();
          }}
        >
          {copiedLink ? <Check size={15} /> : <Copy size={15} />}
          {copiedLink ? text.common.copied : text.shareLinks.copyLink}
        </button>
      </div>
      {accessKey ? (
        <div className="one-time-share-row is-compact">
          <span className="one-time-share-label">{text.shareLinks.shareKeySet}</span>
          <code>{accessKey}</code>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              copy(accessKey);
              markCopiedKey();
            }}
          >
            {copiedKey ? <Check size={14} /> : <Copy size={14} />}
            {copiedKey ? text.common.copied : text.shareLinks.copyAccessKey}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ShareAccessLogsModal({ link, onClose }: { link: ShareLinkDTO; onClose: () => void }) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [page, setPage] = useState(1);
  const logs = useQuery({
    queryKey: ['share-link-access-logs', link.id, page],
    queryFn: ({ signal }) =>
      api<PaginatedResponse<ShareLinkAccessLogDTO>>(
        `/api/share-links/${link.id}/access-logs?page=${page}&per_page=20`,
        { signal }
      ),
    retry: false
  });
  return (
    <DialogShell
      className="modal-panel automation-log-modal"
      titleId="share-access-logs-title"
      descriptionId="share-access-logs-desc"
      onClose={onClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="share-access-logs-title">{text.shareLinks.accessLogsTitle}</h2>
          <p id="share-access-logs-desc">{shareTargetText(link, text, isZh)}</p>
        </div>
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="automation-modal-body">
        <DataTable
          ariaLabel={text.shareLinks.accessLogsTitle}
          density="compact"
          loading={logs.isLoading}
          loadingLabel={text.common.loading}
          columns={[
            { key: 'time', header: text.shareLinks.created, width: '9rem' },
            { key: 'success', header: text.shareLinks.status, align: 'center', width: '6rem' },
            { key: 'ip', header: text.shareLinks.ip, minWidth: '8rem' },
            { key: 'reason', header: text.shareLinks.reason, minWidth: '9rem' },
            { key: 'ua', header: text.shareLinks.userAgent, minWidth: '16rem' }
          ]}
          emptyLabel={text.shareLinks.noLogs}
          emptyTone="neutral"
          emptyIcon={<History size={18} strokeWidth={1.65} />}
          rows={(logs.data?.items || []).map((log) => ({
            key: log.id,
            cells: [
              relativeTime(log.created_at),
              log.success
                ? <span className="status-pill status-ok">{text.shareLinks.success}</span>
                : <span className="status-pill status-bad">{text.shareLinks.failure}</span>,
              log.ip || '-',
              log.failure_reason || '-',
              { content: <span className="automation-muted-cell">{log.user_agent || '-'}</span>, title: log.user_agent || undefined }
            ]
          }))}
        />
        <PaginationControls page={logs.data?.page || page} totalPages={logs.data?.total_pages || 1} totalItems={logs.data?.total} onPageChange={setPage} />
      </div>
    </DialogShell>
  );
}

function shareStatusPill(link: ShareLinkDTO, text: ReturnType<typeof useText>, nowMs: number) {
  if (link.revoked_at) return <span className="status-pill status-bad">{text.shareLinks.statusDisabled}</span>;
  if (link.expires_at && new Date(link.expires_at).getTime() <= nowMs) {
    return <span className="status-pill status-warn">{text.shareLinks.expired}</span>;
  }
  return <span className="status-pill status-ok">{text.shareLinks.statusActive}</span>;
}

function shareTargetCell(link: ShareLinkDTO, text: ReturnType<typeof useText>, isZh: boolean) {
  const email = shareTargetText(link, text, isZh);
  const note = (link.note || '').trim();

  if (link.resource_type === 'remote_connection') {
    const providerLabel = formatRemoteProviderBadge(link.remote_connection?.provider_kind, isZh);
    const displayName =
      link.remote_connection?.display_name && link.remote_connection.display_name !== email
        ? link.remote_connection.display_name
        : '';
    return (
      <div className="admin-domain-cell share-target-cell">
        <b title={email}>{email}</b>
        <small className="inline-flex items-center gap-1.5">
          <span className="badge strong">{providerLabel}</span>
          {displayName ? <span>{displayName}</span> : null}
        </small>
        {note ? (
          <span className="share-target-note" title={note}>{note}</span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="admin-domain-cell share-target-cell">
      <b title={email}>{email}</b>
      <small className="inline-flex items-center gap-1.5">
        <span className="badge">{text.shareLinks.typeMailbox}</span>
      </small>
      {note ? (
        <span className="share-target-note" title={note}>{note}</span>
      ) : null}
    </div>
  );
}
