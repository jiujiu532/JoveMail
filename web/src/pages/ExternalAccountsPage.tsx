import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Inbox,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
  Upload
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, IconButton, InfoTip, SegmentedTabs } from '../components/shared';
import { Button, Input, PageHeader, Panel } from '../components/ui';
import { ConnectionCreateDialog, gmailFamilyConfig, outlookFamilyConfig } from '../features/remote-mailbox';
import { AutoAuthJobsPanel } from '../features/remote-mailbox/AutoAuthJobsPanel';
import { BatchImportDialog } from '../features/remote-mailbox/BatchImportDialog';
import { ConnectionDetailDialog, type ConnectionDetailMode } from '../features/remote-mailbox/ConnectionDetailDialog';
import { ExportCredentialsDialog } from '../features/remote-mailbox/ExportCredentialsDialog';
import { RefreshJobsPanel } from '../features/remote-mailbox/RefreshJobsPanel';
import {
  bulkDeleteRemoteConnections,
  bulkSyncRemoteConnections,
  deleteRemoteConnection,
  listRemoteConnections,
  remoteMailboxKeys,
  syncRemoteConnection
} from '../features/remote-mailbox/remoteMailboxApi';
import {
  HEALTHY_STATUSES,
  REAUTH_STATUSES,
  type RemoteConnection,
  type RemoteFamily
} from '../features/remote-mailbox/types';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import type { HostedRemoteFamily } from '../lib/remoteFamilies';
import { isHostedRemoteFamily, isSelfBoundConnection, REMOTE_FAMILY_ORDER, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/automation.css';

type FamilyFilter = 'all' | RemoteFamily;
type StatusFilter = 'all' | 'healthy' | 'reauth' | 'error';
type BulkToolsMode = 'auto-auth' | 'refresh';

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

export function ExternalAccountsPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
  const labels = text.placeholders;
  const rm = text.remoteMailbox;
  const setPage = useAppStore((state) => state.setPage);
  const queryClient = useQueryClient();

  const [createFamily, setCreateFamily] = useState<HostedRemoteFamily | null>(null);
  const [importFamily, setImportFamily] = useState<HostedRemoteFamily | null>(null);
  const [exportFamily, setExportFamily] = useState<RemoteFamily | null>(null);
  const [detailTarget, setDetailTarget] = useState<{ connection: RemoteConnection; mode: ConnectionDetailMode } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RemoteConnection | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);

  const [search, setSearch] = useState('');
  const [familyFilter, setFamilyFilter] = useState<FamilyFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [toolsFamily, setToolsFamily] = useState<RemoteFamily>('outlook');
  const [toolsMode, setToolsMode] = useState<BulkToolsMode>('auto-auth');
  const [toolsOpen, setToolsOpen] = useState(false);

  const uiCopy = useMemo(
    () =>
      isZh
        ? {
            statTotal: '总自绑号',
            statHealthy: '健康',
            statReauth: '需重授权',
            statError: '异常',
            emptySub: '可逐个添加或批量导入 Outlook / Gmail 凭据；也可在下方使用密码自动授权一键换取 Outlook 刷新令牌。',
            resetFilters: '重置筛选',
            modeAria: '批量工具模式',
            modeAutoAuth: '密码自动授权',
            modeRefresh: '批量刷新',
            familyAria: '批量工具平台',
            collapseTools: '收起',
            expandTools: '展开',
            gmailAutoAuthTitle: '密码自动授权仅适用于 Outlook',
            gmailAutoAuthDesc:
              'Gmail 使用 OAuth / 应用专用密码接入，请通过「批量导入」添加账号，或切换到「批量刷新」同步现有 Gmail 自绑号。',
            switchToOutlookAuth: '切到 Outlook 自动授权',
            switchToGmailRefresh: '切到 Gmail 批量刷新',
            refreshSelectedMeta: (count: number) => `已勾选 ${count} 个账号，启动后将优先刷新所选账号`,
            refreshAllMeta: (count: number) =>
              count > 0 ? `未勾选特定账号时，将刷新全部 ${count} 个自绑号` : '当前平台暂无可刷新的自绑账号',
            refreshIssueMeta: (count: number) => `${count} 个待处理（需重授权或异常）`
          }
        : {
            statTotal: 'Total bound',
            statHealthy: 'Healthy',
            statReauth: 'Reauth',
            statError: 'Error',
            emptySub:
              'Add accounts individually, batch import credentials, or run Outlook password auto-auth below to exchange refresh tokens.',
            resetFilters: 'Reset filters',
            modeAria: 'Bulk tools mode',
            modeAutoAuth: 'Auto-auth',
            modeRefresh: 'Bulk refresh',
            familyAria: 'Bulk tools provider',
            collapseTools: 'Collapse',
            expandTools: 'Expand',
            gmailAutoAuthTitle: 'Password auto-auth is Outlook-only',
            gmailAutoAuthDesc:
              'Gmail accounts use OAuth or app passwords. Use Batch import to add accounts, or switch to Bulk refresh to sync bound Gmail mailboxes.',
            switchToOutlookAuth: 'Switch to Outlook auto-auth',
            switchToGmailRefresh: 'Switch to Gmail bulk refresh',
            refreshSelectedMeta: (count: number) => `${count} selected — bulk refresh will target selected accounts`,
            refreshAllMeta: (count: number) =>
              count > 0 ? `Will refresh all ${count} self-bound accounts when none are selected` : 'No self-bound accounts in this provider yet',
            refreshIssueMeta: (count: number) => `${count} need attention`
          },
    [isZh]
  );

  const gmailConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('gmail'),
    queryFn: () => listRemoteConnections('gmail')
  });
  const outlookConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('outlook'),
    queryFn: () => listRemoteConnections('outlook')
  });

  const mineRows = useMemo(
    () =>
      [...(gmailConnections.data ?? []), ...(outlookConnections.data ?? [])].filter((row) =>
        isSelfBoundConnection(row.access_mode)
      ),
    [gmailConnections.data, outlookConnections.data]
  );

  const accountStats = useMemo(() => {
    let healthy = 0;
    let reauth = 0;
    let error = 0;
    for (const row of mineRows) {
      const bucket = statusBucketOf(row.status);
      if (bucket === 'healthy') healthy += 1;
      else if (bucket === 'reauth') reauth += 1;
      else error += 1;
    }
    return { total: mineRows.length, healthy, reauth, error };
  }, [mineRows]);

  const filteredRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return mineRows.filter((row) => {
      if (familyFilter !== 'all' && familyOf(row) !== familyFilter) return false;
      if (statusFilter !== 'all' && statusBucketOf(row.status) !== statusFilter) return false;
      if (!query) return true;
      const haystack = [
        row.address,
        row.display_name || '',
        row.note || '',
        ...(row.tags ?? []).map((tag) => tag.name)
      ].join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }, [familyFilter, mineRows, search, statusFilter]);

  const selectedRows = useMemo(
    () => mineRows.filter((row) => selectedIds.includes(row.id)),
    [mineRows, selectedIds]
  );
  const selectedGmailIds = useMemo(
    () => selectedRows.filter((row) => familyOf(row) === 'gmail').map((row) => row.id),
    [selectedRows]
  );
  const selectedOutlookIds = useMemo(
    () => selectedRows.filter((row) => familyOf(row) === 'outlook').map((row) => row.id),
    [selectedRows]
  );

  const invalidateBoth = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['remote-connections', 'gmail'] }),
      queryClient.invalidateQueries({ queryKey: ['remote-connections', 'outlook'] })
    ]);
  };

  const syncOne = useMutation({
    mutationFn: (row: RemoteConnection) => syncRemoteConnection(familyOf(row), row.id),
    onSuccess: async (_data, row) => {
      toast.success(rm.synced);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      await invalidateBoth();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const removeOne = useMutation({
    mutationFn: (row: RemoteConnection) => deleteRemoteConnection(familyOf(row), row.id),
    onSuccess: async (_data, row) => {
      toast.success(rm.deletedWithMail);
      setPendingDelete(null);
      setSelectedIds((current) => current.filter((id) => id !== row.id));
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.messages(row.id) });
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.aliases(row.id) });
      await invalidateBoth();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkSync = useMutation({
    mutationFn: async (groups: Array<{ family: RemoteFamily; ids: number[] }>) => {
      let okTotal = 0;
      let allTotal = 0;
      for (const group of groups) {
        if (group.ids.length === 0) continue;
        const result = await bulkSyncRemoteConnections(group.family, group.ids);
        const rows = result.results || [];
        okTotal += rows.filter((item) => item.status === 'healthy' || item.status === 'ok').length;
        allTotal += rows.length;
      }
      return { okTotal, allTotal };
    },
    onSuccess: async ({ okTotal, allTotal }) => {
      toast.success(rm.bulkSynced.replace('{ok}', String(okTotal)).replace('{total}', String(allTotal)));
      await invalidateBoth();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkDelete = useMutation({
    mutationFn: async (groups: Array<{ family: RemoteFamily; ids: number[] }>) => {
      let deleted = 0;
      let total = 0;
      for (const group of groups) {
        if (group.ids.length === 0) continue;
        const result = await bulkDeleteRemoteConnections(group.family, group.ids);
        const rows = result.results || [];
        deleted += rows.filter((item) => item.status === 'deleted').length;
        total += rows.length;
      }
      return { deleted, total };
    },
    onSuccess: async ({ deleted, total }, groups) => {
      toast.success(rm.bulkDeleted.replace('{deleted}', String(deleted)).replace('{total}', String(total)));
      const removedIds = new Set(groups.flatMap((group) => group.ids));
      setSelectedIds((current) => current.filter((id) => !removedIds.has(id)));
      setPendingBulkDelete(false);
      await invalidateBoth();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const hostedFamilies = REMOTE_FAMILY_ORDER.filter(isHostedRemoteFamily);
  const unhostedFamilies = REMOTE_FAMILY_ORDER.filter((family) => !isHostedRemoteFamily(family));

  const toggleSelect = (id: number, checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) return current.includes(id) ? current : [...current, id];
      return current.filter((value) => value !== id);
    });
  };

  const toggleStatusStat = (target: StatusFilter) => {
    setStatusFilter((current) => (current === target ? 'all' : target));
  };

  const activeGroups = [
    ...(selectedGmailIds.length > 0 ? [{ family: 'gmail' as RemoteFamily, ids: selectedGmailIds }] : []),
    ...(selectedOutlookIds.length > 0 ? [{ family: 'outlook' as RemoteFamily, ids: selectedOutlookIds }] : [])
  ];

  const exportableFamily: RemoteFamily | null =
    selectedGmailIds.length > 0 && selectedOutlookIds.length === 0
      ? 'gmail'
      : selectedOutlookIds.length > 0 && selectedGmailIds.length === 0
        ? 'outlook'
        : null;

  const currentDetail = detailTarget
    ? mineRows.find((row) => row.id === detailTarget.connection.id) ?? detailTarget.connection
    : null;

  const toolsFamilyRows = useMemo(
    () => mineRows.filter((row) => familyOf(row) === toolsFamily),
    [mineRows, toolsFamily]
  );
  const toolsFamilyCount = toolsFamilyRows.length;
  const toolsFamilyIssues = useMemo(
    () => toolsFamilyRows.filter((row) => statusBucketOf(row.status) !== 'healthy').length,
    [toolsFamilyRows]
  );
  const toolsSelectedIds = toolsFamily === 'gmail' ? selectedGmailIds : selectedOutlookIds;

  return (
    <div className="automation-page external-account-page">
      <Panel className="automation-panel">
        <PageHeader
          title={text.page['external-accounts']}
          hint={labels.externalDesc}
          actions={(
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                trailingIcon={<ArrowRight size={14} />}
                onClick={() => setPage('advanced-mailboxes')}
              >
                {labels.goReadAdvanced}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<RefreshCw size={14} className={gmailConnections.isFetching || outlookConnections.isFetching ? 'animate-spin' : ''} />}
                onClick={() => { void invalidateBoth(); }}
              >
                {text.common.refresh}
              </Button>
            </div>
          )}
        />

        {/* 仅在已有自绑号时展示顶部快捷操作与统计摘要条，空态操作统一收口在聚焦空态卡 */}
        {mineRows.length > 0 ? (
          <div className="external-command-strip">
            <div className="external-bind-row" data-onboarding-target="external-connect">
              {hostedFamilies.map((family) => (
                <Button
                  key={family}
                  variant="primary"
                  size="sm"
                  leadingIcon={<Plus size={14} />}
                  onClick={() => setCreateFamily(family)}
                >
                  {labels.addSelfBound} · {remoteFamilyLabel(family, text)}
                </Button>
              ))}
              {hostedFamilies.map((family) => (
                <Button
                  key={`import-${family}`}
                  variant="secondary"
                  size="sm"
                  leadingIcon={<Upload size={14} />}
                  onClick={() => setImportFamily(family)}
                >
                  {labels.externalBatchImport} · {remoteFamilyLabel(family, text)}
                </Button>
              ))}
            </div>

            <div className="external-stats-row" aria-label={uiCopy.statTotal}>
              <button
                type="button"
                className={`external-stat-chip ${statusFilter === 'all' ? 'is-active' : ''}`}
                onClick={() => setStatusFilter('all')}
              >
                <span className="external-stat-label">{uiCopy.statTotal}</span>
                <span className="external-stat-value">{accountStats.total}</span>
              </button>
              <button
                type="button"
                className={`external-stat-chip is-good ${statusFilter === 'healthy' ? 'is-active' : ''}`}
                onClick={() => toggleStatusStat('healthy')}
              >
                <span className="external-stat-dot" aria-hidden="true" />
                <span className="external-stat-label">{uiCopy.statHealthy}</span>
                <span className="external-stat-value">{accountStats.healthy}</span>
              </button>
              <button
                type="button"
                className={`external-stat-chip is-warn ${accountStats.reauth > 0 ? 'has-alert' : ''} ${statusFilter === 'reauth' ? 'is-active' : ''}`}
                onClick={() => toggleStatusStat('reauth')}
              >
                <span className="external-stat-dot" aria-hidden="true" />
                <span className="external-stat-label">{uiCopy.statReauth}</span>
                <span className="external-stat-value">{accountStats.reauth}</span>
              </button>
              {accountStats.error > 0 ? (
                <button
                  type="button"
                  className={`external-stat-chip is-bad has-alert ${statusFilter === 'error' ? 'is-active' : ''}`}
                  onClick={() => toggleStatusStat('error')}
                >
                  <span className="external-stat-dot" aria-hidden="true" />
                  <span className="external-stat-label">{uiCopy.statError}</span>
                  <span className="external-stat-value">{accountStats.error}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {mineRows.length > 0 ? (
          <div className="external-toolbar">
            <div className="external-toolbar-search">
              <Search size={14} aria-hidden="true" />
              <Input
                controlSize="sm"
                value={search}
                placeholder={labels.externalSearch}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedTabs
                size="sm"
                value={familyFilter}
                ariaLabel={text.page['external-accounts']}
                items={[
                  { value: 'all', label: `${labels.externalFilterAll} (${mineRows.length})` },
                  { value: 'gmail', label: remoteFamilyLabel('gmail', text) },
                  { value: 'outlook', label: remoteFamilyLabel('outlook', text) }
                ]}
                onValueChange={(value) => setFamilyFilter(value as FamilyFilter)}
              />
              <SegmentedTabs
                size="sm"
                value={statusFilter}
                ariaLabel={labels.externalStatusHealthy}
                items={[
                  { value: 'all', label: labels.externalFilterAll },
                  { value: 'healthy', label: labels.externalStatusHealthy },
                  { value: 'reauth', label: labels.externalStatusReauth },
                  { value: 'error', label: labels.externalStatusError }
                ]}
                onValueChange={(value) => setStatusFilter(value as StatusFilter)}
              />
            </div>
          </div>
        ) : null}

        {selectedRows.length > 0 ? (
          <div className="external-bulk-bar" role="region" aria-label={labels.externalSelectedCount.replace('{count}', String(selectedRows.length))}>
            <span className="text-xs font-semibold text-[var(--foreground)]">
              {labels.externalSelectedCount.replace('{count}', String(selectedRows.length))}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                leadingIcon={<RefreshCw size={13} />}
                loading={bulkSync.isPending}
                onClick={() => bulkSync.mutate(activeGroups)}
              >
                {labels.externalSyncNow}
              </Button>
              {exportableFamily ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon={<Download size={13} />}
                  onClick={() => setExportFamily(exportableFamily)}
                >
                  {labels.externalExportCreds}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="danger"
                leadingIcon={<Trash2 size={13} />}
                onClick={() => setPendingBulkDelete(true)}
              >
                {text.common.delete}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSelectedIds([])}
              >
                {labels.externalClearSelection}
              </Button>
            </div>
          </div>
        ) : null}

        {mineRows.length === 0 ? (
          <div className="external-empty-card" role="status" aria-live="polite">
            <span className="external-empty-badge" aria-hidden="true">
              <Inbox size={19} />
            </span>
            <p className="external-empty-title">{labels.externalEmpty}</p>
            <p className="external-empty-desc">{uiCopy.emptySub}</p>
            <div className="external-empty-actions" data-onboarding-target="external-connect">
              <div className="external-empty-actions-primary">
                {hostedFamilies.map((family) => (
                  <Button
                    key={`empty-add-${family}`}
                    variant="primary"
                    size="sm"
                    leadingIcon={<Plus size={14} />}
                    onClick={() => setCreateFamily(family)}
                  >
                    {labels.addSelfBound} · {remoteFamilyLabel(family, text)}
                  </Button>
                ))}
              </div>
              <div className="external-empty-actions-secondary">
                {hostedFamilies.map((family) => (
                  <Button
                    key={`empty-import-${family}`}
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Upload size={13} />}
                    onClick={() => setImportFamily(family)}
                  >
                    {labels.externalBatchImport} · {remoteFamilyLabel(family, text)}
                  </Button>
                ))}
              </div>
            </div>
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="external-empty-card is-compact" role="status" aria-live="polite">
            <p className="external-empty-title">{labels.externalNoMatch}</p>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                setSearch('');
                setFamilyFilter('all');
                setStatusFilter('all');
              }}
            >
              {uiCopy.resetFilters}
            </Button>
          </div>
        ) : (
          <ul className="external-account-list">
            {filteredRows.map((row) => {
              const fam = familyOf(row);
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

              return (
                <li key={row.id} className="external-account-row">
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={row.address}
                    onChange={(event) => toggleSelect(row.id, event.target.checked)}
                  />
                  <div className="external-account-main">
                    <div className="external-account-title-line">
                      <span className="truncate text-sm font-medium text-[var(--foreground)]">
                        {row.display_name || row.address}
                      </span>
                      <span className="mail-inline-chip">{remoteFamilyLabel(fam, text)}</span>
                      <span className={`status-pill ${statusClass}`}>{statusLabel}</span>
                      {(row.tags ?? []).map((tag) => (
                        <span key={tag.id} className="mail-inline-chip">{tag.name}</span>
                      ))}
                    </div>
                    <div className="external-account-meta-line">
                      <span className="truncate font-mono text-xs">{row.address}</span>
                      <span>·</span>
                      <span>
                        {row.last_sync_at
                          ? labels.externalLastSync.replace('{time}', relativeTime(row.last_sync_at))
                          : labels.externalNeverSynced}
                      </span>
                      {row.note ? (
                        <>
                          <span>·</span>
                          <span className="truncate">{row.note}</span>
                        </>
                      ) : null}
                    </div>
                    {row.last_error ? (
                      <div className="external-account-error">{row.last_error}</div>
                    ) : null}
                  </div>
                  <div className="external-account-actions">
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
                    <Button
                      size="sm"
                      variant="ghost"
                      leadingIcon={<SlidersHorizontal size={13} />}
                      onClick={() => setDetailTarget({ connection: row, mode: 'metadata' })}
                    >
                      {labels.externalEditMeta}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      leadingIcon={<KeyRound size={13} />}
                      onClick={() => setDetailTarget({ connection: row, mode: 'credentials' })}
                    >
                      {labels.externalEditCreds}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      leadingIcon={<Tag size={13} />}
                      onClick={() => setDetailTarget({ connection: row, mode: 'aliases' })}
                    >
                      {labels.externalEditAliases}
                    </Button>
                    <IconButton
                      title={text.common.delete}
                      onClick={() => setPendingDelete(row)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {unhostedFamilies.length > 0 ? (
          <div className="external-unhosted-row border-t border-[var(--border)] pt-3">
            <span className="external-unhosted-label">{labels.unhostedFamily}</span>
            {unhostedFamilies.map((family) => (
              <span
                key={family}
                className="external-unhosted-chip"
                title={labels.unhostedHint}
              >
                {remoteFamilyLabel(family, text)}
              </span>
            ))}
          </div>
        ) : null}
      </Panel>

      {/* 独立批量同步与自动授权面板（默认收起，避免进页占满下半屏与上方空态/列表抢焦点） */}
      <Panel className="automation-panel external-tools-panel">
        <div className="external-tools-header">
          <div className="external-tools-heading">
            <span className="external-tools-icon" aria-hidden="true">
              <Layers size={15} />
            </span>
            <div className="external-tools-heading-copy">
              <div className="page-title-with-tip external-tools-title">
                <span>{labels.externalBulkTools}</span>
                <InfoTip wide text={labels.externalBulkToolsDesc} />
              </div>
              <p className="external-tools-desc">{labels.externalBulkToolsDesc}</p>
            </div>
          </div>

          <div className="external-tools-controls">
            <SegmentedTabs
              size="sm"
              value={toolsMode}
              ariaLabel={uiCopy.modeAria}
              items={[
                { value: 'auto-auth', label: uiCopy.modeAutoAuth },
                { value: 'refresh', label: uiCopy.modeRefresh }
              ]}
              onValueChange={(value) => {
                setToolsMode(value as BulkToolsMode);
                if (!toolsOpen) setToolsOpen(true);
              }}
            />
            <SegmentedTabs
              size="sm"
              value={toolsFamily}
              ariaLabel={uiCopy.familyAria}
              items={[
                { value: 'outlook', label: remoteFamilyLabel('outlook', text) },
                { value: 'gmail', label: remoteFamilyLabel('gmail', text) }
              ]}
              onValueChange={(value) => {
                setToolsFamily(value as RemoteFamily);
                if (!toolsOpen) setToolsOpen(true);
              }}
            />
            <span className="external-tools-count-pill">
              {labels.externalAccountCount.replace('{count}', String(toolsFamilyCount))}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              trailingIcon={toolsOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              aria-expanded={toolsOpen}
              onClick={() => setToolsOpen((open) => !open)}
            >
              {toolsOpen ? uiCopy.collapseTools : uiCopy.expandTools}
            </Button>
          </div>
        </div>

        {toolsOpen ? (
          <div className="external-tools-stage">
            {toolsMode === 'auto-auth' ? (
              toolsFamily === 'outlook' ? (
                <AutoAuthJobsPanel family="outlook" />
              ) : (
                <div className="external-tools-notice" role="status">
                  <span className="external-tools-notice-icon" aria-hidden="true">
                    <KeyRound size={17} />
                  </span>
                  <div className="external-tools-notice-body">
                    <strong>{uiCopy.gmailAutoAuthTitle}</strong>
                    <p>{uiCopy.gmailAutoAuthDesc}</p>
                    <div className="external-tools-notice-actions">
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={() => setToolsFamily('outlook')}
                      >
                        {uiCopy.switchToOutlookAuth}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setToolsMode('refresh')}
                      >
                        {uiCopy.switchToGmailRefresh}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        leadingIcon={<Upload size={13} />}
                        onClick={() => setImportFamily('gmail')}
                      >
                        {labels.externalBatchImport} · {remoteFamilyLabel('gmail', text)}
                      </Button>
                    </div>
                  </div>
                </div>
              )
            ) : (
              <div className="external-tools-refresh-wrap">
                <div className="external-tools-refresh-meta">
                  <span>
                    {toolsSelectedIds.length > 0
                      ? uiCopy.refreshSelectedMeta(toolsSelectedIds.length)
                      : uiCopy.refreshAllMeta(toolsFamilyCount)}
                  </span>
                  {toolsFamilyIssues > 0 ? (
                    <span className="external-tools-issue-pill">
                      {uiCopy.refreshIssueMeta(toolsFamilyIssues)}
                    </span>
                  ) : null}
                </div>
                <RefreshJobsPanel
                  family={toolsFamily}
                  selectedConnectionIds={toolsSelectedIds}
                  canCreate={toolsFamilyCount > 0}
                />
              </div>
            )}
          </div>
        ) : null}
      </Panel>

      <ConnectionCreateDialog
        open={createFamily === 'gmail'}
        config={gmailFamilyConfig}
        onClose={() => setCreateFamily(null)}
      />
      <ConnectionCreateDialog
        open={createFamily === 'outlook'}
        config={outlookFamilyConfig}
        onClose={() => setCreateFamily(null)}
      />
      <BatchImportDialog
        open={importFamily === 'gmail'}
        config={gmailFamilyConfig}
        onClose={() => setImportFamily(null)}
      />
      <BatchImportDialog
        open={importFamily === 'outlook'}
        config={outlookFamilyConfig}
        onClose={() => setImportFamily(null)}
      />
      <ExportCredentialsDialog
        open={exportFamily !== null}
        config={configOf(exportFamily ?? 'outlook')}
        connectionIds={exportFamily === 'gmail' ? selectedGmailIds : selectedOutlookIds}
        onClose={() => setExportFamily(null)}
      />
      <ConnectionDetailDialog
        mode={detailTarget?.mode ?? null}
        connection={currentDetail}
        config={configOf(currentDetail ? familyOf(currentDetail) : 'outlook')}
        onClose={() => setDetailTarget(null)}
      />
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
        onConfirm={() => bulkDelete.mutate(activeGroups)}
        onCancel={() => setPendingBulkDelete(false)}
      />
    </div>
  );
}
