import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  ChevronDown,
  Copy,
  Download,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
  Upload
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, EmptyState, IconButton, InfoTip, SegmentedTabs } from '../components/shared';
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

  const toolsFamilyCount = mineRows.filter((row) => familyOf(row) === toolsFamily).length;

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
          <EmptyState variant="quiet" label={labels.externalEmpty} />
        ) : filteredRows.length === 0 ? (
          <EmptyState variant="quiet" label={labels.externalNoMatch} />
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

      <details className="external-tools-disclosure">
        <summary className="external-tools-summary">
          <div className="min-w-0">
            <div className="page-title-with-tip text-sm font-semibold text-[var(--foreground)]">
              <span>{labels.externalBulkTools}</span>
              <span onClick={(event) => event.stopPropagation()}>
                <InfoTip wide text={labels.externalBulkToolsDesc} />
              </span>
            </div>
          </div>
          <ChevronDown size={16} className="shrink-0 text-[var(--muted)]" aria-hidden="true" />
        </summary>
        <div className="external-tools-body">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
            <SegmentedTabs
              size="sm"
              value={toolsFamily}
              ariaLabel={labels.externalBulkTools}
              items={[
                { value: 'outlook', label: remoteFamilyLabel('outlook', text) },
                { value: 'gmail', label: remoteFamilyLabel('gmail', text) }
              ]}
              onValueChange={(value) => setToolsFamily(value as RemoteFamily)}
            />
            <span className="font-mono text-xs tabular-nums text-[var(--muted)]">
              {labels.externalAccountCount.replace('{count}', String(toolsFamilyCount))}
            </span>
          </div>
          <div className="grid gap-4">
            <RefreshJobsPanel
              family={toolsFamily}
              selectedConnectionIds={toolsFamily === 'gmail' ? selectedGmailIds : selectedOutlookIds}
              canCreate={toolsFamilyCount > 0}
            />
            {toolsFamily === 'outlook' ? <AutoAuthJobsPanel family="outlook" /> : null}
          </div>
        </div>
      </details>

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
