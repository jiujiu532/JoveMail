import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Copy,
  Download,
  History,
  Inbox,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  Share2,
  SlidersHorizontal,
  Tag,
  Tags,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  BulkActionDock,
  ConfirmModal,
  DataTable,
  DataTableViewOptions,
  IconButton,
  PaginationControls,
  SelectDropdown,
  type DataTableColumn,
  type DataTableSortState
} from '../components/shared';
import { Button } from '../components/ui';
import { ConnectionCreateDialog, gmailFamilyConfig, outlookFamilyConfig } from '../features/remote-mailbox';
import { BatchImportDialog } from '../features/remote-mailbox/BatchImportDialog';
import { BulkLabelsDialog } from '../features/remote-mailbox/BulkLabelsDialog';
import { checkedGroups } from '../features/remote-mailbox/ConnectionLabels';
import { ConnectionDetailDialog, type ConnectionDetailMode } from '../features/remote-mailbox/ConnectionDetailDialog';
import { ConnectionLabelsDialog } from '../features/remote-mailbox/ConnectionLabelsDialog';
import { ExportCredentialsDialog } from '../features/remote-mailbox/ExportCredentialsDialog';
import { ExternalBulkRefreshDialog } from '../features/remote-mailbox/ExternalBulkRefreshDialog';
import {
  BatchShareResultDialog,
  CreateShareLinkDialog,
  shareLinkToResultRow,
  type ShareResultRow
} from '../features/share-links';
import type { BulkCreateShareLinkFailure } from '../api';
import { useExternalImportJobs } from '../features/remote-mailbox/useExternalImportJobs';
import { useExternalRefreshJobs } from '../features/remote-mailbox/useExternalRefreshJobs';
import {
  bulkDeleteRemoteConnections,
  deleteRemoteConnection,
  listRemoteConnections,
  listRemoteGroups,
  remoteMailboxKeys,
  syncRemoteConnection
} from '../features/remote-mailbox/remoteMailboxApi';
import { partialImportCount, storageStopCount } from '../features/remote-mailbox/syncOutcome';
import {
  HEALTHY_STATUSES,
  REAUTH_STATUSES,
  type RemoteConnection,
  type RemoteConnectionGroup,
  type RemoteFamily
} from '../features/remote-mailbox/types';
import { useMailPlanes } from '../hooks/useMailPlanes';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import { runDeleteRowsEffect } from '../lib/feedback';
import { isSelfBoundConnection, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/admin.css';
import '../styles/automation.css';

type StatusFilter = 'all' | 'healthy' | 'reauth' | 'error';
type ProviderFilter = 'all' | RemoteFamily;

const DEFAULT_MANAGED_FAMILIES: RemoteFamily[] = ['outlook', 'gmail'];
const EXTERNAL_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const REMOTE_BULK_BATCH_MAX = 50;

function familyOf(connection: RemoteConnection): RemoteFamily {
  return connection.provider_kind.startsWith('gmail') || connection.provider_kind === 'generic_imap'
    ? 'gmail'
    : 'outlook';
}

function configOf(family: RemoteFamily) {
  return family === 'gmail' ? gmailFamilyConfig : outlookFamilyConfig;
}

function statusBucketOf(status: string): 'healthy' | 'reauth' | 'error' {
  if (HEALTHY_STATUSES.has(status)) return 'healthy';
  if (REAUTH_STATUSES.has(status)) return 'reauth';
  return 'error';
}

function statusRank(status: string): number {
  const bucket = statusBucketOf(status);
  if (bucket === 'healthy') return 0;
  if (bucket === 'reauth') return 1;
  return 2;
}

function partitionIdsByFamily(rows: RemoteConnection[]): Array<{ family: RemoteFamily; ids: number[] }> {
  const byFamily: Record<RemoteFamily, number[]> = { outlook: [], gmail: [] };
  for (const row of rows) {
    byFamily[familyOf(row)].push(row.id);
  }
  const batches: Array<{ family: RemoteFamily; ids: number[] }> = [];
  if (byFamily.outlook.length > 0) batches.push({ family: 'outlook', ids: byFamily.outlook });
  if (byFamily.gmail.length > 0) batches.push({ family: 'gmail', ids: byFamily.gmail });
  return batches;
}

function chunkIds(ids: number[], size = REMOTE_BULK_BATCH_MAX): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

export function ExternalAccountsPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
  const labels = text.placeholders;
  const rm = text.remoteMailbox;
  const queryClient = useQueryClient();

  const mailPlanes = useMailPlanes();

  // 根据管理员后台配置过滤已开启的外部邮箱服务（默认 Outlook + Gmail）
  const enabledFamilies = useMemo<RemoteFamily[]>(() => {
    const serverFamilies = mailPlanes.data?.families;
    if (!Array.isArray(serverFamilies) || serverFamilies.length === 0) {
      return DEFAULT_MANAGED_FAMILIES;
    }
    const byName = new Map(serverFamilies.map((row) => [row.family, row]));
    return DEFAULT_MANAGED_FAMILIES.filter((family) => {
      const cfg = byName.get(family);
      return cfg ? cfg.bind_enabled !== false : true;
    });
  }, [mailPlanes.data?.families]);

  const [selectedFamily, setSelectedFamily] = useState<ProviderFilter>('all');
  const activeFilter: ProviderFilter | null = useMemo(() => {
    if (enabledFamilies.length === 0) return null;
    if (enabledFamilies.length === 1) return enabledFamilies[0];
    if (selectedFamily === 'all') return 'all';
    return enabledFamilies.includes(selectedFamily) ? selectedFamily : 'all';
  }, [enabledFamilies, selectedFamily]);

  const defaultDialogFamily: RemoteFamily =
    activeFilter && activeFilter !== 'all' ? activeFilter : (enabledFamilies[0] ?? 'outlook');

  const [dialogFamily, setDialogFamily] = useState<RemoteFamily>(defaultDialogFamily);
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [bulkLabelsOpen, setBulkLabelsOpen] = useState(false);
  const [bulkShareOpen, setBulkShareOpen] = useState(false);
  const [shareResultModal, setShareResultModal] = useState<{
    rows: ShareResultRow[];
    failed: BulkCreateShareLinkFailure[];
  } | null>(null);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [pendingRefresh, setPendingRefresh] = useState<{ rows: RemoteConnection[]; summary: string } | null>(null);
  const [detailTarget, setDetailTarget] = useState<{ connection: RemoteConnection; mode: ConnectionDetailMode } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RemoteConnection | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  const [deleteAnimating, setDeleteAnimating] = useState(false);
  const tableContainerRef = useRef<HTMLDivElement | null>(null);

  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const [sortState, setSortState] = useState<DataTableSortState | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [page, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const uiCopy = useMemo(
    () =>
      isZh
        ? {
            importOne: '导入账号',
            batchImport: '批量导入',
            importing: '导入中',
            importDone: '导入完成',
            refreshAll: '刷新全部',
            refreshFiltered: '刷新筛选结果',
            refreshSelected: '刷新所选',
            refreshJobs: '刷新任务',
            refreshing: '正在刷新',
            reloadList: '重新加载列表',
            refreshTitle: (count: number) => `刷新 ${count} 个邮箱？`,
            refreshAcrossPages: '包含所有分页，刷新将在后台进行。',
            refreshChanged: '邮箱名单已变化，请取消后重新确认。',
            confirmRefresh: '确认刷新',
            groupsAndTags: '分组与标签',
            bulkLabelsAction: '分组 / 标签',
            bulkShareAction: '批量分享',
            providerAll: '全部服务商',
            groupAll: '全部分组',
            groupUngrouped: '未分组',
            groupFilterAria: '按分组筛选',
            statusAll: '全部状态',
            statusHealthy: '健康',
            statusReauth: '需重授权',
            statusError: '异常',
            statAll: '全部',
            statHealthy: '正常',
            statReauth: '需重授权',
            statError: '异常',
            statsAria: '账号状态概览',
            colAccount: '邮箱账号',
            colStatus: '状态',
            colLastSync: '最近刷新',
            neverRefreshed: '尚未刷新',
            refreshed: '刷新完成',
            colActions: '操作',
            selectAll: '全选当前页',
            resetFilters: '重置筛选',
            emptyTitle: (name: string) => `还没有导入 ${name} 账号`,
            emptyTitleAll: '还没有导入外部邮箱账号',
            emptyDescAll: '点击上方「导入账号」或「批量导入」接入 Outlook 或 Gmail 凭据。',
            emptyDescOutlook: '点击上方「导入账号」或「批量导入」接入 Outlook 凭据。',
            emptyDescGmail: '点击上方「导入账号」或「批量导入」接入 Gmail 应用专用密码或 IMAP 凭据。',
            disabledTitle: '管理员暂未开启外部邮箱服务',
            disabledDesc: '请联系管理员在管理后台开启外部自绑接入后再使用。',
            tabsAria: '外部邮箱服务筛选',
            toolbarAria: '外部邮箱筛选与操作工具栏'
          }
        : {
            importOne: 'Import account',
            batchImport: 'Batch import',
            importing: 'Importing',
            importDone: 'Import done',
            refreshAll: 'Refresh all',
            refreshFiltered: 'Refresh results',
            refreshSelected: 'Refresh selected',
            refreshJobs: 'Refresh jobs',
            refreshing: 'Refreshing',
            reloadList: 'Reload list',
            refreshTitle: (count: number) => `Refresh ${count} ${count === 1 ? 'account' : 'accounts'}?`,
            refreshAcrossPages: 'Includes all pages. The refresh will run in the background.',
            refreshChanged: 'The account list changed. Cancel and review the new selection.',
            confirmRefresh: 'Confirm refresh',
            groupsAndTags: 'Groups & tags',
            bulkLabelsAction: 'Groups / tags',
            bulkShareAction: 'Share links',
            providerAll: 'All providers',
            groupAll: 'All groups',
            groupUngrouped: 'Ungrouped',
            groupFilterAria: 'Filter by group',
            statusAll: 'All statuses',
            statusHealthy: 'Healthy',
            statusReauth: 'Reauth needed',
            statusError: 'Error',
            statAll: 'Total',
            statHealthy: 'Healthy',
            statReauth: 'Reauth',
            statError: 'Error',
            statsAria: 'Account status summary',
            colAccount: 'Account',
            colStatus: 'Status',
            colLastSync: 'Last refresh',
            neverRefreshed: 'Not refreshed yet',
            refreshed: 'Refresh complete',
            colActions: 'Actions',
            selectAll: 'Select all on page',
            resetFilters: 'Reset filters',
            emptyTitle: (name: string) => `No ${name} accounts yet`,
            emptyTitleAll: 'No external accounts yet',
            emptyDescAll: 'Use "Import account" or "Batch import" above to add Outlook or Gmail credentials.',
            emptyDescOutlook: 'Use "Import account" or "Batch import" above to add Outlook credentials.',
            emptyDescGmail: 'Use "Import account" or "Batch import" above to add Gmail app password or IMAP credentials.',
            disabledTitle: 'No external mail providers enabled',
            disabledDesc: 'Ask an administrator to enable external self-binding for at least one provider.',
            tabsAria: 'External mail provider filter',
            toolbarAria: 'External accounts filter and action toolbar'
          },
    [isZh]
  );

  const outlookEnabled = enabledFamilies.includes('outlook');
  const gmailEnabled = enabledFamilies.includes('gmail');

  const outlookConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('outlook'),
    queryFn: () => listRemoteConnections('outlook'),
    enabled: outlookEnabled
  });
  const gmailConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('gmail'),
    queryFn: () => listRemoteConnections('gmail'),
    enabled: gmailEnabled
  });

  const outlookRows = useMemo(
    () => (outlookEnabled ? (outlookConnections.data ?? []).filter((row) => isSelfBoundConnection(row.access_mode)) : []),
    [outlookConnections.data, outlookEnabled]
  );
  const gmailRows = useMemo(
    () => (gmailEnabled ? (gmailConnections.data ?? []).filter((row) => isSelfBoundConnection(row.access_mode)) : []),
    [gmailConnections.data, gmailEnabled]
  );

  const activeRows = useMemo(() => {
    if (activeFilter === 'all') return [...outlookRows, ...gmailRows];
    if (activeFilter === 'outlook') return outlookRows;
    if (activeFilter === 'gmail') return gmailRows;
    return [];
  }, [activeFilter, gmailRows, outlookRows]);

  const activeFamilies = enabledFamilies.filter((family) => activeFilter === 'all' || family === activeFilter);
  const queries = activeFamilies.map((family) => family === 'outlook' ? outlookConnections : gmailConnections);
  const listLoading = queries.some((query) => query.isPending);
  const listFetching = queries.some((query) => query.isFetching);
  const listError = queries.some((query) => query.isError);

  const outlookGroups = useQuery({
    queryKey: remoteMailboxKeys.groups('outlook'),
    queryFn: () => listRemoteGroups('outlook'),
    enabled: outlookEnabled
  });
  const gmailGroups = useQuery({
    queryKey: remoteMailboxKeys.groups('gmail'),
    queryFn: () => listRemoteGroups('gmail'),
    enabled: gmailEnabled
  });

  const refresh = useExternalRefreshJobs(enabledFamilies);
  const importJobs = useExternalImportJobs(enabledFamilies);

  const groupsByFamily = useMemo<Record<RemoteFamily, RemoteConnectionGroup[]>>(
    () => ({
      outlook: checkedGroups(outlookGroups.data ?? [], 'outlook'),
      gmail: checkedGroups(gmailGroups.data ?? [], 'gmail')
    }),
    [gmailGroups.data, outlookGroups.data]
  );

  const groupNamesByFamily = useMemo<Record<RemoteFamily, Map<number, string>>>(
    () => ({
      outlook: new Map(groupsByFamily.outlook.map((group) => [group.id, group.name])),
      gmail: new Map(groupsByFamily.gmail.map((group) => [group.id, group.name]))
    }),
    [groupsByFamily]
  );

  const groupNameOf = useCallback(
    (row: RemoteConnection) =>
      row.group_id != null ? groupNamesByFamily[familyOf(row)].get(row.group_id) : undefined,
    [groupNamesByFamily]
  );

  // 切换服务商视图时不沿用上个视图的分组筛选、勾选、弹窗关联对象或翻页位置。
  useEffect(() => {
    setGroupFilter('all');
    setLabelsOpen(false);
    setBulkLabelsOpen(false);
    setDetailTarget(null);
    setPendingRefresh(null);
    setSelectedIds([]);
    setCurrentPage(1);
  }, [activeFilter]);

  const filteredRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return activeRows.filter((row) => {
      if (groupFilter === 'ungrouped') {
        if (row.group_id != null) return false;
      } else if (groupFilter !== 'all') {
        const [targetFamily, rawGroupId] = groupFilter.split(':');
        if (familyOf(row) !== targetFamily || row.group_id !== Number(rawGroupId)) return false;
      }
      if (statusFilter !== 'all' && statusBucketOf(row.status) !== statusFilter) return false;
      if (!query) return true;
      const haystack = [
        row.address,
        row.display_name || '',
        row.note || '',
        groupNameOf(row) || '',
        ...(row.tags ?? []).map((tag) => tag.name)
      ].join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }, [activeRows, groupFilter, groupNameOf, search, statusFilter]);

  const sortedRows = useMemo(() => {
    if (!sortState) return filteredRows;
    const dir = sortState.direction === 'asc' ? 1 : -1;
    return [...filteredRows].sort((a, b) => {
      if (sortState.key === 'account') {
        return a.address.localeCompare(b.address, undefined, { sensitivity: 'base' }) * dir;
      }
      if (sortState.key === 'status') {
        return (statusRank(a.status) - statusRank(b.status)) * dir;
      }
      if (sortState.key === 'lastSync') {
        const ta = a.last_sync_at ? new Date(a.last_sync_at).getTime() : 0;
        const tb = b.last_sync_at ? new Date(b.last_sync_at).getTime() : 0;
        return (ta - tb) * dir;
      }
      return 0;
    });
  }, [filteredRows, sortState]);

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRows = useMemo(
    () => sortedRows.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sortedRows, safePage, pageSize]
  );

  // 所有勾选动作共用本页交集；后台状态更新或重排移出本页的账号也不可操作。
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleSelection = useMemo(
    () => pagedRows.filter((row) => selectedIdSet.has(row.id)),
    [pagedRows, selectedIdSet]
  );
  const selectedRows = listLoading || listError ? [] : visibleSelection;
  const selectedByFamily = partitionIdsByFamily(selectedRows);
  const allOnPageSelected = pagedRows.length > 0 && selectedRows.length === pagedRows.length;
  const someVisibleSelected = selectedRows.length > 0 && !allOnPageSelected;

  const changePage = (nextPage: number) => {
    setSelectedIds([]);
    setCurrentPage(nextPage);
  };

  useEffect(() => {
    if (page !== safePage) {
      setSelectedIds([]);
      setCurrentPage((current) => Math.min(current, safePage));
    } else if (selectedIds.length && (listError || listLoading)) {
      setSelectedIds([]);
    } else if (selectedIds.length !== visibleSelection.length) {
      // 只从最新勾选中移除不可见项，不能在切换服务商清空后写回旧 ID。
      const visible = new Set(visibleSelection.map((row) => row.id));
      setSelectedIds((ids) => ids.filter((id) => visible.has(id)));
    }
  }, [page, safePage, listError, listLoading, selectedIds.length, visibleSelection]);

  useEffect(() => {
    if (selectedRows.length > 0) return;
    setPendingBulkDelete(false);
    setExportOpen(false);
    setBulkLabelsOpen(false);
  }, [selectedRows.length]);

  const invalidateFamilies = useCallback(
    async (families: RemoteFamily[]) => {
      const unique = Array.from(new Set(families));
      await Promise.all(
        unique.map((family) =>
          queryClient.invalidateQueries({ queryKey: ['remote-connections', family] })
        )
      );
    },
    [queryClient]
  );

  const invalidateActive = useCallback(async () => {
    if (!activeFilter) return;
    if (activeFilter === 'all') {
      await invalidateFamilies(enabledFamilies);
      return;
    }
    await invalidateFamilies([activeFilter]);
  }, [activeFilter, enabledFamilies, invalidateFamilies]);

  const syncOne = useMutation({
    mutationFn: (row: RemoteConnection) => syncRemoteConnection(familyOf(row), row.id),
    onSuccess: async (result, row) => {
      const count = storageStopCount(result);
      if (count !== null) toast.warning(labels.pullAllStopped.replace('{count}', String(count)));
      else toast.success(uiCopy.refreshed);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      await invalidateFamilies([familyOf(row)]);
    },
    onError: async (err: Error, row) => {
      const count = partialImportCount(err);
      if (count === null) {
        toast.error(err.message);
        return;
      }
      toast.error(`${err.message} · ${labels.pullAllDone.replace('{count}', String(count))}`);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      await invalidateFamilies([familyOf(row)]);
    }
  });

  const removeOne = useMutation({
    mutationFn: (row: RemoteConnection) => deleteRemoteConnection(familyOf(row), row.id),
    onSuccess: async (_data, row) => {
      setPendingDelete(null);
      setSelectedIds((current) => current.filter((id) => id !== row.id));
      setDeleteAnimating(true);
      try {
        await runDeleteRowsEffect([row.id], { scope: tableContainerRef.current });
      } finally {
        setDeleteAnimating(false);
      }
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.aliases(row.id) });
      await invalidateFamilies([familyOf(row)]);
      toast.success(rm.deletedWithMail);
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkDelete = useMutation({
    mutationFn: async () => {
      if (selectedByFamily.length === 0) {
        return { deletedIds: [] as number[], total: 0, families: [] as RemoteFamily[] };
      }
      const deletedIds: number[] = [];
      let total = 0;
      const families: RemoteFamily[] = [];
      for (const batch of selectedByFamily) {
        families.push(batch.family);
        for (const chunk of chunkIds(batch.ids)) {
          const result = await bulkDeleteRemoteConnections(batch.family, chunk);
          const rows = result.results || [];
          for (const item of rows) {
            if (item.status === 'deleted') {
              deletedIds.push(item.connection_id);
            }
          }
          total += rows.length;
        }
      }
      return { deletedIds, total, families };
    },
    onSuccess: async ({ deletedIds, total, families }) => {
      setPendingBulkDelete(false);
      const removed = new Set(deletedIds);
      setSelectedIds((current) => current.filter((id) => !removed.has(id)));
      if (deletedIds.length > 0) {
        setDeleteAnimating(true);
        try {
          await runDeleteRowsEffect(deletedIds, { scope: tableContainerRef.current });
        } finally {
          setDeleteAnimating(false);
        }
      }
      for (const id of deletedIds) {
        queryClient.removeQueries({ queryKey: remoteMailboxKeys.messages(id) });
        queryClient.removeQueries({ queryKey: remoteMailboxKeys.aliases(id) });
      }
      await invalidateFamilies(families);
      toast.success(rm.bulkDeleted.replace('{deleted}', String(deletedIds.length)).replace('{total}', String(total)));
    },
    onError: (err: Error) => toast.error(err.message)
  });

  // 锁定整个删除请求与 400ms 消散动画窗口，防止动画期间双击重复删除
  const deletingBusy = removeOne.isPending || bulkDelete.isPending || deleteAnimating;

  const toggleSelect = (id: number, checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) return current.includes(id) ? current : [...current, id];
      return current.filter((value) => value !== id);
    });
  };

  const toggleSelectPage = useCallback((checked: boolean) => {
    setSelectedIds(checked ? pagedRows.map((row) => row.id) : []);
  }, [pagedRows]);

  const columns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      header: (
        <input
          type="checkbox"
          checked={allOnPageSelected}
          ref={(el) => {
            if (el) el.indeterminate = someVisibleSelected;
          }}
          aria-label={uiCopy.selectAll}
          disabled={pagedRows.length === 0}
          onChange={(event) => toggleSelectPage(event.target.checked)}
        />
      ),
      width: '2.75rem',
      align: 'center',
      hideable: false,
      mobileBadge: true
    },
    {
      key: 'account',
      header: uiCopy.colAccount,
      viewLabel: uiCopy.colAccount,
      sortLabel: uiCopy.colAccount,
      minWidth: 'clamp(15rem, 30vw, 18rem)',
      hideable: false,
      sortable: true,
      mobileTitle: true
    },
    {
      key: 'status',
      header: uiCopy.colStatus,
      viewLabel: uiCopy.colStatus,
      sortLabel: uiCopy.colStatus,
      align: 'center',
      width: '7.5rem',
      sortable: true,
      mobileBadge: true
    },
    {
      key: 'lastSync',
      header: uiCopy.colLastSync,
      viewLabel: uiCopy.colLastSync,
      sortLabel: uiCopy.colLastSync,
      width: '9rem',
      sortable: true,
      mobilePriority: 1
    },
    {
      key: 'actions',
      role: 'actions',
      header: uiCopy.colActions,
      viewLabel: uiCopy.colActions,
      align: 'right',
      minWidth: '15rem',
      hideable: false
    }
  ], [allOnPageSelected, pagedRows.length, someVisibleSelected, toggleSelectPage, uiCopy.colAccount, uiCopy.colActions, uiCopy.colLastSync, uiCopy.colStatus, uiCopy.selectAll]);

  const currentDetail = detailTarget &&
    (activeFilter === 'all' || activeFilter === familyOf(detailTarget.connection))
    ? activeRows.find((row) => row.id === detailTarget.connection.id) ?? null
    : null;
  const searchLabel = isZh ? '搜索地址、名称、备注、分组或标签' : 'Search address, name, note, group or tag';

  const activeFilterLabel =
    activeFilter === 'all'
      ? uiCopy.providerAll
      : activeFilter
        ? remoteFamilyLabel(activeFilter, text)
        : '';

  const totalSelfBound = outlookRows.length + gmailRows.length;

  const familyOptions = useMemo(() => {
    const perFamily = enabledFamilies.map((family) => {
      const count = family === 'outlook' ? outlookRows.length : gmailRows.length;
      const name = remoteFamilyLabel(family, text);
      return {
        value: family as ProviderFilter,
        label: count > 0 ? `${name} (${count})` : name
      };
    });
    if (enabledFamilies.length > 1) {
      return [
        {
          value: 'all' as ProviderFilter,
          label: totalSelfBound > 0 ? `${uiCopy.providerAll} (${totalSelfBound})` : uiCopy.providerAll
        },
        ...perFamily
      ];
    }
    return perFamily;
  }, [enabledFamilies, gmailRows.length, outlookRows.length, text, totalSelfBound, uiCopy.providerAll]);

  const groupOptions = useMemo(() => {
    const options = [
      { value: 'all', label: uiCopy.groupAll },
      { value: 'ungrouped', label: uiCopy.groupUngrouped }
    ];
    if (activeFilter === 'all') {
      const multi = enabledFamilies.length > 1;
      for (const family of enabledFamilies) {
        const prefix = remoteFamilyLabel(family, text);
        for (const group of groupsByFamily[family]) {
          options.push({
            value: `${family}:${group.id}`,
            label: multi ? `${prefix} · ${group.name}` : group.name
          });
        }
      }
      return options;
    }
    if (activeFilter) {
      for (const group of groupsByFamily[activeFilter]) {
        options.push({
          value: `${activeFilter}:${group.id}`,
          label: group.name
        });
      }
    }
    return options;
  }, [activeFilter, enabledFamilies, groupsByFamily, text, uiCopy.groupAll, uiCopy.groupUngrouped]);

  const hasActiveFilter = search.trim().length > 0 || groupFilter !== 'all' || statusFilter !== 'all';
  const canSwitchDialogFamily = activeFilter === 'all' && enabledFamilies.length > 1;
  const refreshAction = hasActiveFilter
    ? uiCopy.refreshFiltered
    : activeFilter === 'all' ? uiCopy.refreshAll : `${text.common.refresh} ${activeFilterLabel}`;
  // 搜索包含分组名。相关服务商的列表未齐时，不把部分命中当作完整结果。
  const groupsReady = !search.trim() || activeFamilies.every((family) => {
    const query = family === 'outlook' ? outlookGroups : gmailGroups;
    return query.isSuccess && query.fetchStatus === 'idle';
  });
  const accountsReady = mailPlanes.isSuccess && mailPlanes.fetchStatus === 'idle' &&
    queries.every((query) => query.isSuccess && query.fetchStatus === 'idle');
  const refreshReady = accountsReady && groupsReady && filteredRows.length > 0 && !refresh.isPending;
  // 确认期间即使总数未变也不能偷换邮箱；已提交的任务只使用点击时的明确 ID。
  const targetsChanged = pendingRefresh !== null && (
    pendingRefresh.rows.length !== filteredRows.length ||
    pendingRefresh.rows.some((row, i) => row.id !== filteredRows[i].id || familyOf(row) !== familyOf(filteredRows[i]))
  );

  const pageFilterSummary = useMemo(() => {
    const parts: string[] = [];
    if (activeFilter && activeFilter !== 'all') {
      parts.push(remoteFamilyLabel(activeFilter, text));
    } else if (enabledFamilies.length > 1 && (groupFilter === 'all' || groupFilter === 'ungrouped')) {
      parts.push(uiCopy.providerAll);
    }
    if (groupFilter === 'ungrouped') {
      parts.push(uiCopy.groupUngrouped);
    } else if (groupFilter !== 'all') {
      const matched = groupOptions.find((option) => option.value === groupFilter);
      if (matched) parts.push(String(matched.label));
    }
    if (statusFilter !== 'all') {
      const statusText =
        statusFilter === 'healthy'
          ? uiCopy.statusHealthy
          : statusFilter === 'reauth'
            ? uiCopy.statusReauth
            : uiCopy.statusError;
      parts.push(statusText);
    }
    if (search.trim()) {
      parts.push(`“${search.trim()}”`);
    }
    return parts.join(' · ');
  }, [
    activeFilter,
    enabledFamilies.length,
    groupFilter,
    groupOptions,
    search,
    statusFilter,
    text,
    uiCopy.groupUngrouped,
    uiCopy.providerAll,
    uiCopy.statusError,
    uiCopy.statusHealthy,
    uiCopy.statusReauth
  ]);

  // 按当前筛选视图统计只读状态胶囊数量（不随搜索筛选抖动，便于随时掌握全局健康度）
  const accountStats = useMemo(() => {
    let healthy = 0;
    let reauth = 0;
    let error = 0;
    for (const row of activeRows) {
      const bucket = statusBucketOf(row.status);
      if (bucket === 'healthy') healthy += 1;
      else if (bucket === 'reauth') reauth += 1;
      else error += 1;
    }
    return {
      total: activeRows.length,
      healthy,
      reauth,
      error
    };
  }, [activeRows]);

  const resetFilters = () => {
    setSearch('');
    setSelectedFamily('all');
    setGroupFilter('all');
    setStatusFilter('all');
    changePage(1);
  };

  const openCreateDialog = () => {
    setDialogFamily(defaultDialogFamily);
    setCreateOpen(true);
  };

  const openImportDialog = () => {
    setDialogFamily(defaultDialogFamily);
    importJobs.markSeen();
    setImportOpen(true);
  };

  const tableEmptyNode = hasActiveFilter && activeRows.length > 0 ? (
    <div className="external-empty-stage is-compact" role="status" aria-live="polite">
      <p className="external-empty-title">{labels.externalNoMatch}</p>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        onClick={resetFilters}
      >
        {uiCopy.resetFilters}
      </Button>
    </div>
  ) : (
    <div className="external-empty-stage" role="status" aria-live="polite">
      <span className="external-empty-badge" aria-hidden="true">
        <Inbox size={18} />
      </span>
      <p className="external-empty-title">
        {activeFilter === 'all' ? uiCopy.emptyTitleAll : uiCopy.emptyTitle(activeFilterLabel)}
      </p>
      <p className="external-empty-desc">
        {activeFilter === 'all'
          ? uiCopy.emptyDescAll
          : activeFilter === 'outlook'
            ? uiCopy.emptyDescOutlook
            : uiCopy.emptyDescGmail}
      </p>
    </div>
  );

  return (
    <div className="console-list-page external-account-page">
      {/* DawmUI 标准三段式工作台：直接复用 .app-inset，固定页眉与工具栏，仅中间数据表格滚动 */}
      <section className="console-list-shell external-page-card">
        <header className="external-card-head">
          <div className="external-hub-title">
            <h1>{text.page['external-accounts']}</h1>
          </div>
        </header>

        {!activeFilter ? (
          <div className="external-card-body">
            <div className="external-table-box">
              <div className="external-empty-stage" role="status" aria-live="polite">
                <span className="external-empty-badge" aria-hidden="true">
                  <Inbox size={18} />
                </span>
                <p className="external-empty-title">{uiCopy.disabledTitle}</p>
                <p className="external-empty-desc">{uiCopy.disabledDesc}</p>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="external-card-body">
              {/* 工具栏操作筛选结果；勾选时只保留底部的本页操作。 */}
              <div
                className="external-toolbar-box"
                role="toolbar"
                aria-label={uiCopy.toolbarAria}
              >
                <div className="console-list-toolbar-row">
                  <div className="external-toolbar-left">
                    <label className="table-toolbar-search external-toolbar-search">
                      <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                      <input
                        type="search"
                        value={search}
                        onChange={(event) => {
                          setSearch(event.target.value);
                          changePage(1);
                        }}
                        placeholder={searchLabel}
                        aria-label={searchLabel}
                      />
                      {search ? (
                        <button
                          type="button"
                          className="table-toolbar-search-clear"
                          onClick={() => {
                            setSearch('');
                            changePage(1);
                          }}
                          aria-label={text.common.clear}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      ) : null}
                    </label>
                    {familyOptions.length > 0 ? (
                      <SelectDropdown
                        size="sm"
                        className={
                          enabledFamilies.length > 1 && activeFilter !== 'all'
                            ? 'external-status-filter external-provider-filter is-active'
                            : 'external-status-filter external-provider-filter'
                        }
                        value={activeFilter}
                        ariaLabel={uiCopy.tabsAria}
                        onChange={(value) => setSelectedFamily(value as ProviderFilter)}
                        options={familyOptions}
                      />
                    ) : null}
                    <SelectDropdown
                      size="sm"
                      className={
                        groupFilter !== 'all'
                          ? 'external-status-filter external-group-filter is-active'
                          : 'external-status-filter external-group-filter'
                      }
                      value={groupFilter}
                      ariaLabel={uiCopy.groupFilterAria}
                      onChange={(value) => {
                        setGroupFilter(value);
                        changePage(1);
                      }}
                      options={groupOptions}
                    />
                    <SelectDropdown
                      size="sm"
                      className={statusFilter !== 'all' ? 'external-status-filter is-active' : 'external-status-filter'}
                      value={statusFilter}
                      ariaLabel={uiCopy.colStatus}
                      onChange={(value) => {
                        setStatusFilter(value as StatusFilter);
                        changePage(1);
                      }}
                      options={[
                        { value: 'all', label: uiCopy.statusAll },
                        { value: 'healthy', label: uiCopy.statusHealthy },
                        { value: 'reauth', label: uiCopy.statusReauth },
                        { value: 'error', label: uiCopy.statusError }
                      ]}
                    />
                    {hasActiveFilter || (enabledFamilies.length > 1 && activeFilter !== 'all') ? (
                      <button
                        type="button"
                        className="console-toolbar-reset"
                        onClick={resetFilters}
                      >
                        {text.common.reset}
                      </button>
                    ) : null}
                  </div>

                  <div className="external-toolbar-right">
                    <div className="external-toolbar-ops">
                      {selectedRows.length === 0 ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="external-bulk-refresh-trigger"
                          leadingIcon={<RefreshCw size={14} />}
                          disabled={!refreshReady}
                          loading={refresh.isPending}
                          onClick={() => setPendingRefresh({ rows: filteredRows, summary: pageFilterSummary })}
                        >
                          {refreshAction} ({accountsReady && groupsReady ? filteredRows.length : '—'})
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Tag size={14} />}
                        onClick={() => setLabelsOpen(true)}
                      >
                        {uiCopy.groupsAndTags}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className={`external-import-trigger external-progress-btn${importJobs.progress ? ' is-running' : importJobs.hasUnseenCompletion ? ' is-done' : ''}`}
                        leadingIcon={
                          importJobs.progress ? (
                            <RefreshCw size={13} className="motion-safe:animate-spin" />
                          ) : importJobs.hasUnseenCompletion ? (
                            <span className="external-btn-done-dot" aria-hidden="true" />
                          ) : (
                            <Upload size={14} />
                          )
                        }
                        onClick={openImportDialog}
                      >
                        <span className="external-progress-btn-label">
                          {importJobs.progress
                            ? `${uiCopy.importing} ${importJobs.progress.done} / ${importJobs.progress.total}`
                            : importJobs.hasUnseenCompletion
                              ? uiCopy.importDone
                              : uiCopy.batchImport}
                        </span>
                        {importJobs.progress ? (
                          <span className="external-btn-progress-rail" aria-hidden="true">
                            {importJobs.progress.okPct > 0 ? (
                              <span className="is-ok" style={{ width: `${importJobs.progress.okPct}%` }} />
                            ) : null}
                            {importJobs.progress.warnPct > 0 ? (
                              <span className="is-warn" style={{ width: `${importJobs.progress.warnPct}%` }} />
                            ) : null}
                            {importJobs.progress.failPct > 0 ? (
                              <span className="is-fail" style={{ width: `${importJobs.progress.failPct}%` }} />
                            ) : null}
                          </span>
                        ) : null}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        leadingIcon={<Plus size={15} />}
                        data-onboarding-target="external-connect"
                        onClick={openCreateDialog}
                      >
                        {uiCopy.importOne}
                      </Button>
                    </div>
                  </div>
                </div>

                {/* 任务详情独立于当前筛选和勾选，查看进度不会触发刷新。 */}
                <div className="external-toolbar-row-secondary">
                  <div className="external-stat-pills" aria-label={uiCopy.statsAria}>
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-neutral" aria-hidden="true" />
                      <span>{uiCopy.statAll}</span>
                      <strong className="external-stat-value">{accountStats.total}</strong>
                    </span>
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-good" aria-hidden="true" />
                      <span>{uiCopy.statHealthy}</span>
                      <strong className="external-stat-value">{accountStats.healthy}</strong>
                    </span>
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-warn" aria-hidden="true" />
                      <span>{uiCopy.statReauth}</span>
                      <strong className="external-stat-value">{accountStats.reauth}</strong>
                    </span>
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-bad" aria-hidden="true" />
                      <span>{uiCopy.statError}</span>
                      <strong className="external-stat-value">{accountStats.error}</strong>
                    </span>
                    {hasActiveFilter ? (
                      <span className="external-toolbar-match-meta">
                        {isZh
                          ? `已匹配 ${filteredRows.length} / ${activeRows.length}`
                          : `Showing ${filteredRows.length} of ${activeRows.length}`}
                      </span>
                    ) : null}
                  </div>

                  <div className="external-toolbar-maint">
                    {/* 移动卡片不渲染表头，整页只提供一处全选。 */}
                    {pagedRows.length > 0 && !listLoading && !listError ? (
                      <label className="external-mobile-select-page">{columns[0].header}{uiCopy.selectAll}</label>
                    ) : null}
                    {refresh.hasHistory ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className={`external-refresh-jobs-trigger external-progress-btn${refresh.progress ? ' is-running' : ''}`}
                        leadingIcon={refresh.progress
                          ? <RefreshCw size={13} className="motion-safe:animate-spin" />
                          : <History size={14} />}
                        aria-haspopup="dialog"
                        onClick={() => setJobsOpen(true)}
                      >
                        <span className="external-progress-btn-label">
                          {refresh.progress
                            ? `${uiCopy.refreshing} ${refresh.progress.done} / ${refresh.progress.total}`
                            : uiCopy.refreshJobs}
                        </span>
                        {refresh.progress ? (
                          <span className="external-btn-progress-rail" aria-hidden="true">
                            {refresh.progress.okPct > 0 ? (
                              <span className="is-ok" style={{ width: `${refresh.progress.okPct}%` }} />
                            ) : null}
                            {refresh.progress.failPct > 0 ? (
                              <span className="is-fail" style={{ width: `${refresh.progress.failPct}%` }} />
                            ) : null}
                          </span>
                        ) : null}
                      </Button>
                    ) : null}
                    <DataTableViewOptions
                      size="sm"
                      columns={columns}
                      hiddenColumnKeys={hiddenColumns}
                      onHiddenColumnKeysChange={setHiddenColumns}
                      label={text.common.view}
                      menuLabel={text.common.toggleColumns}
                      resetLabel={text.common.reset}
                    />
                    <IconButton
                      title={uiCopy.reloadList}
                      ariaLabel={uiCopy.reloadList}
                      onClick={() => {
                        if (mailPlanes.isError) void mailPlanes.refetch();
                        if (outlookEnabled && outlookGroups.isError) void outlookGroups.refetch();
                        if (gmailEnabled && gmailGroups.isError) void gmailGroups.refetch();
                        void invalidateActive();
                      }}
                      className={listFetching ? 'is-pending' : ''}
                    >
                      <RefreshCw size={14} />
                    </IconButton>
                  </div>
                </div>
              </div>

              {/* 第二块：唯一可滚动的独立圆角数据表格框（粘性表头、骨架屏与克制无重复按钮空态） */}
              <div className="external-table-box" ref={tableContainerRef}>
                <DataTable
                  ariaLabel={`${text.page['external-accounts']} - ${activeFilterLabel}`}
                  columns={columns}
                  hiddenColumnKeys={hiddenColumns}
                  onHiddenColumnKeysChange={setHiddenColumns}
                  sortState={sortState}
                  onSortChange={(nextSort) => {
                    setSortState(nextSort);
                    if (safePage !== 1) changePage(1);
                  }}
                  loading={listLoading}
                  error={listError}
                  onRetry={() => queries.forEach((query) => { void query.refetch(); })}
                  retryPending={listFetching}
                  emptyLabel={tableEmptyNode}
                  rows={pagedRows.map((row) => {
                    const rowFamily = familyOf(row);
                    const rowGroupName = groupNameOf(row);
                    const bucket = statusBucketOf(row.status);
                    const checked = selectedIdSet.has(row.id);
                    const statusClass = bucket === 'healthy' ? 'status-ok' : bucket === 'reauth' ? 'status-warn' : 'status-bad';
                    const statusLabel =
                      bucket === 'healthy'
                        ? labels.externalStatusHealthy
                        : bucket === 'reauth'
                          ? labels.externalStatusReauth
                          : labels.externalStatusError;
                    const isSyncingThis = syncOne.isPending && syncOne.variables?.id === row.id;

                    return {
                      key: row.id,
                      selected: checked,
                      cells: [
                        <input
                          type="checkbox"
                          checked={checked}
                          aria-label={row.address}
                          onChange={(event) => toggleSelect(row.id, event.target.checked)}
                        />,
                        <div className="external-table-account-cell">
                          <div className="external-account-title-line">
                            {activeFilter === 'all' ? (
                              <span className={`external-provider-badge is-${rowFamily}`}>
                                {remoteFamilyLabel(rowFamily, text)}
                              </span>
                            ) : null}
                            <span className="truncate font-mono text-sm font-medium text-[var(--foreground)]">
                              {row.address}
                            </span>
                            {row.display_name && row.display_name !== row.address ? (
                              <span className="truncate text-xs text-[var(--muted)]">{row.display_name}</span>
                            ) : null}
                            {rowGroupName ? (
                              <span className="mail-inline-chip max-w-40 truncate" title={rowGroupName}>
                                {rm.groups} · {rowGroupName}
                              </span>
                            ) : null}
                            {(row.tags ?? []).map((tag) => (
                              <span key={tag.id} className="mail-inline-chip max-w-40 truncate" title={tag.name}>{tag.name}</span>
                            ))}
                          </div>
                          {row.note ? (
                            <div className="external-account-meta-line">
                              <span className="truncate">{row.note}</span>
                            </div>
                          ) : null}
                          {row.last_error ? (
                            <div className="external-account-error">{row.last_error}</div>
                          ) : null}
                        </div>,
                        <span className={`status-pill ${statusClass}`}>{statusLabel}</span>,
                        <span className="text-xs text-[var(--muted)] tabular-nums">
                          {row.last_sync_at
                            ? relativeTime(row.last_sync_at)
                            : uiCopy.neverRefreshed}
                        </span>,
                        <div className="table-actions">
                          <IconButton
                            title={labels.copyAddress}
                            onClick={(event) => {
                              void copy(row.address, {
                                event,
                                toastMessage: labels.addressCopied
                              });
                            }}
                          >
                            <Copy size={14} aria-hidden="true" />
                          </IconButton>
                          <Button
                            size="sm"
                            variant="ghost"
                            leadingIcon={<RefreshCw size={13} className={isSyncingThis ? 'animate-spin' : ''} />}
                            disabled={isSyncingThis}
                            onClick={() => syncOne.mutate(row)}
                          >
                            {labels.externalSyncNow}
                          </Button>
                          <IconButton
                            title={labels.externalEditMeta}
                            onClick={() => setDetailTarget({ connection: row, mode: 'metadata' })}
                          >
                            <SlidersHorizontal size={14} aria-hidden="true" />
                          </IconButton>
                          <IconButton
                            title={labels.externalEditCreds}
                            onClick={() => setDetailTarget({ connection: row, mode: 'credentials' })}
                          >
                            <KeyRound size={14} aria-hidden="true" />
                          </IconButton>
                          <IconButton
                            title={labels.externalEditAliases}
                            onClick={() => setDetailTarget({ connection: row, mode: 'aliases' })}
                          >
                            <Tag size={14} aria-hidden="true" />
                          </IconButton>
                          <IconButton
                            title={text.common.delete}
                            disabled={deletingBusy}
                            onClick={() => {
                              if (!deletingBusy) setPendingDelete(row);
                            }}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </IconButton>
                        </div>
                      ]
                    };
                  })}
                />
              </div>
            </div>

            {/* 第三块：贯通大容器左右的 1px 超细线隔开的全局统一分页器（不套圆角框） */}
            <div className="external-pager-bar">
              <PaginationControls
                className="external-pagination"
                page={safePage}
                totalPages={totalPages}
                totalItems={sortedRows.length}
                onPageChange={changePage}
                rowsPerPage={pageSize}
                rowsPerPageOptions={EXTERNAL_PAGE_SIZE_OPTIONS}
                onRowsPerPageChange={(nextSize) => {
                  setPageSize(nextSize);
                  changePage(1);
                }}
                rowsPerPageLabel={text.common.rowsPerPage}
              />
            </div>
          </>
        )}
      </section>

      {/* 导入单个账号弹窗 */}
      <ConnectionCreateDialog
        open={createOpen && activeFilter !== null}
        config={configOf(canSwitchDialogFamily ? dialogFamily : defaultDialogFamily)}
        availableFamilies={canSwitchDialogFamily ? enabledFamilies : undefined}
        onFamilyChange={canSwitchDialogFamily ? setDialogFamily : undefined}
        onClose={() => setCreateOpen(false)}
      />

      {/* 批量导入账号弹窗 */}
      <BatchImportDialog
        open={importOpen && activeFilter !== null}
        config={configOf(canSwitchDialogFamily ? dialogFamily : defaultDialogFamily)}
        availableFamilies={canSwitchDialogFamily ? enabledFamilies : undefined}
        enabledFamilies={enabledFamilies}
        activeJob={importJobs.activeJob}
        historyJobs={importJobs.jobs}
        onJobStarted={importJobs.upsertJob}
        onJobUpdated={importJobs.upsertJob}
        onRefreshImported={(jobFamily, connectionIds) => {
          refresh.submit([{ family: jobFamily, ids: connectionIds }]);
        }}
        onFamilyChange={canSwitchDialogFamily ? setDialogFamily : undefined}
        onClose={() => setImportOpen(false)}
      />

      <ExportCredentialsDialog
        open={exportOpen && selectedRows.length > 0}
        config={configOf(selectedByFamily[0]?.family ?? defaultDialogFamily)}
        connectionIds={selectedRows.map((row) => row.id)}
        itemsByFamily={selectedByFamily.map((batch) => ({
          config: configOf(batch.family),
          connectionIds: batch.ids
        }))}
        onClose={() => setExportOpen(false)}
      />

      <BulkLabelsDialog
        open={bulkLabelsOpen && selectedRows.length > 0}
        connections={selectedRows}
        onClose={() => setBulkLabelsOpen(false)}
        onOpenManageLabels={() => setLabelsOpen(true)}
      />

      {bulkShareOpen && selectedRows.length > 0 ? (
        <CreateShareLinkDialog
          initialResourceType="remote_connection"
          initialSelectedRemotes={selectedRows}
          lockResourceType
          onClose={() => setBulkShareOpen(false)}
          onCreatedSingle={(link) => {
            setBulkShareOpen(false);
            setShareResultModal({
              rows: [shareLinkToResultRow(link, text, isZh)],
              failed: []
            });
            void queryClient.invalidateQueries({ queryKey: ['share-links'] });
          }}
          onCreatedBatch={(result) => {
            setBulkShareOpen(false);
            setShareResultModal({
              rows: result.items.map((item) => shareLinkToResultRow(item, text, isZh)),
              failed: result.failed || []
            });
            void queryClient.invalidateQueries({ queryKey: ['share-links'] });
          }}
        />
      ) : null}

      {shareResultModal ? (
        <BatchShareResultDialog
          mode="created"
          rows={shareResultModal.rows}
          failed={shareResultModal.failed}
          onClose={() => setShareResultModal(null)}
        />
      ) : null}

      <ConnectionDetailDialog
        mode={detailTarget?.mode ?? null}
        connection={currentDetail}
        config={configOf(currentDetail ? familyOf(currentDetail) : defaultDialogFamily)}
        onClose={() => setDetailTarget(null)}
      />

      {labelsOpen && activeFilter ? (
        <ConnectionLabelsDialog
          family={defaultDialogFamily}
          availableFamilies={enabledFamilies}
          onClose={() => setLabelsOpen(false)}
        />
      ) : null}

      <ConfirmModal
        open={pendingRefresh !== null}
        title={uiCopy.refreshTitle(pendingRefresh?.rows.length ?? 0)}
        description={pendingRefresh?.summary ?? ''}
        confirmText={uiCopy.confirmRefresh}
        confirmDisabled={!refreshReady || targetsChanged}
        onConfirm={() => {
          if (!pendingRefresh || !refreshReady || targetsChanged) return;
          refresh.submit(partitionIdsByFamily(pendingRefresh.rows));
          setPendingRefresh(null);
        }}
        onCancel={() => setPendingRefresh(null)}
      >
        <p className="external-refresh-note" role="status">
          {targetsChanged ? uiCopy.refreshChanged : uiCopy.refreshAcrossPages}
        </p>
      </ConfirmModal>

      {jobsOpen && activeFilter ? (
        <ExternalBulkRefreshDialog open enabledFamilies={enabledFamilies} onClose={() => setJobsOpen(false)} />
      ) : null}

      <ConfirmModal
        open={pendingDelete != null}
        title={rm.deleteConnection}
        description={pendingDelete ? rm.deleteConnectionDesc.replace('{address}', pendingDelete.address) : ''}
        confirmText={rm.deleteConnection}
        cancelText={text.common.cancel}
        danger
        confirmLoading={deletingBusy}
        onConfirm={() => {
          if (pendingDelete && !deletingBusy) removeOne.mutate(pendingDelete);
        }}
        onCancel={() => setPendingDelete(null)}
      />

      <BulkActionDock
        count={selectedRows.length}
        onClear={() => setSelectedIds([])}
        clearLabel={labels.externalClearSelection}
        disabled={deletingBusy}
        ariaLabel={labels.externalSelectedCount.replace('{count}', String(selectedRows.length))}
        className="external-selection-dock"
      >
        <button
          type="button"
          className="bulk-dock-btn is-accent"
          disabled={!accountsReady || refresh.isPending || deletingBusy}
          onClick={() => refresh.submit(selectedByFamily)}
        >
          <RefreshCw size={13} aria-hidden="true" className={refresh.isPending ? 'motion-safe:animate-spin' : undefined} />
          <span>{uiCopy.refreshSelected} ({selectedRows.length})</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          onClick={() => setBulkLabelsOpen(true)}
        >
          <Tags size={13} aria-hidden="true" />
          <span>{uiCopy.bulkLabelsAction}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          onClick={() => setBulkShareOpen(true)}
        >
          <Share2 size={13} aria-hidden="true" />
          <span>{uiCopy.bulkShareAction}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          onClick={() => setExportOpen(true)}
        >
          <Download size={13} aria-hidden="true" />
          <span>{labels.externalExportCreds}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          disabled={deletingBusy}
          onClick={() => {
            if (!deletingBusy) setPendingBulkDelete(true);
          }}
        >
          <Trash2 size={13} aria-hidden="true" />
          <span>{text.common.delete}</span>
        </button>
      </BulkActionDock>

      <ConfirmModal
        open={pendingBulkDelete && selectedRows.length > 0}
        title={rm.bulkDeleteTitle}
        description={rm.bulkDeleteDesc.replace('{count}', String(selectedRows.length))}
        confirmText={rm.bulkDelete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={deletingBusy}
        onConfirm={() => {
          if (!deletingBusy) bulkDelete.mutate();
        }}
        onCancel={() => setPendingBulkDelete(false)}
      />
    </div>
  );
}
