import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History, Link2, ListChecks, Loader2, RefreshCw, Search, SearchX, ShieldOff, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import type { AdminShareLinkDTO, PaginatedResponse, ShareLinkAccessLogDTO } from '../../../api';
import { api, postJSON } from '../../../api';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { runDeleteRowsEffect } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { BulkActionDock, ConfirmModal, DataTable, DataTableViewOptions, DialogShell, IconButton, InfoTip, PaginationControls, SearchScopeNotice, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';

const ADMIN_SHARE_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const ADMIN_SHARE_STATUS_OPTIONS = ['all', 'active', 'revoked', 'expired'] as const;

type AdminShareFilters = {
  status: (typeof ADMIN_SHARE_STATUS_OPTIONS)[number];
};

type AdminShareLinkWithRemote = AdminShareLinkDTO & {
  remote_connection_id?: number;
  remote_connection_address?: string;
  remote_connection?: {
    id?: number;
    address?: string;
    provider_kind?: string;
    display_name?: string;
  };
};

const DEFAULT_ADMIN_SHARE_FILTERS: AdminShareFilters = {
  status: 'all'
};

export function AdminShareLinksPage() {
  const text = useText();
  return (
    <AdminPageFrame title={text.page['admin-share-links']}>
      <AdminShareLinksPanel />
    </AdminPageFrame>
  );
}

export function AdminShareLinksPanel() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const tableBoxRef = useRef<HTMLDivElement | null>(null);
  const deleteRowRef = useRef<HTMLElement | null>(null);
  const [logsTarget, setLogsTarget] = useState<AdminShareLinkWithRemote | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AdminShareLinkWithRemote | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminShareLinkWithRemote | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [bulkRevokeOpen, setBulkRevokeOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const shareUrlState = useTableUrlState<AdminShareFilters>({
    defaultPageSize: 10,
    defaultSearch: '',
    defaultFilters: DEFAULT_ADMIN_SHARE_FILTERS,
    pageParam: 'sharePage',
    pageSizeParam: 'sharePageSize',
    searchParam: 'shareSearch',
    filterParams: { status: 'shareStatus' },
    filterOptions: { status: ADMIN_SHARE_STATUS_OPTIONS },
    pageSizeOptions: ADMIN_SHARE_PAGE_SIZE_OPTIONS
  });
  const { page, pageSize, search, filters, setSearch: setShareSearch, setFilters: setShareFilters } = shareUrlState;
  const hasActiveShareFilters = filters.status !== DEFAULT_ADMIN_SHARE_FILTERS.status;
  const hasActiveShareQuery = Boolean(search.trim()) || hasActiveShareFilters;
  const [pendingFilterReset, setPendingFilterReset] = useState(false);

  // useTableUrlState 的 setSearch / setFilters 各自基于当前渲染闭包写回全量状态，双条件同时清空需分步提交
  useEffect(() => {
    if (!pendingFilterReset) return;
    setPendingFilterReset(false);
    setShareFilters(DEFAULT_ADMIN_SHARE_FILTERS, 'replace');
  }, [pendingFilterReset, setShareFilters]);

  const resetShareQuery = () => {
    const hasSearch = Boolean(search.trim());
    if (hasSearch && hasActiveShareFilters) {
      setShareSearch('', 'replace');
      setPendingFilterReset(true);
    } else if (hasSearch) {
      setShareSearch('', 'replace');
    } else if (hasActiveShareFilters) {
      setShareFilters(DEFAULT_ADMIN_SHARE_FILTERS, 'replace');
    }
  };
  const links = useQuery({
    queryKey: queryKeys.admin.shareLinks(page, pageSize, search, filters),
    queryFn: () => api<PaginatedResponse<AdminShareLinkWithRemote>>(`/api/admin/share-links?${buildAdminShareLinksQuery(search, filters, page, pageSize)}`),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000
  });
  const [mountNow] = useState(() => Date.now());
  const nowMs = links.dataUpdatedAt || mountNow;
  const list = useMemo(() => links.data?.items || [], [links.data?.items]);
  const shareStats = useMemo(() => {
    let active = 0;
    let revoked = 0;
    let expired = 0;
    for (const item of list) {
      if (item.revoked_at) {
        revoked += 1;
        continue;
      }
      const expiresAtMs = item.expires_at ? Date.parse(item.expires_at) : Number.NaN;
      if (!Number.isNaN(expiresAtMs) && expiresAtMs <= nowMs) {
        expired += 1;
      } else {
        active += 1;
      }
    }
    return {
      total: links.data?.total ?? list.length,
      active,
      revoked,
      expired
    };
  }, [links.data?.total, list, nowMs]);

  // 当前页列表变化时自动清理不再存在的勾选 ID
  useEffect(() => {
    const validIds = new Set(list.map((link) => link.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [list]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedLinks = useMemo(
    () => list.filter((link) => selectedIdSet.has(link.id)),
    [list, selectedIdSet]
  );
  const selectedRevocableLinks = useMemo(
    () => selectedLinks.filter((link) => !link.revoked_at),
    [selectedLinks]
  );
  const allVisibleSelected = list.length > 0 && selectedLinks.length === list.length;
  const someVisibleSelected = selectedLinks.length > 0 && !allVisibleSelected;

  const bulkRevoke = useMutation({
    mutationFn: async (targets: AdminShareLinkWithRemote[]) => {
      let revoked = 0;
      let failed = 0;
      for (const link of targets) {
        try {
          await postJSON<AdminShareLinkDTO>(`/api/admin/share-links/${link.id}/revoke`, {});
          revoked += 1;
        } catch {
          failed += 1;
        }
      }
      return { revoked, failed };
    },
    onSuccess: ({ revoked, failed }) => {
      setBulkRevokeOpen(false);
      setSelectedIds([]);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      if (failed === 0) {
        toast.success(isZh ? `已吊销 ${revoked} 条分享链接` : `Revoked ${revoked} share link(s)`);
      } else if (revoked > 0) {
        toast.warning(isZh ? `已吊销 ${revoked} 条分享链接，${failed} 条失败` : `Revoked ${revoked} share link(s), ${failed} failed`);
      } else {
        toast.error(isZh ? `${failed} 条分享链接吊销失败` : `Failed to revoke ${failed} share link(s)`);
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.shareLinks.revoke);
    }
  });

  const bulkDelete = useMutation({
    mutationFn: async (targets: AdminShareLinkWithRemote[]) => {
      const deletedIds: number[] = [];
      let failed = 0;
      for (const link of targets) {
        try {
          await api(`/api/admin/share-links/${link.id}`, { method: 'DELETE' });
          deletedIds.push(link.id);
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
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      if (failed === 0) {
        toast.success(isZh ? `已删除 ${deleted} 条分享链接` : `Deleted ${deleted} share link(s)`);
      } else if (deleted > 0) {
        toast.warning(isZh ? `已删除 ${deleted} 条分享链接，${failed} 条失败` : `Deleted ${deleted} share link(s), ${failed} failed`);
      } else {
        toast.error(isZh ? `${failed} 条分享链接删除失败` : `Failed to delete ${failed} share link(s)`);
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.shareLinks.deleteLink);
    }
  });

  const isBulkBusy = bulkRevoke.isPending || bulkDelete.isPending;

  const scopeActionsPaused = shareUrlState.scopeActionsPaused;
  const isBulkDisabled = isBulkBusy || scopeActionsPaused;

  const toggleSelectAll = useCallback(() => {
    if (scopeActionsPaused) return;
    if (allVisibleSelected) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds(list.map((link) => link.id));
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
            aria-label={isZh ? '全选本页分享链接' : 'Select all share links on this page'}
          />
        </label>
      )
    },
    { key: 'mailbox', header: text.admin.shareLinks.colMailbox, minWidth: '10.5rem', hideable: false, mobileTitle: true },
    { key: 'owner', header: text.admin.shareLinks.colOwner, minWidth: '9.5rem', mobileSubtitle: true },
    { key: 'token', header: text.shareLinks.tokenPrefix, minWidth: '8.5rem', hideable: true },
    { key: 'status', header: text.shareLinks.status, align: 'center', width: '5.5rem', mobileBadge: true },
    { key: 'shareKey', header: text.shareLinks.shareKeySet, align: 'center', width: '5.5rem', hideable: true, mobilePriority: 2 },
    { key: 'expires', header: text.shareLinks.expiresAt, width: '8.5rem', mobilePriority: 1 },
    { key: 'accesses', header: text.shareLinks.accesses, align: 'right', width: '4.8rem', mobilePriority: 3 },
    { key: 'last', header: text.shareLinks.lastAccessed, width: '6.5rem', mobilePriority: 4 },
    { key: 'actions', role: 'actions', header: text.shareLinks.actions, align: 'right', width: '7.2rem', hideable: false }
  ], [allVisibleSelected, isBulkDisabled, isZh, list.length, someVisibleSelected, text, toggleSelectAll]);

  const revoke = useMutation({
    mutationFn: (link: AdminShareLinkDTO) => postJSON<AdminShareLinkDTO>(`/api/admin/share-links/${link.id}/revoke`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      setRevokeTarget(null);
      toast.success(text.admin.shareLinks.revokedToast);
    },
    onError: (error) => {
      toast.error(error.message);
    }
  });
  const deleteLink = useMutation({
    mutationFn: (link: AdminShareLinkDTO) => api(`/api/admin/share-links/${link.id}`, { method: 'DELETE' }),
    onSuccess: async (_, link) => {
      const targetRow = deleteRowRef.current;
      deleteRowRef.current = null;
      setDeleteTarget(null);
      setSelectedIds((prev) => prev.filter((id) => id !== link.id));
      await runDeleteRowsEffect([link.id], {
        singleTarget: targetRow,
        scope: tableBoxRef.current
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      toast.success(text.admin.shareLinks.deletedToast);
    },
    onError: (error) => {
      toast.error(error.message);
    }
  });

  const revokingLinkId = revoke.isPending ? revoke.variables?.id : null;
  const deletingLinkId = deleteLink.isPending ? deleteLink.variables?.id : null;

  return (
    <>
      <div className="admin-ledger-stack" id="admin-share-links">
        <SearchScopeNotice
          missingSearchKeyword={shareUrlState.missingSearchKeyword}
          queryScopeDegraded={shareUrlState.queryScopeDegraded}
          onConfirmBroadenedScope={shareUrlState.confirmBroadenedScope}
        />
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.admin.shareLinks.title}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <label className="table-toolbar-search console-list-toolbar-search" aria-label={text.admin.shareLinks.search}>
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={search}
                  onChange={(event) => shareUrlState.setSearch(event.target.value, 'replace')}
                  placeholder={text.admin.shareLinks.searchPlaceholder}
                />
                {search ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => shareUrlState.setSearch('', 'replace')}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${filters.status !== DEFAULT_ADMIN_SHARE_FILTERS.status ? ' is-active' : ''}`}
                value={filters.status}
                ariaLabel={text.admin.shareLinks.filterStatus}
                onChange={(value) => shareUrlState.setFilter('status', value as AdminShareFilters['status'])}
                options={[
                  { value: 'all', label: text.admin.shareLinks.filterStatusAll },
                  { value: 'active', label: text.shareLinks.active },
                  { value: 'revoked', label: text.shareLinks.revoked },
                  { value: 'expired', label: text.shareLinks.expired }
                ]}
              />
              {hasActiveShareQuery ? (
                <button
                  type="button"
                  className="console-toolbar-reset"
                  onClick={resetShareQuery}
                >
                  {text.common.reset}
                </button>
              ) : null}
            </div>
          </div>

          {/* Row 2：左只读彩色竖条统计胶囊 + 说明 | 右 28px 紧凑表格维护控件 */}
          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isZh ? '分享链接统计摘要' : 'Share links summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '全部' : 'All'}</span>
                <strong className="external-stat-value">{shareStats.total}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '生效中' : 'Active'}</span>
                <strong className="external-stat-value">{shareStats.active}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-bad" aria-hidden="true" />
                <span>{isZh ? '已吊销' : 'Revoked'}</span>
                <strong className="external-stat-value">{shareStats.revoked}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{isZh ? '已过期' : 'Expired'}</span>
                <strong className="external-stat-value">{shareStats.expired}</strong>
              </span>
              <InfoTip wide text={text.admin.shareLinks.desc} />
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
                onClick={() => links.refetch()}
                disabled={links.isFetching}
                className={links.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>
        <div className="console-list-table-box" ref={tableBoxRef}>
          <DataTable
            ariaLabel={text.admin.shareLinks.title}
            emptyLabel={text.admin.shareLinks.empty}
            emptyTone={hasActiveShareQuery ? 'neutral' : 'accent'}
            emptyIcon={hasActiveShareQuery ? <SearchX size={18} strokeWidth={1.65} /> : <Link2 size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveShareQuery
                ? (isZh ? '当前搜索或状态筛选下没有匹配的分享链接。' : 'No share links match the current search or status filter.')
                : text.admin.shareLinks.desc
            }
            emptyAction={
              hasActiveShareQuery ? (
                <button className="btn-ghost" type="button" onClick={resetShareQuery}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={links.isLoading}
            loadingLabel={text.common.loading}
            error={links.isError}
            errorLabel={queryErrorMessage(links.error, text.admin.shareLinks.empty)}
            retryLabel={text.common.retry}
            onRetry={() => links.refetch()}
            retryPending={links.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={list.map((link) => {
              const rowPending = isBulkBusy || revokingLinkId === link.id || deletingLinkId === link.id;
              const target = shareTargetText(link, text, isZh);
              return {
                key: link.id,
                selected: selectedIdSet.has(link.id),
                cells: [
                  <label className="table-select">
                    <input
                      type="checkbox"
                      checked={selectedIdSet.has(link.id)}
                      disabled={rowPending || scopeActionsPaused}
                      onChange={() => toggleSelectRow(link.id)}
                      aria-label={isZh ? `选择分享链接 ${target}` : `Select share link ${target}`}
                    />
                  </label>,
                  shareTarget(link, text, isZh),
                  ownerTarget(link, text),
                  <code className="automation-code">{link.token_prefix}</code>,
                  shareStatus(link, text, nowMs),
                  link.key_set ? text.common.yes : text.common.no,
                  formatDateTime(link.expires_at, text.shareLinks.noExpiry),
                  link.access_count,
                  link.last_accessed_at ? relativeTime(link.last_accessed_at) : '-',
                  <div className="table-actions" data-share-link-id={link.id}>
                    <IconButton title={text.shareLinks.logs} ariaLabel={`${text.shareLinks.logs} ${target}`} onClick={() => setLogsTarget(link)} disabled={rowPending}>
                      <ListChecks size={14} aria-hidden="true" />
                    </IconButton>
                    <IconButton title={text.shareLinks.revoke} ariaLabel={`${text.shareLinks.revoke} ${target}`} onClick={() => setRevokeTarget(link)} disabled={rowPending || Boolean(link.revoked_at)}>
                      {revokingLinkId === link.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <ShieldOff size={14} aria-hidden="true" />}
                    </IconButton>
                    <IconButton
                      title={text.shareLinks.deleteLink}
                      ariaLabel={`${text.shareLinks.deleteLink} ${target}`}
                      onClick={(event) => {
                        deleteRowRef.current = event.currentTarget.closest('tr, .data-table-mobile-card') as HTMLElement | null;
                        setDeleteTarget(link);
                      }}
                      disabled={rowPending}
                    >
                      {deletingLinkId === link.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
                    </IconButton>
                  </div>
                ]
              };
            })}
          />
        </div>
        <div className="console-list-pager-bar">
          <PaginationControls
            page={links.data?.page || page}
            totalPages={links.data?.total_pages || 1}
            totalItems={links.data?.total}
            onPageChange={shareUrlState.setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={[...ADMIN_SHARE_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={shareUrlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>
      <BulkActionDock
        count={selectedLinks.length}
        onClear={() => setSelectedIds([])}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={isBulkDisabled}
        clearDisabled={isBulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || selectedRevocableLinks.length === 0}
          title={selectedRevocableLinks.length === 0 ? (isZh ? '当前所选分享链接均已吊销' : 'All selected share links are already revoked') : undefined}
          onClick={() => setBulkRevokeOpen(true)}
        >
          {bulkRevoke.isPending
            ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            : <ShieldOff size={13} aria-hidden="true" />}
          <span>
            {isZh
              ? (selectedRevocableLinks.length > 0 && selectedRevocableLinks.length < selectedLinks.length
                ? `吊销 (${selectedRevocableLinks.length})`
                : '吊销')
              : (selectedRevocableLinks.length > 0 && selectedRevocableLinks.length < selectedLinks.length
                ? `Revoke (${selectedRevocableLinks.length})`
                : 'Revoke')}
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
          <span>{`${text.common.delete} (${selectedLinks.length})`}</span>
        </button>
      </BulkActionDock>
      {logsTarget && <AdminShareAccessLogsModal link={logsTarget} onClose={() => setLogsTarget(null)} />}
      <ConfirmModal
        open={bulkRevokeOpen}
        title={isZh ? `吊销 ${selectedRevocableLinks.length} 条分享链接` : `Revoke ${selectedRevocableLinks.length} share link(s)`}
        description={
          isZh
            ? `确认吊销已选中的 ${selectedRevocableLinks.length} 条未吊销分享链接？吊销后外部访问将立即失效。`
            : `Revoke ${selectedRevocableLinks.length} selected active share link(s)? External access will stop working immediately.`
        }
        confirmText={text.shareLinks.revoke}
        cancelText={text.common.cancel}
        danger
        confirmDisabled={selectedRevocableLinks.length === 0 || scopeActionsPaused}
        confirmLoading={bulkRevoke.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          return selectedRevocableLinks.length > 0 ? bulkRevoke.mutateAsync(selectedRevocableLinks) : undefined;
        }}
        onCancel={() => {
          if (!bulkRevoke.isPending) setBulkRevokeOpen(false);
        }}
      />
      <ConfirmModal
        open={bulkDeleteOpen}
        title={isZh ? `删除 ${selectedLinks.length} 条分享链接` : `Delete ${selectedLinks.length} share link(s)`}
        description={
          isZh
            ? `确认永久删除已选中的 ${selectedLinks.length} 条分享链接？此操作不可撤销。`
            : `Permanently delete ${selectedLinks.length} selected share link(s)? This action cannot be undone.`
        }
        confirmText={text.shareLinks.deleteLink}
        cancelText={text.common.cancel}
        danger
        confirmDisabled={selectedLinks.length === 0 || scopeActionsPaused}
        confirmLoading={bulkDelete.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          return selectedLinks.length > 0 ? bulkDelete.mutateAsync(selectedLinks) : undefined;
        }}
        onCancel={() => {
          if (!bulkDelete.isPending) setBulkDeleteOpen(false);
        }}
      />
      <ConfirmModal
        open={revokeTarget !== null}
        title={text.shareLinks.revoke}
        description={revokeTarget ? text.admin.shareLinks.revokeConfirm.replace('{target}', shareTargetText(revokeTarget, text, isZh)) : ''}
        confirmText={text.shareLinks.revoke}
        cancelText={text.common.cancel}
        danger
        confirmLoading={revoke.isPending}
        onConfirm={() => revokeTarget ? revoke.mutateAsync(revokeTarget) : undefined}
        onCancel={() => {
          if (!revoke.isPending) setRevokeTarget(null);
        }}
      />
      <ConfirmModal
        open={deleteTarget !== null}
        title={text.shareLinks.deleteLink}
        description={deleteTarget ? text.admin.shareLinks.deleteConfirm.replace('{target}', shareTargetText(deleteTarget, text, isZh)) : ''}
        confirmText={text.shareLinks.deleteLink}
        cancelText={text.common.cancel}
        danger
        confirmLoading={deleteLink.isPending}
        onConfirm={() => deleteTarget ? deleteLink.mutateAsync(deleteTarget) : undefined}
        onCancel={() => {
          if (!deleteLink.isPending) {
            deleteRowRef.current = null;
            setDeleteTarget(null);
          }
        }}
      />
    </>
  );
}

function AdminShareAccessLogsModal({ link, onClose }: { link: AdminShareLinkWithRemote; onClose: () => void }) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const [page, setPage] = useState(1);
  const logs = useQuery({
    queryKey: queryKeys.admin.shareLinkAccessLogs(link.id, page),
    queryFn: () => api<PaginatedResponse<ShareLinkAccessLogDTO>>(`/api/admin/share-links/${link.id}/access-logs?page=${page}&per_page=20`),
    // 仅在同一分享链接内翻页时保留上一页，切换链接时清空加载避免串显
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === link.id ? prev : undefined),
    retry: false
  });
  return (
    <DialogShell
      className="modal-panel automation-log-modal"
      titleId="admin-share-access-logs-title"
      descriptionId="admin-share-access-logs-desc"
      onClose={onClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="admin-share-access-logs-title">{text.shareLinks.accessLogsTitle}</h2>
          <p id="admin-share-access-logs-desc">{shareTargetText(link, text, isZh)}</p>
        </div>
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="automation-modal-body">
        <DataTable
          ariaLabel={text.shareLinks.accessLogsTitle}
          density="compact"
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
          emptyDescription={
            isZh
              ? '该分享链接暂未被外部访问。'
              : 'This share link has not been accessed externally yet.'
          }
          loading={logs.isLoading}
          loadingLabel={text.common.loading}
          error={logs.isError}
          errorLabel={queryErrorMessage(logs.error, text.shareLinks.noLogs)}
          retryLabel={text.common.retry}
          onRetry={() => logs.refetch()}
          retryPending={logs.isFetching}
          rows={(logs.data?.items || []).map((log) => ({
            key: log.id,
            cells: [
              relativeTime(log.created_at),
              log.success ? <span className="status-pill status-ok">{text.shareLinks.success}</span> : <span className="status-pill status-bad">{text.shareLinks.failure}</span>,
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

function buildAdminShareLinksQuery(search: string, filters: AdminShareFilters, page: number, perPage: number) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage)
  });
  if (search.trim()) params.set('q', search.trim());
  if (filters.status !== 'all') params.set('status', filters.status);
  return params.toString();
}

function formatOwnerRole(role: string | undefined, ownerId: number, text: ReturnType<typeof useText>) {
  if (role === 'admin') return text.role.admin;
  if (role === 'user') return text.role.regularUser;
  return role || `#${ownerId}`;
}

function ownerTarget(link: AdminShareLinkDTO, text: ReturnType<typeof useText>) {
  return (
    <div className="admin-domain-cell">
      <b>{link.owner_email || text.admin.shareLinks.ownerUnknown}</b>
      <small>{formatOwnerRole(link.owner_role, link.owner_id, text)}</small>
    </div>
  );
}

function formatAdminRemoteProviderBadge(providerKind: string | undefined, isZh: boolean) {
  switch ((providerKind || '').toLowerCase()) {
    case 'gmail_imap':
      return 'Gmail';
    case 'microsoft_graph':
    case 'microsoft_imap':
      return 'Outlook';
    case 'generic_imap':
      return 'IMAP';
    default:
      return isZh ? '远程邮箱' : 'Remote';
  }
}

function shareTarget(link: AdminShareLinkWithRemote, text: ReturnType<typeof useText>, isZh: boolean) {
  if (link.resource_type === 'remote_connection') {
    const connId = link.remote_connection?.id || link.remote_connection_id;
    const providerLabel = formatAdminRemoteProviderBadge(link.remote_connection?.provider_kind, isZh);
    return (
      <div className="admin-domain-cell">
        <b>{shareTargetText(link, text, isZh)}</b>
        <small className="inline-flex items-center gap-1.5">
          <span className="badge">{providerLabel}</span>
          <span>{connId ? `#${connId}` : '-'}</span>
        </small>
      </div>
    );
  }
  return (
    <div className="admin-domain-cell">
      <b>{shareTargetText(link, text, isZh)}</b>
      <small>{link.mailbox_id ? `#${link.mailbox_id}` : '-'}</small>
    </div>
  );
}

function shareTargetText(link: AdminShareLinkWithRemote, text: ReturnType<typeof useText>, isZh: boolean) {
  if (link.resource_type === 'mailbox') {
    return link.mailbox_email || (link.mailbox_id ? `${text.shareLinks.mailbox} #${link.mailbox_id}` : text.shareLinks.mailbox);
  }
  if (link.resource_type === 'remote_connection') {
    const addr = link.remote_connection?.address || link.remote_connection_address;
    if (addr) return addr;
    const connId = link.remote_connection?.id || link.remote_connection_id;
    const fallback = isZh ? '远程邮箱' : 'Remote mailbox';
    return connId ? `${fallback} #${connId}` : fallback;
  }
  return text.shareLinks.unsupportedResource;
}

function shareStatus(link: AdminShareLinkDTO, text: ReturnType<typeof useText>, nowMs: number) {
  if (link.revoked_at) return <span className="status-pill status-bad">{text.shareLinks.revoked}</span>;
  const expiresAtMs = link.expires_at ? Date.parse(link.expires_at) : Number.NaN;
  if (!Number.isNaN(expiresAtMs) && expiresAtMs <= nowMs) return <span className="status-pill status-warn">{text.shareLinks.expired}</span>;
  return <span className="status-pill status-ok">{text.shareLinks.active}</span>;
}

function formatDateTime(value: string | undefined, empty: string) {
  if (!value) return empty;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString();
}
