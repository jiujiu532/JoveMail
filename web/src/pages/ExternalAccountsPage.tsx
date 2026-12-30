import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Copy,
  Download,
  History,
  Inbox,
  KeyRound,
  Plus,
  RefreshCw,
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
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  IconButton,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  matchesTimeRange,
  type DataTableColumn,
  type DataTableSortState,
  type DataWorkbenchStatItem
} from '../components/shared';
import { Badge, Button } from '../components/ui';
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
import {
  createRefreshIntentRequestId,
  useExternalRefreshJobs,
  type RefreshBatch,
  type RefreshFamilyOutcome
} from '../features/remote-mailbox/useExternalRefreshJobs';
import {
  bulkDeleteRemoteConnections,
  deleteRemoteConnection,
  listRemoteConnections,
  listRemoteGroups,
  previewExternalAccountsRefresh,
  remoteMailboxKeys,
  syncRemoteConnection
} from '../features/remote-mailbox/remoteMailboxApi';
import { partialImportCount, storageStopCount } from '../features/remote-mailbox/syncOutcome';
import {
  HEALTHY_STATUSES,
  REAUTH_STATUSES,
  type ExternalRefreshPreviewRequest,
  type ExternalRefreshPreviewResponse,
  type RemoteConnection,
  type RemoteConnectionGroup,
  type RemoteFamily
} from '../features/remote-mailbox/types';
import { useMailPlanes } from '../hooks/useMailPlanes';
import { useSessionUser } from '../hooks/useSessionUser';
import { useTableSelection } from '../hooks/useTableSelection';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { useTableViewPreferences } from '../hooks/useTableViewPreferences';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import { runDeleteRowsEffect } from '../lib/feedback';
import { isSelfBoundConnection, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/admin.css';
import '../styles/automation.css';
import '../styles/data-workspace.css';

type StatusFilter = 'all' | 'healthy' | 'reauth' | 'error';
type ProviderFilter = 'all' | RemoteFamily;
type ExternalSortKey = '' | 'account' | 'status' | 'lastSync';

type ExternalAccountFilters = {
  family: ProviderFilter;
  group: string;
  status: StatusFilter;
};

type PendingRefreshState = {
  scopeMode: 'matching' | 'selected';
  summary: string;
  capturedEpoch: number;
  targetSignature: string;
  requestId: string;
  loading: boolean;
  error: string | null;
  staleReason: 'scope_changed' | 'preview_expired' | null;
  preview: ExternalRefreshPreviewResponse | null;
};

const DEFAULT_MANAGED_FAMILIES: RemoteFamily[] = ['outlook', 'gmail'];
const REMOTE_BULK_BATCH_MAX = 50;
const STATUS_FILTER_OPTIONS: readonly StatusFilter[] = ['all', 'healthy', 'reauth', 'error'];
const FAMILY_FILTER_OPTIONS: readonly ProviderFilter[] = ['all', 'outlook', 'gmail'];
const EXTERNAL_SORT_OPTIONS: readonly string[] = ['account', 'status', 'lastSync'];
const DEFAULT_EXTERNAL_FILTERS: ExternalAccountFilters = {
  family: 'all',
  group: 'all',
  status: 'all'
};
const EXTERNAL_FILTER_OPTIONS = {
  family: FAMILY_FILTER_OPTIONS,
  status: STATUS_FILTER_OPTIONS
} as const;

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

function rowsSignature(rows: RemoteConnection[]): string {
  return rows.map((row) => `${familyOf(row)}:${row.id}`).join(',');
}

export function ExternalAccountsPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
  const labels = text.placeholders;
  const rm = text.remoteMailbox;
  const queryClient = useQueryClient();
  const sessionUser = useSessionUser();
  const accountScope = sessionUser?.id != null ? `u${sessionUser.id}` : 'anon';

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

  const urlState = useTableUrlState<ExternalAccountFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_EXTERNAL_FILTERS,
    filterOptions: EXTERNAL_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: '',
    defaultDirection: 'asc',
    sortOptions: EXTERNAL_SORT_OPTIONS
  });

  const selectedFamily = urlState.filters.family;
  const groupFilter = urlState.filters.group;
  const statusFilter = urlState.filters.status;
  const search = urlState.search;
  const page = urlState.page;
  const pageSize = urlState.pageSize;

  const sortState = useMemo<DataTableSortState | null>(() => {
    const key = urlState.sort as ExternalSortKey;
    if (!key || !EXTERNAL_SORT_OPTIONS.includes(key)) return null;
    return { key, direction: urlState.direction };
  }, [urlState.direction, urlState.sort]);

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
  const [pendingRefresh, setPendingRefresh] = useState<PendingRefreshState | null>(null);
  const [detailTarget, setDetailTarget] = useState<{ connection: RemoteConnection; mode: ConnectionDetailMode } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RemoteConnection | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  const [deleteAnimating, setDeleteAnimating] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);
  const tableContainerRef = useRef<HTMLDivElement | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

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
            refreshPreviewLoadingTitle: '正在向服务端预览刷新范围…',
            refreshPreviewLoading: '正在按当前权限、服务商和筛选条件计算可执行账号范围…',
            refreshPreviewFailed: '服务端预览刷新范围失败，请重试。',
            refreshRetryPreview: '重新预览',
            refreshRetryNoTargets: '当前已无可刷新目标，请关闭弹窗后重新选择或调整筛选条件。',
            refreshRetryNotReady: '目标列表尚未就绪，暂无法重新预览，请稍后再试。',
            refreshAcrossPages: '包含所有分页，刷新将在后台按服务商分组独立执行。',
            refreshSelectedNote: '仅刷新当前已选账号，按服务商分组独立执行。',
            refreshChanged: '目标名单或当前勾选已变化，请重新预览确认。',
            refreshScopeStale: '目标名单已变化或预览已过期，请重新预览确认。',
            refreshCrossPageBlocked: (limit: number) =>
              `当前服务端未启用单服务商超过 ${limit} 个账号的跨页批量刷新。请缩小筛选条件，或在当前页勾选最多 ${limit} 个账号后使用「刷新所选」。`,
            refreshNoEligible: '服务端预览显示当前范围内没有可刷新的账号。',
            refreshPreviewMatched: (matched: number, eligible: number) =>
              `服务端预览：匹配 ${matched} 个 · 可执行 ${eligible} 个`,
            refreshPreviewRejected: (count: number) => `已排除 ${count} 个不可刷新账号`,
            refreshExceedsBatch: (limit: number) => `超过单批上限 ${limit}`,
            confirmRefresh: '确认刷新',
            intentPanelTitle: '刷新任务提交结果',
            intentIdLabel: '意图号',
            intentViewJobs: '查看刷新任务',
            intentReconcile: '按意图号复核',
            intentRetrySame: '以同一意图号重试',
            intentFreshPreview: '重新预览',
            intentCreated: (jobId?: number) => `已提交刷新任务${jobId ? ` #${jobId}` : ''}`,
            intentReconciled: (jobId?: number) =>
              `已通过同一意图号复核并关联任务${jobId ? ` #${jobId}` : ''}（未重复创建）`,
            intentRejected: (err?: string) => (err ? `提交被拒绝：${err}` : '提交被服务端拒绝'),
            intentConflict: (err?: string) =>
              `意图号参数冲突（409 IDEMPOTENCY_CONFLICT）${err ? `：${err}` : ''}，需重新预览后再提交`,
            intentScopeStale: (code: 'scope_changed' | 'preview_expired') =>
              code === 'preview_expired'
                ? '目标名单已变化或预览已过期（409 PREVIEW_EXPIRED），请重新预览确认'
                : '目标名单已变化或预览已过期（409 TARGET_SCOPE_CHANGED），请重新预览确认',
            intentUncertain: '回执未确认（网络或服务异常），请先按意图号复核，勿重复新建',
            intentMissing: '服务端未查到该意图号任务，可使用同一意图号重试',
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
            refreshPreviewLoadingTitle: 'Previewing refresh scope…',
            refreshPreviewLoading: 'Calculating eligible accounts per provider on the server…',
            refreshPreviewFailed: 'Failed to preview refresh scope. Please try again.',
            refreshRetryPreview: 'Retry preview',
            refreshRetryNoTargets: 'No refreshable targets remain in this scope. Close this dialog and update your selection or filters.',
            refreshRetryNotReady: 'The target list is not ready yet. Please wait and try again.',
            refreshAcrossPages: 'Includes all pages. Refresh jobs will run per provider in the background.',
            refreshSelectedNote: 'Refreshes only the selected accounts, split by provider.',
            refreshChanged: 'The target list or selection changed. Preview again to confirm.',
            refreshScopeStale: 'The target list changed or the preview expired. Preview again to confirm.',
            refreshCrossPageBlocked: (limit: number) =>
              `Cross-page batch refresh exceeding ${limit} accounts per provider is not enabled on this server. Narrow your filters or select up to ${limit} accounts on the current page and use "Refresh selected".`,
            refreshNoEligible: 'Server preview returned no eligible accounts in this scope.',
            refreshPreviewMatched: (matched: number, eligible: number) =>
              `Server preview: ${matched} matched · ${eligible} eligible`,
            refreshPreviewRejected: (count: number) => `${count} ineligible accounts excluded`,
            refreshExceedsBatch: (limit: number) => `Exceeds batch limit ${limit}`,
            confirmRefresh: 'Confirm refresh',
            intentPanelTitle: 'Refresh submission status',
            intentIdLabel: 'Intent ID',
            intentViewJobs: 'View refresh jobs',
            intentReconcile: 'Verify by intent ID',
            intentRetrySame: 'Retry with same intent',
            intentFreshPreview: 'Preview again',
            intentCreated: (jobId?: number) => `Queued job${jobId ? ` #${jobId}` : ''}`,
            intentReconciled: (jobId?: number) =>
              `Verified by intent ID and attached job${jobId ? ` #${jobId}` : ''} (no duplicate created)`,
            intentRejected: (err?: string) => (err ? `Rejected: ${err}` : 'Rejected by server'),
            intentConflict: (err?: string) =>
              `Idempotency conflict (409 IDEMPOTENCY_CONFLICT)${err ? `: ${err}` : ''}. Start a fresh preview.`,
            intentScopeStale: (code: 'scope_changed' | 'preview_expired') =>
              code === 'preview_expired'
                ? 'Target list changed or preview expired (409 PREVIEW_EXPIRED). Preview again to confirm.'
                : 'Target list changed or preview expired (409 TARGET_SCOPE_CHANGED). Preview again to confirm.',
            intentUncertain: 'Receipt unconfirmed (network/server error). Verify by intent ID before retrying.',
            intentMissing: 'No server job found for this intent ID. You may retry with the same intent.',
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
  const queries = activeFamilies.map((family) => (family === 'outlook' ? outlookConnections : gmailConnections));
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

  // 切换服务商视图时不沿用上个视图的弹窗关联对象或预览确认态。
  useEffect(() => {
    previewAbortRef.current?.abort();
    setLabelsOpen(false);
    setBulkLabelsOpen(false);
    setDetailTarget(null);
    setPendingRefresh(null);
  }, [activeFilter]);

  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
    };
  }, []);

  const filteredRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return activeRows.filter((row) => {
      if (urlState.timeRange && (!row.created_at || !matchesTimeRange(row.created_at, urlState.timeRange))) {
        return false;
      }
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
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [activeRows, groupFilter, groupNameOf, search, statusFilter, urlState.timeRange]);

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

  useEffect(() => {
    if (!listLoading && page > totalPages) {
      urlState.clampPage(totalPages);
    }
  }, [listLoading, page, totalPages, urlState]);

  // 搜索包含分组名。相关服务商的列表未齐时，不把部分命中当作完整结果。
  const groupsReady =
    !search.trim() ||
    activeFamilies.every((family) => {
      const query = family === 'outlook' ? outlookGroups : gmailGroups;
      return query.isSuccess && query.fetchStatus === 'idle';
    });
  const accountsReady =
    mailPlanes.isSuccess &&
    mailPlanes.fetchStatus === 'idle' &&
    queries.every((query) => query.isSuccess && query.fetchStatus === 'idle');

  const selectionScopeKey = [
    accountScope,
    activeFilter ?? 'none',
    groupFilter,
    statusFilter,
    search,
    urlState.createdFrom,
    urlState.createdBefore,
    urlState.sort,
    urlState.direction,
    safePage,
    pageSize
  ].join('|');

  const pageItemIds = useMemo(() => pagedRows.map((row) => row.id), [pagedRows]);

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: accountsReady && groupsReady ? filteredRows.length : null,
    scopeKey: selectionScopeKey,
    loading: listLoading,
    error: listError,
    scopeActionsPaused: urlState.scopeActionsPaused,
    onMembersInvalidated: () => {
      setPendingBulkDelete(false);
      setExportOpen(false);
      setBulkLabelsOpen(false);
      setBulkShareOpen(false);
    }
  });

  const selectedRows = useMemo(
    () => (listLoading || listError ? [] : pagedRows.filter((row) => selection.isSelected(row.id))),
    [listError, listLoading, pagedRows, selection]
  );
  const selectedByFamily = useMemo(() => partitionIdsByFamily(selectedRows), [selectedRows]);

  useEffect(() => {
    if (selectedRows.length > 0) return;
    setPendingBulkDelete(false);
    setExportOpen(false);
    setBulkLabelsOpen(false);
    setBulkShareOpen(false);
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
      if (selection.isSelected(row.id)) {
        selection.toggleRow(row.id);
      }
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
      selection.clearSelection();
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

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'select',
        header: (
          <input
            type="checkbox"
            checked={selection.allPageSelected}
            ref={(el) => {
              if (el) el.indeterminate = selection.somePageSelected;
            }}
            aria-label={uiCopy.selectAll}
            disabled={pagedRows.length === 0}
            onChange={() => selection.toggleAllOnPage()}
          />
        ),
        width: '2.75rem',
        align: 'center',
        hideable: false,
        lockedOrder: true,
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
        hideable: false,
        lockedOrder: true
      }
    ],
    [
      pagedRows.length,
      selection,
      uiCopy.colAccount,
      uiCopy.colActions,
      uiCopy.colLastSync,
      uiCopy.colStatus,
      uiCopy.selectAll
    ]
  );

  const viewPrefColumns = useMemo(
    () =>
      columns.map((col) => ({
        key: col.key,
        role: col.role,
        hideable: col.hideable,
        lockedOrder: col.lockedOrder,
        minWidthPx: col.minWidthPx,
        maxWidthPx: col.maxWidthPx
      })),
    [columns]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'external-accounts',
    mode: 'workspace',
    userId: sessionUser?.id ?? null,
    columns: viewPrefColumns
  });

  const currentDetail =
    detailTarget && (activeFilter === 'all' || activeFilter === familyOf(detailTarget.connection))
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

  const hasActiveFilter =
    search.trim().length > 0 ||
    groupFilter !== 'all' ||
    statusFilter !== 'all' ||
    Boolean(urlState.timeRange);
  const canSwitchDialogFamily = activeFilter === 'all' && enabledFamilies.length > 1;
  const refreshAction = hasActiveFilter
    ? uiCopy.refreshFiltered
    : activeFilter === 'all'
      ? uiCopy.refreshAll
      : `${text.common.refresh} ${activeFilterLabel}`;
  const refreshReady =
    accountsReady &&
    groupsReady &&
    filteredRows.length > 0 &&
    !refresh.isPending &&
    !urlState.scopeActionsPaused;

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

  const buildPreviewRequest = useCallback(
    (scopeMode: 'matching' | 'selected'): ExternalRefreshPreviewRequest => {
      if (scopeMode === 'selected') {
        const req: ExternalRefreshPreviewRequest = {
          scope_mode: 'selected',
          connection_ids: selectedRows.map((row) => row.id)
        };
        if (activeFilter && activeFilter !== 'all') {
          req.family = activeFilter;
        }
        return req;
      }
      const req: ExternalRefreshPreviewRequest = {
        scope_mode: 'matching'
      };
      if (activeFilter && activeFilter !== 'all') {
        req.family = activeFilter;
      }
      if (groupFilter === 'ungrouped') {
        req.ungrouped = true;
      } else if (groupFilter !== 'all') {
        const [targetFamily, rawGroupId] = groupFilter.split(':');
        const parsedGroupId = Number(rawGroupId);
        if (Number.isFinite(parsedGroupId) && parsedGroupId > 0) {
          req.group_id = parsedGroupId;
          if (!req.family && (targetFamily === 'gmail' || targetFamily === 'outlook')) {
            req.family = targetFamily;
          }
        }
      }
      if (statusFilter !== 'all') {
        req.status = statusFilter;
      }
      if (search.trim()) {
        req.q = search.trim();
      }
      if (urlState.createdFrom) {
        req.created_from = urlState.createdFrom;
      }
      if (urlState.createdBefore) {
        req.created_before = urlState.createdBefore;
      }
      return req;
    },
    [
      activeFilter,
      groupFilter,
      search,
      selectedRows,
      statusFilter,
      urlState.createdBefore,
      urlState.createdFrom
    ]
  );

  const openRefreshPreview = useCallback(
    async (scopeMode: 'matching' | 'selected') => {
      if (scopeMode === 'matching' && !refreshReady) return;
      if (scopeMode === 'selected' && (!selection.canRunSelectionAction || !accountsReady || refresh.isPending)) {
        return;
      }

      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;

      const targetRows = scopeMode === 'selected' ? selectedRows : filteredRows;
      const summary =
        scopeMode === 'selected'
          ? isZh
            ? `已选 ${selectedRows.length} 个账号`
            : `${selectedRows.length} selected accounts`
          : pageFilterSummary;
      const requestId = createRefreshIntentRequestId();
      const targetSignature = rowsSignature(targetRows);
      const capturedEpoch = selection.selectionEpoch;

      setPendingRefresh({
        scopeMode,
        summary,
        capturedEpoch,
        targetSignature,
        requestId,
        loading: true,
        error: null,
        staleReason: null,
        preview: null
      });

      try {
        const preview = await previewExternalAccountsRefresh(buildPreviewRequest(scopeMode), {
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        setPendingRefresh((current) =>
          current && current.requestId === requestId
            ? { ...current, loading: false, error: null, staleReason: null, preview }
            : current
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error && err.message ? err.message : uiCopy.refreshPreviewFailed;
        setPendingRefresh((current) =>
          current && current.requestId === requestId
            ? { ...current, loading: false, error: message, staleReason: null, preview: null }
            : current
        );
      }
    },
    [
      accountsReady,
      buildPreviewRequest,
      filteredRows,
      isZh,
      pageFilterSummary,
      refresh.isPending,
      refreshReady,
      selectedRows,
      selection.canRunSelectionAction,
      selection.selectionEpoch,
      uiCopy.refreshPreviewFailed
    ]
  );

  const closePendingRefresh = useCallback(() => {
    previewAbortRef.current?.abort();
    setPendingRefresh(null);
  }, []);

  // 确认期间即使总数未变也不能偷换邮箱；已提交的任务只使用预览返回的明确 ID 与同一意图号。
  const targetsChanged = useMemo(() => {
    if (!pendingRefresh) return false;
    if (pendingRefresh.scopeMode === 'selected') {
      return (
        !selection.isEpochCurrent(pendingRefresh.capturedEpoch) ||
        rowsSignature(selectedRows) !== pendingRefresh.targetSignature
      );
    }
    return rowsSignature(filteredRows) !== pendingRefresh.targetSignature;
  }, [filteredRows, pendingRefresh, selectedRows, selection]);

  const previewData = pendingRefresh?.preview ?? null;
  const crossPageBlocked = Boolean(
    previewData &&
      !previewData.cross_page_execution_supported &&
      previewData.groups.some((group) => group.exceeds_single_batch)
  );
  const previewBatches = useMemo<RefreshBatch[]>(() => {
    if (!previewData) return [];
    const previewToken = previewData.preview_token?.trim() || undefined;
    return previewData.groups
      .filter((group) => (previewToken ? group.eligible_count > 0 : group.connection_ids.length > 0))
      .map((group) => ({
        family: group.family,
        ids: group.connection_ids,
        previewToken,
        eligibleCount: group.eligible_count
      }));
  }, [previewData]);
  const canRetryPendingPreview = useMemo(() => {
    if (!pendingRefresh || pendingRefresh.loading || refresh.isPending || urlState.scopeActionsPaused) {
      return false;
    }
    if (pendingRefresh.scopeMode === 'selected') {
      return selection.canRunSelectionAction && selectedRows.length > 0 && accountsReady;
    }
    return accountsReady && groupsReady && filteredRows.length > 0;
  }, [
    accountsReady,
    filteredRows.length,
    groupsReady,
    pendingRefresh,
    refresh.isPending,
    selectedRows.length,
    selection.canRunSelectionAction,
    urlState.scopeActionsPaused
  ]);

  const pendingPreviewHasNoTargets = useMemo(() => {
    if (!pendingRefresh) return false;
    return pendingRefresh.scopeMode === 'selected'
      ? selectedRows.length === 0
      : filteredRows.length === 0;
  }, [filteredRows.length, pendingRefresh, selectedRows.length]);

  const confirmRefreshDisabled =
    !pendingRefresh ||
    pendingRefresh.loading ||
    Boolean(pendingRefresh.error) ||
    Boolean(pendingRefresh.staleReason) ||
    !previewData ||
    previewData.eligible_count <= 0 ||
    previewBatches.length === 0 ||
    crossPageBlocked ||
    targetsChanged ||
    refresh.isPending ||
    urlState.scopeActionsPaused;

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

  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'all', label: uiCopy.statAll, value: accountStats.total, tone: 'neutral' },
      { key: 'healthy', label: uiCopy.statHealthy, value: accountStats.healthy, tone: 'good' },
      { key: 'reauth', label: uiCopy.statReauth, value: accountStats.reauth, tone: 'warn' },
      { key: 'error', label: uiCopy.statError, value: accountStats.error, tone: 'bad' }
    ],
    [
      accountStats.error,
      accountStats.healthy,
      accountStats.reauth,
      accountStats.total,
      uiCopy.statAll,
      uiCopy.statError,
      uiCopy.statHealthy,
      uiCopy.statReauth
    ]
  );

  const resetFilters = () => {
    urlState.resetAll();
    setResetVersion((v) => v + 1);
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

  const renderIntentOutcomeRow = (outcome: RefreshFamilyOutcome) => {
    const familyLabel = remoteFamilyLabel(outcome.family, text);
    let badgeVariant: 'success' | 'warning' | 'danger' | 'secondary';
    let message: string;
    if (outcome.status === 'created') {
      badgeVariant = 'success';
      message = uiCopy.intentCreated(outcome.job?.id);
    } else if (outcome.status === 'reconciled') {
      badgeVariant = 'success';
      message = uiCopy.intentReconciled(outcome.job?.id);
    } else if (outcome.status === 'conflict') {
      badgeVariant = 'danger';
      message = uiCopy.intentConflict(outcome.error);
    } else if (outcome.status === 'scope_changed' || outcome.status === 'preview_expired') {
      badgeVariant = 'danger';
      message = uiCopy.intentScopeStale(outcome.status);
    } else if (outcome.status === 'rejected') {
      badgeVariant = 'danger';
      message = uiCopy.intentRejected(outcome.error);
    } else if (outcome.status === 'uncertain') {
      badgeVariant = 'warning';
      message = uiCopy.intentUncertain;
    } else {
      badgeVariant = 'warning';
      message = uiCopy.intentMissing;
    }

    return (
      <div
        key={outcome.family}
        data-intent-family={outcome.family}
        data-intent-status={outcome.status}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
          flexWrap: 'wrap',
          paddingTop: '0.375rem'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <Badge size="sm" variant={badgeVariant}>{familyLabel}</Badge>
          <span style={{ fontSize: '0.8125rem' }}>{message}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          {outcome.status === 'uncertain' ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={refresh.isReconciling}
              onClick={() => refresh.reconcileFamily(outcome.family)}
            >
              {uiCopy.intentReconcile}
            </Button>
          ) : null}
          {outcome.status === 'rejected' || outcome.status === 'unconfirmed_missing' ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={refresh.isRetrying || refresh.isReconciling}
              onClick={() => refresh.retryFamilyWithSameIntent(outcome.family)}
            >
              {uiCopy.intentRetrySame}
            </Button>
          ) : null}
          {outcome.status === 'conflict' ||
          outcome.status === 'scope_changed' ||
          outcome.status === 'preview_expired' ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                const retryScope = refresh.lastIntent?.scopeMode ?? 'matching';
                refresh.clearIntent();
                void openRefreshPreview(retryScope);
              }}
            >
              {uiCopy.intentFreshPreview}
            </Button>
          ) : null}
        </div>
      </div>
    );
  };

  const tableEmptyNode =
    hasActiveFilter && activeRows.length > 0 ? (
      <div className="external-empty-stage is-compact" role="status" aria-live="polite">
        <p className="external-empty-title">{labels.externalNoMatch}</p>
        <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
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
              {/* T05 双行工作台工具栏：按条件匹配刷新与底部所选刷新双入口始终并存，互不隐藏 */}
              <DataWorkbenchToolbar
                className="external-toolbar-box"
                ariaLabel={uiCopy.toolbarAria}
                scopeNotice={
                  urlState.missingSearchKeyword || urlState.queryScopeDegraded
                    ? {
                        missingSearchKeyword: urlState.missingSearchKeyword,
                        queryScopeDegraded: urlState.queryScopeDegraded,
                        onConfirmBroadenedScope: urlState.confirmBroadenedScope
                      }
                    : undefined
                }
                timeRange={
                  <DateTimeRangePicker
                    value={urlState.timeRange}
                    onChange={(nextRange) => urlState.setTimeRange(nextRange)}
                  />
                }
                search={{
                  value: search,
                  resetVersion,
                  onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
                  placeholder: searchLabel,
                  ariaLabel: searchLabel
                }}
                filters={
                  <>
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
                        onChange={(value) => {
                          const nextFamily = value as ProviderFilter;
                          urlState.setFilters({
                            ...urlState.filters,
                            family: nextFamily,
                            group: 'all'
                          });
                        }}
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
                      onChange={(value) => urlState.setFilter('group', value)}
                      options={groupOptions}
                    />
                    <SelectDropdown
                      size="sm"
                      className={
                        statusFilter !== 'all'
                          ? 'external-status-filter is-active'
                          : 'external-status-filter'
                      }
                      value={statusFilter}
                      ariaLabel={uiCopy.colStatus}
                      onChange={(value) => urlState.setFilter('status', value as StatusFilter)}
                      options={[
                        { value: 'all', label: uiCopy.statusAll },
                        { value: 'healthy', label: uiCopy.statusHealthy },
                        { value: 'reauth', label: uiCopy.statusReauth },
                        { value: 'error', label: uiCopy.statusError }
                      ]}
                    />
                  </>
                }
                hasActiveFilters={hasActiveFilter || (enabledFamilies.length > 1 && activeFilter !== 'all')}
                onReset={resetFilters}
                resetLabel={text.common.reset}
                scopeAction={{
                  label: refreshAction,
                  matchingCount: selection.matchingCount,
                  disabled: !refreshReady,
                  loading:
                    refresh.isPending ||
                    Boolean(pendingRefresh?.loading && pendingRefresh.scopeMode === 'matching'),
                  icon: <RefreshCw size={13} aria-hidden="true" />,
                  onClick: () => {
                    void openRefreshPreview('matching');
                  }
                }}
                actions={
                  <>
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
                  </>
                }
                primaryAction={
                  <Button
                    variant="primary"
                    size="sm"
                    leadingIcon={<Plus size={15} />}
                    data-onboarding-target="external-connect"
                    onClick={openCreateDialog}
                  >
                    {uiCopy.importOne}
                  </Button>
                }
                stats={statItems}
                statsAriaLabel={uiCopy.statsAria}
                statsUnavailable={listError}
                statsExtra={
                  hasActiveFilter ? (
                    <span className="external-toolbar-match-meta">
                      {isZh
                        ? `已匹配 ${filteredRows.length} / ${activeRows.length}`
                        : `Showing ${filteredRows.length} of ${activeRows.length}`}
                    </span>
                  ) : null
                }
                refreshing={listFetching && !listLoading}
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
                  />
                }
                onRefresh={() => {
                  if (mailPlanes.isError) void mailPlanes.refetch();
                  if (outlookEnabled && outlookGroups.isError) void outlookGroups.refetch();
                  if (gmailEnabled && gmailGroups.isError) void gmailGroups.refetch();
                  void invalidateActive();
                }}
                refreshLabel={uiCopy.reloadList}
                maintenanceExtra={
                  <>
                    {/* 移动卡片不渲染表头，整页只提供一处全选。 */}
                    {pagedRows.length > 0 && !listLoading && !listError ? (
                      <label className="external-mobile-select-page">
                        {columns[0].header}
                        {uiCopy.selectAll}
                      </label>
                    ) : null}
                    {refresh.hasHistory ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className={`external-refresh-jobs-trigger external-progress-btn${refresh.progress ? ' is-running' : ''}`}
                        leadingIcon={
                          refresh.progress ? (
                            <RefreshCw size={13} className="motion-safe:animate-spin" />
                          ) : (
                            <History size={14} />
                          )
                        }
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
                  </>
                }
              />

              {/* 跨服务商刷新提交/丢回执复核状态栏（按厂商独立展示，不自动重发 POST） */}
              {refresh.lastIntent ? (
                <div
                  role="region"
                  aria-label={uiCopy.intentPanelTitle}
                  data-refresh-intent-panel="true"
                  data-intent-request-id={refresh.lastIntent.requestId}
                  style={{
                    marginBottom: '0.75rem',
                    padding: '0.75rem 0.875rem',
                    borderRadius: 'var(--radius-md, 0.5rem)',
                    border: '1px solid var(--border)',
                    background: 'var(--surface-subtle, var(--surface))'
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      flexWrap: 'wrap',
                      marginBottom: '0.25rem'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '0.875rem' }}>{uiCopy.intentPanelTitle}</strong>
                      <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
                        {uiCopy.intentIdLabel}: <code>{refresh.lastIntent.requestId}</code>
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <Button size="sm" variant="ghost" onClick={() => setJobsOpen(true)}>
                        {uiCopy.intentViewJobs}
                      </Button>
                      <IconButton
                        title={text.common.close}
                        ariaLabel={text.common.close}
                        onClick={() => refresh.clearIntent()}
                      >
                        <X size={14} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                  {refresh.lastIntent.outcomes.map(renderIntentOutcomeRow)}
                </div>
              ) : null}

              {/* 第二块：唯一可滚动的独立圆角数据表格框（粘性表头、骨架屏与克制无重复按钮空态） */}
              <div className="external-table-box" ref={tableContainerRef}>
                <DataTable
                  ariaLabel={`${text.page['external-accounts']} - ${activeFilterLabel}`}
                  columns={columns}
                  hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
                  onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
                  columnOrder={viewPrefs.columnOrder}
                  columnWidths={viewPrefs.columnWidths}
                  density={viewPrefs.density}
                  sortState={sortState}
                  onSortChange={(nextSort) => {
                    urlState.setSort(nextSort.key, nextSort.direction, { resetPage: safePage !== 1 });
                  }}
                  loading={listLoading}
                  refreshing={listFetching && !listLoading}
                  error={listError}
                  onRetry={() => {
                    queries.forEach((query) => {
                      void query.refetch();
                    });
                  }}
                  retryPending={listFetching}
                  emptyLabel={tableEmptyNode}
                  rows={pagedRows.map((row) => {
                    const rowFamily = familyOf(row);
                    const rowGroupName = groupNameOf(row);
                    const bucket = statusBucketOf(row.status);
                    const checked = selection.isSelected(row.id);
                    const statusClass =
                      bucket === 'healthy' ? 'status-ok' : bucket === 'reauth' ? 'status-warn' : 'status-bad';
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
                          onChange={(event) =>
                            selection.toggleRow(row.id, {
                              shiftKey: (event.nativeEvent as MouseEvent).shiftKey
                            })
                          }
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
                              <span key={tag.id} className="mail-inline-chip max-w-40 truncate" title={tag.name}>
                                {tag.name}
                              </span>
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
                          {row.last_sync_at ? relativeTime(row.last_sync_at) : uiCopy.neverRefreshed}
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

            {/* 第三块：贯通大容器左右的 1px 超细线隔开的全局统一分页器（50/200/500，默认 50） */}
            <div className="external-pager-bar">
              <PaginationControls
                className="external-pagination"
                page={safePage}
                totalPages={totalPages}
                totalItems={sortedRows.length}
                onPageChange={(nextPage) => urlState.setPage(nextPage)}
                rowsPerPage={pageSize}
                rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
                onRowsPerPageChange={(nextSize) => urlState.setPageSize(nextSize)}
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
          refresh.submit({
            requestId: createRefreshIntentRequestId(),
            batches: [{ family: jobFamily, ids: connectionIds }]
          });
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
        title={
          pendingRefresh?.loading
            ? uiCopy.refreshPreviewLoadingTitle
            : uiCopy.refreshTitle(previewData?.eligible_count ?? 0)
        }
        description={pendingRefresh?.summary ?? ''}
        confirmText={uiCopy.confirmRefresh}
        confirmDisabled={confirmRefreshDisabled}
        confirmLoading={refresh.isPending}
        onConfirm={() => {
          if (!pendingRefresh || confirmRefreshDisabled) return;
          const capturedRequestId = pendingRefresh.requestId;
          void refresh
            .submitAsync({
              requestId: capturedRequestId,
              scopeMode: pendingRefresh.scopeMode,
              batches: previewBatches
            })
            .then((result) => {
              if (!result) return;
              const allScopeStale =
                result.outcomes.length > 0 &&
                result.outcomes.every(
                  (item) => item.status === 'scope_changed' || item.status === 'preview_expired'
                );
              const anySucceeded = result.outcomes.some(
                (item) => item.status === 'created' || item.status === 'reconciled'
              );
              if (allScopeStale && !anySucceeded) {
                const staleStatus = result.outcomes.some(
                  (item) => item.status === 'preview_expired'
                )
                  ? 'preview_expired'
                  : 'scope_changed';
                setPendingRefresh((current) =>
                  current && current.requestId === capturedRequestId
                    ? {
                        ...current,
                        staleReason: staleStatus
                      }
                    : current
                );
                return;
              }
              setPendingRefresh((current) =>
                current && current.requestId === capturedRequestId ? null : current
              );
            });
        }}
        onCancel={closePendingRefresh}
      >
        {pendingRefresh?.loading ? (
          <p className="external-refresh-note" role="status">
            {uiCopy.refreshPreviewLoading}
          </p>
        ) : pendingRefresh?.error ? (
          <div role="alert" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <p className="external-refresh-note">{pendingRefresh.error}</p>
            {!canRetryPendingPreview ? (
              <p className="external-refresh-note" data-refresh-retry-disabled-hint="true">
                {pendingPreviewHasNoTargets ? uiCopy.refreshRetryNoTargets : uiCopy.refreshRetryNotReady}
              </p>
            ) : null}
            <div>
              <Button
                size="sm"
                variant="secondary"
                disabled={!canRetryPendingPreview}
                onClick={() => void openRefreshPreview(pendingRefresh.scopeMode)}
              >
                {uiCopy.refreshRetryPreview}
              </Button>
            </div>
          </div>
        ) : previewData ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <p className="external-refresh-note" role="status" data-preview-summary="true">
              {uiCopy.refreshPreviewMatched(previewData.total_matched, previewData.eligible_count)}
              {previewData.rejected_count > 0
                ? ` · ${uiCopy.refreshPreviewRejected(previewData.rejected_count)}`
                : ''}
            </p>
            {previewData.groups.length > 0 ? (
              <div
                data-preview-groups="true"
                style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}
              >
                {previewData.groups.map((group) => {
                  const blockedGroup = !previewData.cross_page_execution_supported && group.exceeds_single_batch;
                  return (
                    <Badge
                      key={group.family}
                      size="sm"
                      variant={blockedGroup ? 'warning' : 'secondary'}
                    >
                      {remoteFamilyLabel(group.family, text)}: {group.eligible_count}
                      {blockedGroup
                        ? ` (${uiCopy.refreshExceedsBatch(previewData.max_batch_size)})`
                        : ''}
                    </Badge>
                  );
                })}
              </div>
            ) : null}
            {targetsChanged || pendingRefresh?.staleReason ? (
              <div
                role="alert"
                data-refresh-stale="true"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.5rem',
                  padding: '0.625rem 0.75rem',
                  borderRadius: 'var(--radius-sm, 0.375rem)',
                  border: '1px solid color-mix(in srgb, var(--danger, #dc2626) 45%, var(--border))',
                  fontSize: '0.8125rem'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem' }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '0.125rem' }} aria-hidden="true" />
                  <span>
                    {pendingPreviewHasNoTargets
                      ? uiCopy.refreshRetryNoTargets
                      : pendingRefresh?.staleReason
                        ? uiCopy.refreshScopeStale
                        : uiCopy.refreshChanged}
                  </span>
                </div>
                {!pendingPreviewHasNoTargets && !canRetryPendingPreview ? (
                  <p
                    className="external-refresh-note"
                    data-refresh-retry-disabled-hint="true"
                    style={{ margin: 0 }}
                  >
                    {uiCopy.refreshRetryNotReady}
                  </p>
                ) : null}
                {pendingRefresh ? (
                  <div>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!canRetryPendingPreview}
                      onClick={() => void openRefreshPreview(pendingRefresh.scopeMode)}
                    >
                      {uiCopy.refreshRetryPreview}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : crossPageBlocked ? (
              <div
                role="alert"
                data-cross-page-gate="true"
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '0.5rem',
                  padding: '0.625rem 0.75rem',
                  borderRadius: 'var(--radius-sm, 0.375rem)',
                  border: '1px solid color-mix(in srgb, var(--warning, #d97706) 45%, var(--border))',
                  fontSize: '0.8125rem'
                }}
              >
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '0.125rem' }} aria-hidden="true" />
                <span>{uiCopy.refreshCrossPageBlocked(previewData.max_batch_size)}</span>
              </div>
            ) : previewData.eligible_count <= 0 ? (
              <p className="external-refresh-note" role="status">
                {uiCopy.refreshNoEligible}
              </p>
            ) : (
              <p className="external-refresh-note" role="status">
                {pendingRefresh?.scopeMode === 'selected'
                  ? uiCopy.refreshSelectedNote
                  : uiCopy.refreshAcrossPages}
              </p>
            )}
          </div>
        ) : null}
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
        onClear={() => selection.clearSelection()}
        clearLabel={labels.externalClearSelection}
        disabled={deletingBusy}
        ariaLabel={labels.externalSelectedCount.replace('{count}', String(selectedRows.length))}
        className="external-selection-dock"
      >
        <button
          type="button"
          className="bulk-dock-btn is-accent"
          disabled={!selection.canRunSelectionAction || !accountsReady || refresh.isPending || deletingBusy}
          onClick={() => {
            void openRefreshPreview('selected');
          }}
        >
          <RefreshCw
            size={13}
            aria-hidden="true"
            className={refresh.isPending ? 'motion-safe:animate-spin' : undefined}
          />
          <span>
            {uiCopy.refreshSelected} ({selectedRows.length})
          </span>
        </button>
        <button type="button" className="bulk-dock-btn" onClick={() => setBulkLabelsOpen(true)}>
          <Tags size={13} aria-hidden="true" />
          <span>{uiCopy.bulkLabelsAction}</span>
        </button>
        <button type="button" className="bulk-dock-btn" onClick={() => setBulkShareOpen(true)}>
          <Share2 size={13} aria-hidden="true" />
          <span>{uiCopy.bulkShareAction}</span>
        </button>
        <button type="button" className="bulk-dock-btn" onClick={() => setExportOpen(true)}>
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
