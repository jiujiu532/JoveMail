import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  History,
  Link2,
  ListChecks,
  Loader2,
  SearchX,
  ShieldOff,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  AdminShareLinkDTO,
  AdminShareLinksSummary,
  PaginatedResponse,
  ShareLinkAccessLogDTO,
} from '../../../api';
import { api, postJSON } from '../../../api';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { runDeleteRowsEffect } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import {
  BulkActionDock,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  DialogShell,
  IconButton,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
} from '../../../components/shared';
import type {
  DataTableColumn,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

const ADMIN_SHARE_STATUS_OPTIONS = ['all', 'active', 'revoked', 'expired'] as const;
const ADMIN_SHARE_RESOURCE_OPTIONS = ['all', 'mailbox', 'remote_connection'] as const;
const ADMIN_SHARE_SORT_KEYS = [
  'created_at',
  'expires_at',
  'access_count',
  'last_accessed_at',
  'id',
] as const;

type AdminShareSortKey = (typeof ADMIN_SHARE_SORT_KEYS)[number];

type AdminShareFilters = {
  status: (typeof ADMIN_SHARE_STATUS_OPTIONS)[number];
  resource_type: (typeof ADMIN_SHARE_RESOURCE_OPTIONS)[number];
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

type AdminShareLinksResponse = PaginatedResponse<AdminShareLinkWithRemote> & {
  summary?: AdminShareLinksSummary;
};

const DEFAULT_ADMIN_SHARE_FILTERS: AdminShareFilters = {
  status: 'all',
  resource_type: 'all',
};

const SORT_KEY_TO_COLUMN_KEY: Record<AdminShareSortKey, string> = {
  created_at: 'created',
  expires_at: 'expires',
  access_count: 'accesses',
  last_accessed_at: 'last',
  id: 'mailbox',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, AdminShareSortKey> = {
  created: 'created_at',
  expires: 'expires_at',
  accesses: 'access_count',
  last: 'last_accessed_at',
};

function defaultShareSortDirection(sortKey: AdminShareSortKey): 'asc' | 'desc' {
  if (sortKey === 'expires_at') return 'asc';
  return 'desc';
}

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
  const sessionUser = useSessionUser();
  const accountScope = sessionUser?.id != null ? `u${sessionUser.id}` : 'anon';

  const tableBoxRef = useRef<HTMLDivElement | null>(null);
  const deleteRowRef = useRef<HTMLElement | null>(null);
  const [logsTarget, setLogsTarget] = useState<AdminShareLinkWithRemote | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AdminShareLinkWithRemote | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminShareLinkWithRemote | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [bulkRevokeOpen, setBulkRevokeOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);

  const shareUrlState = useTableUrlState<AdminShareFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultSearch: '',
    searchParam: 'q',
    defaultFilters: DEFAULT_ADMIN_SHARE_FILTERS,
    filterOptions: {
      status: ADMIN_SHARE_STATUS_OPTIONS,
      resource_type: ADMIN_SHARE_RESOURCE_OPTIONS,
    },
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: ADMIN_SHARE_SORT_KEYS,
  });

  const { page, pageSize, search, filters } = shareUrlState;
  const sortKey: AdminShareSortKey = ADMIN_SHARE_SORT_KEYS.includes(
    shareUrlState.sort as AdminShareSortKey
  )
    ? (shareUrlState.sort as AdminShareSortKey)
    : 'created_at';
  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: shareUrlState.direction,
    }),
    [shareUrlState.direction, sortKey]
  );

  const hasActiveShareQuery =
    Boolean(search.trim()) ||
    filters.status !== DEFAULT_ADMIN_SHARE_FILTERS.status ||
    filters.resource_type !== DEFAULT_ADMIN_SHARE_FILTERS.resource_type ||
    Boolean(shareUrlState.timeRange) ||
    shareUrlState.missingSearchKeyword ||
    shareUrlState.queryScopeDegraded;

  const handleResetAll = () => {
    shareUrlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const links = useQuery({
    queryKey: [
      ...queryKeys.admin.shareLinksRoot,
      accountScope,
      page,
      pageSize,
      search.trim(),
      filters.status,
      filters.resource_type,
      shareUrlState.createdFrom,
      shareUrlState.createdBefore,
      sortKey,
      shareUrlState.direction,
    ],
    queryFn: ({ signal }) =>
      api<AdminShareLinksResponse>(
        `/api/admin/share-links?${buildAdminShareLinksQuery(
          search,
          filters,
          page,
          pageSize,
          shareUrlState.createdFrom,
          shareUrlState.createdBefore,
          sortKey,
          shareUrlState.direction
        )}`,
        { signal }
      ),
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (links.isFetching || links.isError || !links.data) return;
    const lastValidPage = Math.max(1, links.data.total_pages || 1);
    if (page > lastValidPage) {
      shareUrlState.clampPage(lastValidPage);
    }
  }, [links.data, links.isError, links.isFetching, page, shareUrlState]);

  const [mountNow] = useState(() => Date.now());
  const nowMs = links.dataUpdatedAt || mountNow;
  const list = useMemo(() => links.data?.items || [], [links.data?.items]);
  const summary = links.data?.summary;
  const statsUnavailable = links.isError || (links.isLoading && !links.data);
  const isRefreshing = links.isFetching && !links.isLoading && Boolean(links.data);

  // Q22：当页成员集合变化时清空全选/已勾选集合，防止跨页或筛选刷新后误操作
  const currentPageSignature = useMemo(() => list.map((link) => link.id).join(','), [list]);
  useEffect(() => {
    setSelectedIds([]);
  }, [currentPageSignature]);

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
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      if (failed === 0) {
        toast.success(isZh ? `已吊销 ${revoked} 条分享链接` : `Revoked ${revoked} share link(s)`);
      } else if (revoked > 0) {
        toast.warning(
          isZh
            ? `已吊销 ${revoked} 条分享链接，${failed} 条失败`
            : `Revoked ${revoked} share link(s), ${failed} failed`
        );
      } else {
        toast.error(
          isZh ? `${failed} 条分享链接吊销失败` : `Failed to revoke ${failed} share link(s)`
        );
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.shareLinks.revoke);
    },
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      if (failed === 0) {
        toast.success(isZh ? `已删除 ${deleted} 条分享链接` : `Deleted ${deleted} share link(s)`);
      } else if (deleted > 0) {
        toast.warning(
          isZh
            ? `已删除 ${deleted} 条分享链接，${failed} 条失败`
            : `Deleted ${deleted} share link(s), ${failed} failed`
        );
      } else {
        toast.error(
          isZh ? `${failed} 条分享链接删除失败` : `Failed to delete ${failed} share link(s)`
        );
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : text.shareLinks.deleteLink);
    },
  });

  const isBulkBusy = bulkRevoke.isPending || bulkDelete.isPending;
  const scopeActionsPaused = shareUrlState.scopeActionsPaused;
  const selectionDisabled =
    links.isLoading || links.isFetching || links.isError || scopeActionsPaused;
  const isBulkDisabled = isBulkBusy || selectionDisabled;

  const toggleSelectAll = useCallback(() => {
    if (selectionDisabled) return;
    if (allVisibleSelected) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds(list.map((link) => link.id));
  }, [allVisibleSelected, list, selectionDisabled]);

  const toggleSelectRow = (id: number) => {
    if (selectionDisabled) return;
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'select',
        width: '2.75rem',
        align: 'center',
        hideable: false,
        lockedOrder: true,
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
        ),
      },
      {
        key: 'mailbox',
        header: text.admin.shareLinks.colMailbox,
        minWidth: '10.5rem',
        hideable: false,
        mobileTitle: true,
      },
      {
        key: 'owner',
        header: text.admin.shareLinks.colOwner,
        minWidth: '9.5rem',
        mobileSubtitle: true,
      },
      { key: 'token', header: text.shareLinks.tokenPrefix, minWidth: '8.5rem', hideable: true },
      {
        key: 'status',
        header: text.shareLinks.status,
        align: 'center',
        width: '5.5rem',
        mobileBadge: true,
      },
      {
        key: 'shareKey',
        header: text.shareLinks.shareKeySet,
        align: 'center',
        width: '5.5rem',
        hideable: true,
        mobilePriority: 2,
      },
      {
        key: 'expires',
        header: text.shareLinks.expiresAt,
        width: '8.5rem',
        sortable: true,
        mobilePriority: 1,
      },
      {
        key: 'accesses',
        header: text.shareLinks.accesses,
        align: 'right',
        width: '5.5rem',
        sortable: true,
        mobilePriority: 3,
      },
      {
        key: 'last',
        header: text.shareLinks.lastAccessed,
        width: '6.5rem',
        sortable: true,
        mobilePriority: 4,
      },
      {
        key: 'created',
        header: text.common.createdAt,
        width: '7rem',
        sortable: true,
      },
      {
        key: 'actions',
        role: 'actions',
        header: text.shareLinks.actions,
        align: 'right',
        width: '7.2rem',
        hideable: false,
      },
    ],
    [allVisibleSelected, isBulkDisabled, isZh, list.length, someVisibleSelected, text, toggleSelectAll]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-share-links',
    mode: 'admin',
    userId: sessionUser?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'default',
  });

  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '全部' : 'All',
        value: statsUnavailable ? null : (summary?.total ?? links.data?.total ?? null),
        tone: 'neutral',
      },
      {
        key: 'active',
        label: isZh ? '生效中' : 'Active',
        value: statsUnavailable || !summary ? null : summary.active,
        tone: 'good',
      },
      {
        key: 'revoked',
        label: isZh ? '已吊销' : 'Revoked',
        value: statsUnavailable || !summary ? null : summary.revoked,
        tone: 'bad',
      },
      {
        key: 'expired',
        label: isZh ? '已过期' : 'Expired',
        value: statsUnavailable || !summary ? null : summary.expired,
        tone: 'warn',
      },
    ],
    [isZh, links.data?.total, statsUnavailable, summary]
  );

  const revoke = useMutation({
    mutationFn: (link: AdminShareLinkDTO) =>
      postJSON<AdminShareLinkDTO>(`/api/admin/share-links/${link.id}/revoke`, {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      setRevokeTarget(null);
      toast.success(text.admin.shareLinks.revokedToast);
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  const deleteLink = useMutation({
    mutationFn: (link: AdminShareLinkDTO) =>
      api(`/api/admin/share-links/${link.id}`, { method: 'DELETE' }),
    onSuccess: async (_, link) => {
      const targetRow = deleteRowRef.current;
      deleteRowRef.current = null;
      setDeleteTarget(null);
      setSelectedIds((prev) => prev.filter((id) => id !== link.id));
      await runDeleteRowsEffect([link.id], {
        singleTarget: targetRow,
        scope: tableBoxRef.current,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
      toast.success(text.admin.shareLinks.deletedToast);
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  const revokingLinkId = revoke.isPending ? revoke.variables?.id : null;
  const deletingLinkId = deleteLink.isPending ? deleteLink.variables?.id : null;

  const handleSortSelect = (next: string) => {
    const nextKey: AdminShareSortKey = ADMIN_SHARE_SORT_KEYS.includes(next as AdminShareSortKey)
      ? (next as AdminShareSortKey)
      : 'created_at';
    shareUrlState.setSort(nextKey, defaultShareSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = shareUrlState.direction === 'asc' ? 'desc' : 'asc';
    shareUrlState.setSort(sortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortKey !== 'created_at' || shareUrlState.direction !== 'desc';
  const effectivePage = links.isError ? 1 : links.data?.page || page;
  const effectiveTotalPages = links.isError ? 1 : Math.max(1, links.data?.total_pages || 1);
  const effectiveTotalItems = links.isError ? undefined : summary?.total ?? links.data?.total;

  return (
    <>
      <div
        className="admin-ledger-stack dwb-workspace"
        id="admin-share-links"
        data-scope-actions-paused={scopeActionsPaused ? 'true' : undefined}
      >
        <DataWorkbenchToolbar
          ariaLabel={text.admin.shareLinks.title}
          scopeNotice={{
            missingSearchKeyword: shareUrlState.missingSearchKeyword,
            queryScopeDegraded: shareUrlState.queryScopeDegraded,
            onConfirmBroadenedScope: shareUrlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={shareUrlState.timeRange}
              onChange={(nextRange) => shareUrlState.setTimeRange(nextRange)}
              ariaLabel={isZh ? '按分享链接创建时间筛选' : 'Filter by share link creation time'}
            />
          }
          search={{
            value: search,
            onSubmit: (nextKeyword) => shareUrlState.setSearch(nextKeyword),
            resetVersion,
            placeholder: isZh
              ? '搜索前缀、所有者邮箱、目标邮箱或链接 ID...'
              : 'Search token prefix, owner email, target mailbox, or link ID...',
            ariaLabel: text.admin.shareLinks.search,
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${
                  filters.status !== DEFAULT_ADMIN_SHARE_FILTERS.status ? ' is-active' : ''
                }`}
                value={filters.status}
                ariaLabel={text.admin.shareLinks.filterStatus}
                onChange={(value) =>
                  shareUrlState.setFilter('status', value as AdminShareFilters['status'])
                }
                options={[
                  { value: 'all', label: text.admin.shareLinks.filterStatusAll },
                  { value: 'active', label: text.shareLinks.active },
                  { value: 'revoked', label: text.shareLinks.revoked },
                  { value: 'expired', label: text.shareLinks.expired },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${
                  filters.resource_type !== DEFAULT_ADMIN_SHARE_FILTERS.resource_type
                    ? ' is-active'
                    : ''
                }`}
                value={filters.resource_type}
                ariaLabel={isZh ? '筛选分享资源类型' : 'Filter by resource type'}
                onChange={(value) =>
                  shareUrlState.setFilter(
                    'resource_type',
                    value as AdminShareFilters['resource_type']
                  )
                }
                options={[
                  { value: 'all', label: isZh ? '全部资源类型' : 'All resource types' },
                  { value: 'mailbox', label: isZh ? '域名邮箱' : 'Domain mailbox' },
                  { value: 'remote_connection', label: isZh ? '远程连接' : 'Remote connection' },
                ]}
              />
            </>
          }
          hasActiveFilters={hasActiveShareQuery}
          onReset={handleResetAll}
          resetLabel={text.common.reset}
          stats={statItems}
          statsAriaLabel={isZh ? '分享链接统计摘要' : 'Share links summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '分享链接统计不可用' : 'Share link stats unavailable'}
          statsExtra={<InfoTip wide text={text.admin.shareLinks.desc} />}
          refreshing={isRefreshing}
          sortControl={
            <div className="inline-flex items-center gap-1">
              <SelectDropdown
                size="sm"
                align="end"
                className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
                value={sortKey}
                ariaLabel={isZh ? '分享链接排序方式' : 'Sort share links'}
                onChange={handleSortSelect}
                options={[
                  { value: 'created_at', label: isZh ? '按创建时间' : 'By created time' },
                  { value: 'expires_at', label: isZh ? '按过期时间' : 'By expiry time' },
                  { value: 'access_count', label: isZh ? '按访问次数' : 'By access count' },
                  { value: 'last_accessed_at', label: isZh ? '按最近访问' : 'By last access' },
                  { value: 'id', label: isZh ? '按链接 ID' : 'By link ID' },
                ]}
              />
              <button
                type="button"
                data-sort-direction-toggle="true"
                data-direction={shareUrlState.direction}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-[0.45rem] border bg-[var(--panel)] transition-colors hover:text-[var(--foreground)] ${
                  isNonDefaultSort
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-[var(--border)] text-[var(--muted)]'
                }`}
                title={
                  shareUrlState.direction === 'asc'
                    ? isZh
                      ? '当前升序，点击切换为降序'
                      : 'Ascending — switch to descending'
                    : isZh
                      ? '当前降序，点击切换为升序'
                      : 'Descending — switch to ascending'
                }
                aria-label={
                  shareUrlState.direction === 'asc'
                    ? isZh
                      ? '切换为降序'
                      : 'Switch sort order to descending'
                    : isZh
                      ? '切换为升序'
                      : 'Switch sort order to ascending'
                }
                onClick={handleToggleSortDirection}
              >
                {shareUrlState.direction === 'asc' ? (
                  <ArrowUpNarrowWide size={14} aria-hidden="true" />
                ) : (
                  <ArrowDownWideNarrow size={14} aria-hidden="true" />
                )}
              </button>
            </div>
          }
          viewOptions={
            <DataTableViewOptions
              size="sm"
              columns={columns}
              hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
              onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
              columnOrder={viewPrefs.columnOrder}
              onMoveColumn={viewPrefs.moveColumn}
              columnWidths={viewPrefs.columnWidths}
              onColumnWidthChange={viewPrefs.setColumnWidth}
              density={viewPrefs.density}
              onDensityChange={viewPrefs.setDensity}
              isCustomized={viewPrefs.isCustomized}
              onResetView={viewPrefs.resetView}
              label={text.common.view}
              menuLabel={text.common.toggleColumns}
              emptyLabel={text.common.noToggleColumns}
            />
          }
          onRefresh={() => {
            void links.refetch();
          }}
          refreshDisabled={links.isLoading}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box" ref={tableBoxRef}>
          <DataTable
            ariaLabel={text.admin.shareLinks.title}
            density={viewPrefs.density}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            sortState={tableSortState}
            onSortChange={(nextSort) => {
              const mapped = COLUMN_KEY_TO_SORT_KEY[nextSort.key];
              if (!mapped) return;
              const nextDirection =
                mapped === sortKey ? nextSort.direction : defaultShareSortDirection(mapped);
              shareUrlState.setSort(mapped, nextDirection, { resetPage: true });
            }}
            emptyLabel={text.admin.shareLinks.empty}
            emptyTone={hasActiveShareQuery ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveShareQuery ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Link2 size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveShareQuery
                ? isZh
                  ? '当前搜索、筛选或创建时间条件下没有匹配的分享链接。'
                  : 'No share links match the current search, filters, or time range.'
                : text.admin.shareLinks.desc
            }
            emptyAction={
              hasActiveShareQuery ? (
                <button className="btn-ghost" type="button" onClick={handleResetAll}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={links.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={links.isError}
            errorLabel={queryErrorMessage(links.error, text.admin.shareLinks.empty)}
            retryLabel={text.common.retry}
            onRetry={() => {
              void links.refetch();
            }}
            retryPending={links.isFetching}
            columns={columns}
            rows={list.map((link) => {
              const rowPending =
                isBulkBusy || revokingLinkId === link.id || deletingLinkId === link.id;
              const target = shareTargetText(link, text, isZh);
              return {
                key: link.id,
                selected: selectedIdSet.has(link.id),
                cells: [
                  <label className="table-select">
                    <input
                      type="checkbox"
                      checked={selectedIdSet.has(link.id)}
                      disabled={rowPending || selectionDisabled}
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
                  relativeTime(link.created_at),
                  <div className="table-actions" data-share-link-id={link.id}>
                    <IconButton
                      title={text.shareLinks.logs}
                      ariaLabel={`${text.shareLinks.logs} ${target}`}
                      onClick={() => setLogsTarget(link)}
                      disabled={rowPending}
                    >
                      <ListChecks size={14} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      title={text.shareLinks.revoke}
                      ariaLabel={`${text.shareLinks.revoke} ${target}`}
                      onClick={() => setRevokeTarget(link)}
                      disabled={rowPending || Boolean(link.revoked_at)}
                    >
                      {revokingLinkId === link.id ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <ShieldOff size={14} aria-hidden="true" />
                      )}
                    </IconButton>
                    <IconButton
                      title={text.shareLinks.deleteLink}
                      ariaLabel={`${text.shareLinks.deleteLink} ${target}`}
                      onClick={(event) => {
                        deleteRowRef.current = event.currentTarget.closest(
                          'tr, .data-table-mobile-card'
                        ) as HTMLElement | null;
                        setDeleteTarget(link);
                      }}
                      disabled={rowPending}
                    >
                      {deletingLinkId === link.id ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 size={14} aria-hidden="true" />
                      )}
                    </IconButton>
                  </div>,
                ],
              };
            })}
          />
        </div>
        <div className="console-list-pager-bar">
          <PaginationControls
            page={effectivePage}
            totalPages={effectiveTotalPages}
            totalItems={effectiveTotalItems}
            onPageChange={shareUrlState.setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={shareUrlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
            disabled={links.isError}
          />
        </div>
      </div>

      <BulkActionDock
        count={links.isError ? 0 : selectedLinks.length}
        onClear={() => setSelectedIds([])}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={isBulkDisabled}
        clearDisabled={isBulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || selectedRevocableLinks.length === 0}
          title={
            selectedRevocableLinks.length === 0
              ? isZh
                ? '当前所选分享链接均已吊销'
                : 'All selected share links are already revoked'
              : undefined
          }
          onClick={() => setBulkRevokeOpen(true)}
        >
          {bulkRevoke.isPending ? (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          ) : (
            <ShieldOff size={13} aria-hidden="true" />
          )}
          <span>
            {isZh
              ? selectedRevocableLinks.length > 0 &&
                selectedRevocableLinks.length < selectedLinks.length
                ? `吊销 (${selectedRevocableLinks.length})`
                : '吊销'
              : selectedRevocableLinks.length > 0 &&
                  selectedRevocableLinks.length < selectedLinks.length
                ? `Revoke (${selectedRevocableLinks.length})`
                : 'Revoke'}
          </span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          disabled={isBulkDisabled}
          onClick={() => setBulkDeleteOpen(true)}
        >
          {bulkDelete.isPending ? (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          ) : (
            <Trash2 size={13} aria-hidden="true" />
          )}
          <span>{`${text.common.delete} (${selectedLinks.length})`}</span>
        </button>
      </BulkActionDock>

      {logsTarget && (
        <AdminShareAccessLogsModal link={logsTarget} onClose={() => setLogsTarget(null)} />
      )}
      <ConfirmModal
        open={bulkRevokeOpen}
        title={
          isZh
            ? `吊销 ${selectedRevocableLinks.length} 条分享链接`
            : `Revoke ${selectedRevocableLinks.length} share link(s)`
        }
        description={
          isZh
            ? `确认吊销已选中的 ${selectedRevocableLinks.length} 条未吊销分享链接？吊销后外部访问将立即失效。`
            : `Revoke ${selectedRevocableLinks.length} selected active share link(s)? External access will stop working immediately.`
        }
        confirmText={text.shareLinks.revoke}
        cancelText={text.common.cancel}
        danger
        confirmDisabled={selectedRevocableLinks.length === 0 || selectionDisabled}
        confirmLoading={bulkRevoke.isPending}
        onConfirm={() => {
          if (selectionDisabled) return;
          return selectedRevocableLinks.length > 0
            ? bulkRevoke.mutateAsync(selectedRevocableLinks)
            : undefined;
        }}
        onCancel={() => {
          if (!bulkRevoke.isPending) setBulkRevokeOpen(false);
        }}
      />
      <ConfirmModal
        open={bulkDeleteOpen}
        title={
          isZh
            ? `删除 ${selectedLinks.length} 条分享链接`
            : `Delete ${selectedLinks.length} share link(s)`
        }
        description={
          isZh
            ? `确认永久删除已选中的 ${selectedLinks.length} 条分享链接？此操作不可撤销。`
            : `Permanently delete ${selectedLinks.length} selected share link(s)? This action cannot be undone.`
        }
        confirmText={text.shareLinks.deleteLink}
        cancelText={text.common.cancel}
        danger
        confirmDisabled={selectedLinks.length === 0 || selectionDisabled}
        confirmLoading={bulkDelete.isPending}
        onConfirm={() => {
          if (selectionDisabled) return;
          return selectedLinks.length > 0 ? bulkDelete.mutateAsync(selectedLinks) : undefined;
        }}
        onCancel={() => {
          if (!bulkDelete.isPending) setBulkDeleteOpen(false);
        }}
      />
      <ConfirmModal
        open={revokeTarget !== null}
        title={text.shareLinks.revoke}
        description={
          revokeTarget
            ? text.admin.shareLinks.revokeConfirm.replace(
                '{target}',
                shareTargetText(revokeTarget, text, isZh)
              )
            : ''
        }
        confirmText={text.shareLinks.revoke}
        cancelText={text.common.cancel}
        danger
        confirmLoading={revoke.isPending}
        onConfirm={() => (revokeTarget ? revoke.mutateAsync(revokeTarget) : undefined)}
        onCancel={() => {
          if (!revoke.isPending) setRevokeTarget(null);
        }}
      />
      <ConfirmModal
        open={deleteTarget !== null}
        title={text.shareLinks.deleteLink}
        description={
          deleteTarget
            ? text.admin.shareLinks.deleteConfirm.replace(
                '{target}',
                shareTargetText(deleteTarget, text, isZh)
              )
            : ''
        }
        confirmText={text.shareLinks.deleteLink}
        cancelText={text.common.cancel}
        danger
        confirmLoading={deleteLink.isPending}
        onConfirm={() => (deleteTarget ? deleteLink.mutateAsync(deleteTarget) : undefined)}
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

function AdminShareAccessLogsModal({
  link,
  onClose,
}: {
  link: AdminShareLinkWithRemote;
  onClose: () => void;
}) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const [page, setPage] = useState(1);
  const logs = useQuery({
    queryKey: queryKeys.admin.shareLinkAccessLogs(link.id, page),
    queryFn: ({ signal }) =>
      api<PaginatedResponse<ShareLinkAccessLogDTO>>(
        `/api/admin/share-links/${link.id}/access-logs?page=${page}&per_page=20`,
        { signal }
      ),
    retry: false,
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
            { key: 'ua', header: text.shareLinks.userAgent, minWidth: '16rem' },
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
              log.success ? (
                <span className="status-pill status-ok">{text.shareLinks.success}</span>
              ) : (
                <span className="status-pill status-bad">{text.shareLinks.failure}</span>
              ),
              log.ip || '-',
              log.failure_reason || '-',
              {
                content: <span className="automation-muted-cell">{log.user_agent || '-'}</span>,
                title: log.user_agent || undefined,
              },
            ],
          }))}
        />
        <PaginationControls
          page={logs.data?.page || page}
          totalPages={logs.data?.total_pages || 1}
          totalItems={logs.data?.total}
          onPageChange={setPage}
          disabled={logs.isError}
        />
      </div>
    </DialogShell>
  );
}

function buildAdminShareLinksQuery(
  search: string,
  filters: AdminShareFilters,
  page: number,
  perPage: number,
  createdFrom: string,
  createdBefore: string,
  sort: AdminShareSortKey,
  direction: 'asc' | 'desc'
) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage),
    sort,
    direction,
  });
  if (search.trim()) params.set('q', search.trim());
  if (filters.status !== 'all') params.set('status', filters.status);
  if (filters.resource_type !== 'all') params.set('resource_type', filters.resource_type);
  if (createdFrom) params.set('created_from', createdFrom);
  if (createdBefore) params.set('created_before', createdBefore);
  return params.toString();
}

function formatOwnerRole(
  role: string | undefined,
  ownerId: number,
  text: ReturnType<typeof useText>
) {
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

function shareTarget(
  link: AdminShareLinkWithRemote,
  text: ReturnType<typeof useText>,
  isZh: boolean
) {
  if (link.resource_type === 'remote_connection') {
    const connId = link.remote_connection?.id || link.remote_connection_id;
    const providerLabel = formatAdminRemoteProviderBadge(
      link.remote_connection?.provider_kind,
      isZh
    );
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

function shareTargetText(
  link: AdminShareLinkWithRemote,
  text: ReturnType<typeof useText>,
  isZh: boolean
) {
  if (link.resource_type === 'mailbox') {
    return (
      link.mailbox_email ||
      (link.mailbox_id ? `${text.shareLinks.mailbox} #${link.mailbox_id}` : text.shareLinks.mailbox)
    );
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
  if (!Number.isNaN(expiresAtMs) && expiresAtMs <= nowMs)
    return <span className="status-pill status-warn">{text.shareLinks.expired}</span>;
  return <span className="status-pill status-ok">{text.shareLinks.active}</span>;
}

function formatDateTime(value: string | undefined, empty: string) {
  if (!value) return empty;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString();
}
