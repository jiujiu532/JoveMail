import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  Copy,
  Download,
  Inbox,
  KeyRound,
  Layers,
  Mail,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  ConfirmModal,
  DataTable,
  DataTableViewOptions,
  DialogShell,
  IconButton,
  PaginationControls,
  SegmentedTabs,
  SelectDropdown,
  type DataTableColumn,
  type DataTableSortState
} from '../components/shared';
import { Button } from '../components/ui';
import { ConnectionCreateDialog, gmailFamilyConfig, outlookFamilyConfig } from '../features/remote-mailbox';
import { AutoAuthJobsPanel } from '../features/remote-mailbox/AutoAuthJobsPanel';
import { BatchImportDialog } from '../features/remote-mailbox/BatchImportDialog';
import { ConnectionDetailDialog, type ConnectionDetailMode } from '../features/remote-mailbox/ConnectionDetailDialog';
import { ConnectionLabelsDialog } from '../features/remote-mailbox/ConnectionLabelsDialog';
import { ExportCredentialsDialog } from '../features/remote-mailbox/ExportCredentialsDialog';
import { RefreshJobsPanel } from '../features/remote-mailbox/RefreshJobsPanel';
import {
  bulkDeleteRemoteConnections,
  bulkSyncRemoteConnections,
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
  type RemoteFamily
} from '../features/remote-mailbox/types';
import { useMailPlanes } from '../hooks/useMailPlanes';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import { isSelfBoundConnection, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/admin.css';
import '../styles/automation.css';

type StatusFilter = 'all' | 'healthy' | 'reauth' | 'error';

const DEFAULT_MANAGED_FAMILIES: RemoteFamily[] = ['outlook', 'gmail'];
const EXTERNAL_PAGE_SIZE_OPTIONS = [10, 20, 50];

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

export function ExternalAccountsPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
  const labels = text.placeholders;
  const rm = text.remoteMailbox;
  const setPage = useAppStore((state) => state.setPage);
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

  const [selectedFamily, setSelectedFamily] = useState<RemoteFamily>('outlook');
  const activeFamily: RemoteFamily | null = useMemo(() => {
    if (enabledFamilies.length === 0) return null;
    return enabledFamilies.includes(selectedFamily) ? selectedFamily : enabledFamilies[0];
  }, [enabledFamilies, selectedFamily]);

  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [refreshModalOpen, setRefreshModalOpen] = useState(false);
  const [autoAuthModalOpen, setAutoAuthModalOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [detailTarget, setDetailTarget] = useState<{ connection: RemoteConnection; mode: ConnectionDetailMode } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RemoteConnection | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);

  const [search, setSearch] = useState('');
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
            batchRefresh: '批量刷新',
            refreshCreds: '刷新凭证',
            refreshModalTitle: '批量刷新任务',
            refreshModalDesc: '按当前服务商并发拉取最新邮件，支持优先刷新已勾选账号。',
            autoAuthModalTitle: 'Outlook 凭证刷新（密码自动授权）',
            autoAuthModalDesc: '使用 Outlook 邮箱密码换取加密存储的 Graph 刷新令牌，密码仅用于当次换取、不落盘。',
            statusAll: '全部状态',
            statusHealthy: '健康',
            statusReauth: '需重授权',
            statusError: '异常',
            colAccount: '邮箱账号',
            colStatus: '状态',
            colLastSync: '最近同步',
            colActions: '操作',
            selectAll: '全选当前页',
            resetFilters: '重置筛选',
            emptyTitle: (name: string) => `还没有导入 ${name} 账号`,
            emptyDescOutlook: '点击上方「导入账号」或「批量导入」接入凭据，也可通过「刷新凭证」一键换取令牌。',
            emptyDescGmail: '点击上方「导入账号」或「批量导入」接入 Gmail 应用专用密码或 IMAP 凭据。',
            disabledTitle: '管理员暂未开启外部邮箱服务',
            disabledDesc: '请联系管理员在管理后台开启外部自绑接入后再使用。',
            tabsAria: '外部邮箱服务切换',
            toolbarAria: '外部邮箱筛选与操作工具栏'
          }
        : {
            importOne: 'Import account',
            batchImport: 'Batch import',
            batchRefresh: 'Bulk refresh',
            refreshCreds: 'Refresh credentials',
            refreshModalTitle: 'Bulk refresh jobs',
            refreshModalDesc: 'Sync the active provider concurrently, targeting selected accounts when checked.',
            autoAuthModalTitle: 'Outlook credential refresh (Auto-auth)',
            autoAuthModalDesc: 'Exchange Outlook passwords for encrypted Graph refresh tokens. Passwords are never persisted.',
            statusAll: 'All statuses',
            statusHealthy: 'Healthy',
            statusReauth: 'Reauth needed',
            statusError: 'Error',
            colAccount: 'Account',
            colStatus: 'Status',
            colLastSync: 'Last sync',
            colActions: 'Actions',
            selectAll: 'Select all on page',
            resetFilters: 'Reset filters',
            emptyTitle: (name: string) => `No ${name} accounts yet`,
            emptyDescOutlook: 'Use "Import account" or "Batch import" above, or refresh Outlook tokens via password auto-auth.',
            emptyDescGmail: 'Use "Import account" or "Batch import" above to add Gmail app password or IMAP credentials.',
            disabledTitle: 'No external mail providers enabled',
            disabledDesc: 'Ask an administrator to enable external self-binding for at least one provider.',
            tabsAria: 'External mail provider tabs',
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
    () => (outlookConnections.data ?? []).filter((row) => isSelfBoundConnection(row.access_mode)),
    [outlookConnections.data]
  );
  const gmailRows = useMemo(
    () => (gmailConnections.data ?? []).filter((row) => isSelfBoundConnection(row.access_mode)),
    [gmailConnections.data]
  );

  const activeRows = useMemo(() => {
    if (activeFamily === 'outlook') return outlookRows;
    if (activeFamily === 'gmail') return gmailRows;
    return [];
  }, [activeFamily, gmailRows, outlookRows]);

  const activeQuery = activeFamily === 'gmail' ? gmailConnections : outlookConnections;
  const groupFamily = activeFamily ?? selectedFamily;
  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(groupFamily),
    queryFn: () => listRemoteGroups(groupFamily),
    enabled: !!activeFamily && activeRows.some((row) => row.group_id != null)
  });
  const groupNames = useMemo(() => new Map((groups.data ?? [])
    .filter((group) => group.family === activeFamily)
    .map((group) => [group.id, group.name])), [activeFamily, groups.data]);

  // 切换服务商时不沿用上个服务商的分组草稿或关联对象。
  useEffect(() => {
    setLabelsOpen(false);
    setDetailTarget(null);
    setSelectedIds([]);
    setCurrentPage(1);
    if (activeFamily !== 'outlook') {
      setAutoAuthModalOpen(false);
    }
  }, [activeFamily]);

  const filteredRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return activeRows.filter((row) => {
      if (statusFilter !== 'all' && statusBucketOf(row.status) !== statusFilter) return false;
      if (!query) return true;
      const haystack = [
        row.address,
        row.display_name || '',
        row.note || '',
        row.group_id ? groupNames.get(row.group_id) : '',
        ...(row.tags ?? []).map((tag) => tag.name)
      ].join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }, [activeRows, groupNames, search, statusFilter]);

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

  const selectedRows = useMemo(
    () => activeRows.filter((row) => selectedIds.includes(row.id)),
    [activeRows, selectedIds]
  );
  const activeSelectedIds = useMemo(() => selectedRows.map((row) => row.id), [selectedRows]);

  const pageIds = useMemo(() => pagedRows.map((row) => row.id), [pagedRows]);
  const allOnPageSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.includes(id));

  const invalidateActive = async () => {
    if (!activeFamily) return;
    await queryClient.invalidateQueries({ queryKey: ['remote-connections', activeFamily] });
  };

  const syncOne = useMutation({
    mutationFn: (row: RemoteConnection) => syncRemoteConnection(familyOf(row), row.id),
    onSuccess: async (result, row) => {
      const count = storageStopCount(result);
      if (count !== null) toast.warning(labels.pullAllStopped.replace('{count}', String(count)));
      else toast.success(rm.synced);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      await invalidateActive();
    },
    onError: async (err: Error, row) => {
      const count = partialImportCount(err);
      if (count === null) {
        toast.error(err.message);
        return;
      }
      toast.error(`${err.message} · ${labels.pullAllDone.replace('{count}', String(count))}`);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', familyOf(row)] });
    }
  });

  const removeOne = useMutation({
    mutationFn: (row: RemoteConnection) => deleteRemoteConnection(familyOf(row), row.id),
    onSuccess: async (_data, row) => {
      toast.success(rm.deletedWithMail);
      setPendingDelete(null);
      setSelectedIds((current) => current.filter((id) => id !== row.id));
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.aliases(row.id) });
      await invalidateActive();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkSync = useMutation({
    mutationFn: async () => {
      if (!activeFamily || activeSelectedIds.length === 0) return { okTotal: 0, allTotal: 0, stopped: false, imported: 0 };
      const result = await bulkSyncRemoteConnections(activeFamily, activeSelectedIds);
      const rows = result.results || [];
      return {
        okTotal: rows.filter((item) => item.status === 'healthy' || item.status === 'ok').length,
        allTotal: activeSelectedIds.length,
        stopped: rows.some((item) => item.status === 'storage_exhausted'),
        imported: rows.reduce((total, item) => total + (item.imported ?? 0), 0)
      };
    },
    onSuccess: async ({ okTotal, allTotal, stopped, imported }) => {
      const summary = rm.bulkSynced.replace('{ok}', String(okTotal)).replace('{total}', String(allTotal));
      if (stopped) toast.warning(`${summary} · ${labels.pullAllStopped.replace('{count}', String(imported))}`);
      else if (okTotal < allTotal) toast.warning(`${summary} · ${labels.pullAllDone.replace('{count}', String(imported))}`);
      else toast.success(summary);
      await invalidateActive();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkDelete = useMutation({
    mutationFn: async () => {
      if (!activeFamily || activeSelectedIds.length === 0) return { deleted: 0, total: 0, ids: [] as number[] };
      const ids = [...activeSelectedIds];
      const result = await bulkDeleteRemoteConnections(activeFamily, ids);
      const rows = result.results || [];
      return {
        deleted: rows.filter((item) => item.status === 'deleted').length,
        total: rows.length,
        ids
      };
    },
    onSuccess: async ({ deleted, total, ids }) => {
      toast.success(rm.bulkDeleted.replace('{deleted}', String(deleted)).replace('{total}', String(total)));
      const removed = new Set(ids);
      setSelectedIds((current) => current.filter((id) => !removed.has(id)));
      setPendingBulkDelete(false);
      await invalidateActive();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const toggleSelect = (id: number, checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) return current.includes(id) ? current : [...current, id];
      return current.filter((value) => value !== id);
    });
  };

  const toggleSelectPage = useCallback((checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) {
        const merged = new Set(current);
        pageIds.forEach((id) => merged.add(id));
        return Array.from(merged);
      }
      const removeSet = new Set(pageIds);
      return current.filter((id) => !removeSet.has(id));
    });
  }, [pageIds]);

  const columns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      header: (
        <input
          type="checkbox"
          checked={allOnPageSelected}
          aria-label={uiCopy.selectAll}
          disabled={pagedRows.length === 0}
          onChange={(event) => toggleSelectPage(event.target.checked)}
        />
      ),
      width: '2.75rem',
      align: 'center',
      hideable: false
    },
    {
      key: 'account',
      header: uiCopy.colAccount,
      viewLabel: uiCopy.colAccount,
      sortLabel: uiCopy.colAccount,
      minWidth: '18rem',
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
  ], [allOnPageSelected, pagedRows.length, toggleSelectPage, uiCopy.colAccount, uiCopy.colActions, uiCopy.colLastSync, uiCopy.colStatus, uiCopy.selectAll]);

  const currentDetail = detailTarget && activeFamily === familyOf(detailTarget.connection)
    ? activeRows.find((row) => row.id === detailTarget.connection.id) ?? null
    : null;
  const searchLabel = isZh ? '搜索地址、名称、备注、分组或标签' : 'Search address, name, note, group or tag';

  const activeFamilyName = activeFamily ? remoteFamilyLabel(activeFamily, text) : '';
  const activeConfig = configOf(activeFamily ?? 'outlook');

  const tabItems = useMemo(
    () =>
      enabledFamilies.map((family) => {
        const count = family === 'outlook' ? outlookRows.length : gmailRows.length;
        return {
          value: family,
          label: (
            <span className="external-tab-label">
              <span>{remoteFamilyLabel(family, text)}</span>
              {count > 0 ? <span className="external-tab-count">{count}</span> : null}
            </span>
          )
        };
      }),
    [enabledFamilies, gmailRows.length, outlookRows.length, text]
  );

  const hasActiveFilter = search.trim().length > 0 || statusFilter !== 'all';

  const tableEmptyNode = hasActiveFilter && activeRows.length > 0 ? (
    <div className="external-empty-stage is-compact" role="status" aria-live="polite">
      <p className="external-empty-title">{labels.externalNoMatch}</p>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        onClick={() => {
          setSearch('');
          setStatusFilter('all');
          setCurrentPage(1);
        }}
      >
        {uiCopy.resetFilters}
      </Button>
    </div>
  ) : (
    <div className="external-empty-stage" role="status" aria-live="polite">
      <span className="external-empty-badge" aria-hidden="true">
        <Inbox size={18} />
      </span>
      <p className="external-empty-title">{uiCopy.emptyTitle(activeFamilyName)}</p>
      <p className="external-empty-desc">
        {activeFamily === 'outlook' ? uiCopy.emptyDescOutlook : uiCopy.emptyDescGmail}
      </p>
    </div>
  );

  return (
    <div className="console-list-page external-account-page">
      {/* DawmUI 标准三段式工作台：直接复用 .app-inset，固定页眉与工具栏，仅中间数据表格滚动 */}
      <section className="console-list-shell external-page-card">
        <header className="external-card-head">
          <div className="external-hub-title">
            <span className="console-hub-title-icon" aria-hidden="true">
              <Mail size={17} />
            </span>
            <h1>{text.page['external-accounts']}</h1>
          </div>

          <div className="external-hub-controls">
            {tabItems.length > 0 && activeFamily ? (
              <SegmentedTabs
                variant="surface"
                size="md"
                value={activeFamily}
                ariaLabel={uiCopy.tabsAria}
                items={tabItems}
                onValueChange={(value) => setSelectedFamily(value as RemoteFamily)}
              />
            ) : null}
            {mailPlanes.data?.advanced_enabled !== false && Boolean(activeFamily) ? (
              <Button
                variant="secondary"
                size="sm"
                trailingIcon={<ArrowRight size={14} />}
                onClick={() => setPage('advanced-mailboxes')}
              >
                {labels.goReadAdvanced}
              </Button>
            ) : null}
          </div>
        </header>

        {!activeFamily ? (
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
              {/* 第一块：固定独立圆角工具栏框（第二行批量操作栏常驻展示，未勾选时按钮置灰、勾选后自动激活） */}
              <div
                className={`external-toolbar-box ${selectedRows.length > 0 ? 'is-selection-mode' : ''}`}
                role="toolbar"
                aria-label={selectedRows.length > 0
                  ? labels.externalSelectedCount.replace('{count}', String(selectedRows.length))
                  : uiCopy.toolbarAria}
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
                          setCurrentPage(1);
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
                            setCurrentPage(1);
                          }}
                          aria-label={text.common.clear}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      ) : null}
                    </label>
                    <SelectDropdown
                      size="sm"
                      className="external-status-filter"
                      value={statusFilter}
                      ariaLabel={uiCopy.colStatus}
                      onChange={(value) => {
                        setStatusFilter(value as StatusFilter);
                        setCurrentPage(1);
                      }}
                      options={[
                        { value: 'all', label: uiCopy.statusAll },
                        { value: 'healthy', label: uiCopy.statusHealthy },
                        { value: 'reauth', label: uiCopy.statusReauth },
                        { value: 'error', label: uiCopy.statusError }
                      ]}
                    />
                  </div>

                  <div className="external-toolbar-right" data-onboarding-target="external-connect">
                    <div className="external-toolbar-ops">
                      {activeFamily === 'outlook' ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<KeyRound size={14} />}
                          onClick={() => setAutoAuthModalOpen(true)}
                        >
                          {uiCopy.refreshCreds}
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Layers size={14} />}
                        disabled={activeRows.length === 0}
                        onClick={() => setRefreshModalOpen(true)}
                      >
                        {uiCopy.batchRefresh}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Tag size={14} />}
                        onClick={() => setLabelsOpen(true)}
                      >
                        {isZh ? '分组与标签' : 'Groups and tags'}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Upload size={14} />}
                        onClick={() => setImportOpen(true)}
                      >
                        {uiCopy.batchImport}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        leadingIcon={<Plus size={14} />}
                        onClick={() => setCreateOpen(true)}
                      >
                        {uiCopy.importOne}
                      </Button>
                    </div>
                    <span className="external-toolbar-divider" aria-hidden="true" />
                    <div className="external-toolbar-utils">
                      <DataTableViewOptions
                        columns={columns}
                        hiddenColumnKeys={hiddenColumns}
                        onHiddenColumnKeysChange={setHiddenColumns}
                        label={text.common.view}
                        menuLabel={text.common.toggleColumns}
                        resetLabel={text.common.reset}
                      />
                      <IconButton
                        title={text.common.refresh}
                        onClick={() => { void invalidateActive(); }}
                        className={activeQuery.isFetching ? 'is-pending' : ''}
                      >
                        <RefreshCw size={15} />
                      </IconButton>
                    </div>
                  </div>
                </div>

                <div className="toolbar-selection-row">
                  <div className="toolbar-selection-left">
                    <span className="toolbar-selection-status">
                      <span className="toolbar-selection-dot" aria-hidden="true" />
                      <span>{labels.externalSelectedCount.replace('{count}', String(selectedRows.length))}</span>
                    </span>
                    <span className="toolbar-selection-divider" aria-hidden="true" />
                    <div className="toolbar-selection-actions">
                      <button
                        type="button"
                        className="toolbar-sel-btn"
                        disabled={selectedRows.length === 0 || bulkSync.isPending}
                        onClick={() => bulkSync.mutate()}
                      >
                        <RefreshCw size={13} className={bulkSync.isPending ? 'animate-spin' : undefined} aria-hidden="true" />
                        <span>{labels.externalSyncNow}</span>
                      </button>
                      <button
                        type="button"
                        className="toolbar-sel-btn"
                        disabled={selectedRows.length === 0}
                        onClick={() => setExportOpen(true)}
                      >
                        <Download size={13} aria-hidden="true" />
                        <span>{labels.externalExportCreds}</span>
                      </button>
                      <button
                        type="button"
                        className="toolbar-sel-btn is-danger"
                        disabled={selectedRows.length === 0}
                        onClick={() => setPendingBulkDelete(true)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        <span>{text.common.delete}</span>
                      </button>
                    </div>
                  </div>
                  <div className="toolbar-selection-right">
                    {selectedRows.length > 0 ? (
                      <button
                        type="button"
                        className="toolbar-sel-toggle"
                        onClick={() => setSelectedIds([])}
                      >
                        <X size={13} aria-hidden="true" />
                        <span>{labels.externalClearSelection}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="toolbar-sel-toggle"
                        disabled={pagedRows.length === 0}
                        onClick={() => toggleSelectPage(true)}
                      >
                        <span>{isZh ? '全选当前页' : 'Select page'}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* 第二块：唯一可滚动的独立圆角数据表格框（粘性表头、骨架屏与克制无重复按钮空态） */}
              <div className="external-table-box">

                <DataTable
                  ariaLabel={`${text.page['external-accounts']} - ${activeFamilyName}`}
                  columns={columns}
                  hiddenColumnKeys={hiddenColumns}
                  onHiddenColumnKeysChange={setHiddenColumns}
                  sortState={sortState}
                  onSortChange={(nextSort) => {
                    setSortState(nextSort);
                    setCurrentPage(1);
                  }}
                  loading={activeQuery.isLoading}
                  error={activeQuery.isError}
                  onRetry={() => { void activeQuery.refetch(); }}
                  retryPending={activeQuery.isFetching}
                  emptyLabel={tableEmptyNode}
                  rows={pagedRows.map((row) => {
                    const bucket = statusBucketOf(row.status);
                    const checked = selectedIds.includes(row.id);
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
                            <span className="truncate font-mono text-sm font-medium text-[var(--foreground)]">
                              {row.address}
                            </span>
                            {row.display_name && row.display_name !== row.address ? (
                              <span className="truncate text-xs text-[var(--muted)]">{row.display_name}</span>
                            ) : null}
                            {row.group_id && groupNames.has(row.group_id) ? (
                              <span className="mail-inline-chip max-w-40 truncate" title={groupNames.get(row.group_id)}>
                                {rm.groups} · {groupNames.get(row.group_id)}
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
                            : labels.externalNeverSynced}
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
                            onClick={() => setPendingDelete(row)}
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
                onPageChange={setCurrentPage}
                rowsPerPage={pageSize}
                rowsPerPageOptions={EXTERNAL_PAGE_SIZE_OPTIONS}
                onRowsPerPageChange={(nextSize) => {
                  setPageSize(nextSize);
                  setCurrentPage(1);
                }}
                rowsPerPageLabel={text.common.rowsPerPage}
              />
            </div>
          </>
        )}
      </section>

      {/* 导入单个账号弹窗 */}
      <ConnectionCreateDialog
        open={createOpen && activeFamily !== null}
        config={activeConfig}
        onClose={() => setCreateOpen(false)}
      />

      {/* 批量导入账号弹窗 */}
      <BatchImportDialog
        open={importOpen && activeFamily !== null}
        config={activeConfig}
        onClose={() => setImportOpen(false)}
      />

      {/* 批量刷新任务弹窗 */}
      {activeFamily ? (
        <DialogShell
          open={refreshModalOpen}
          className="modal-panel external-tool-modal"
          titleId="external-refresh-jobs-title"
          descriptionId="external-refresh-jobs-desc"
          onClose={() => setRefreshModalOpen(false)}
        >
          <div className="modal-header">
            <div>
              <h2 id="external-refresh-jobs-title">{uiCopy.refreshModalTitle} · {activeFamilyName}</h2>
              <p id="external-refresh-jobs-desc">{uiCopy.refreshModalDesc}</p>
            </div>
            <IconButton className="modal-close-btn" title={text.common.close} onClick={() => setRefreshModalOpen(false)}>
              <X size={16} aria-hidden="true" />
            </IconButton>
          </div>
          <div className="external-tool-modal-body">
            <RefreshJobsPanel
              family={activeFamily}
              selectedConnectionIds={activeSelectedIds}
              canCreate={activeRows.length > 0}
            />
          </div>
        </DialogShell>
      ) : null}

      {/* Outlook 专属：密码刷新凭证弹窗 */}
      {activeFamily === 'outlook' ? (
        <DialogShell
          open={autoAuthModalOpen}
          className="modal-panel external-tool-modal"
          titleId="external-auto-auth-title"
          descriptionId="external-auto-auth-desc"
          onClose={() => setAutoAuthModalOpen(false)}
        >
          <div className="modal-header">
            <div>
              <h2 id="external-auto-auth-title">{uiCopy.autoAuthModalTitle}</h2>
              <p id="external-auto-auth-desc">{uiCopy.autoAuthModalDesc}</p>
            </div>
            <IconButton className="modal-close-btn" title={text.common.close} onClick={() => setAutoAuthModalOpen(false)}>
              <X size={16} aria-hidden="true" />
            </IconButton>
          </div>
          <div className="external-tool-modal-body">
            <AutoAuthJobsPanel family="outlook" />
          </div>
        </DialogShell>
      ) : null}

      <ExportCredentialsDialog
        open={exportOpen && activeFamily !== null}
        config={activeConfig}
        connectionIds={activeSelectedIds}
        onClose={() => setExportOpen(false)}
      />

      <ConnectionDetailDialog
        mode={detailTarget?.mode ?? null}
        connection={currentDetail}
        config={activeConfig}
        onClose={() => setDetailTarget(null)}
      />

      {labelsOpen && activeFamily ? <ConnectionLabelsDialog family={activeFamily} onClose={() => setLabelsOpen(false)} /> : null}

      <ConfirmModal
        open={pendingDelete != null}
        title={rm.deleteConnection}
        description={pendingDelete ? rm.deleteConnectionDesc.replace('{address}', pendingDelete.address) : ''}
        confirmText={rm.deleteConnection}
        cancelText={text.common.cancel}
        danger
        confirmLoading={removeOne.isPending}
        onConfirm={() => {
          if (pendingDelete) removeOne.mutate(pendingDelete);
        }}
        onCancel={() => setPendingDelete(null)}
      />

      <ConfirmModal
        open={pendingBulkDelete}
        title={rm.bulkDeleteTitle}
        description={rm.bulkDeleteDesc.replace('{count}', String(selectedRows.length))}
        confirmText={rm.bulkDelete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={bulkDelete.isPending}
        onConfirm={() => bulkDelete.mutate()}
        onCancel={() => setPendingBulkDelete(false)}
      />
    </div>
  );
}
