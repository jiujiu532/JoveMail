import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderPlus, Plus, Tag, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmModal, TitleWithHelp } from '../../components/shared';
import { Button, PageHeader, Panel } from '../../components/ui';
import { useText } from '../../locales';
import '../../styles/automation.css';
import { AutoAuthJobsPanel } from './AutoAuthJobsPanel';
import { BatchImportDialog } from './BatchImportDialog';
import { ConnectionCreateDialog } from './ConnectionCreateDialog';
import { ConnectionDetailDialog, type ConnectionDetailMode } from './ConnectionDetailDialog';
import { ConnectionMessagePanel, type MobileMailStage } from './ConnectionMessagePanel';
import { ConnectionRail } from './ConnectionRail';
import { ExportCredentialsDialog } from './ExportCredentialsDialog';
import { useDebouncedValue } from './debounce';
import { filterConnections, type ConnectionStatusFilter } from './filterConnections';
import { RefreshJobsPanel } from './RefreshJobsPanel';
import {
  bulkDeleteRemoteConnections,
  bulkSyncRemoteConnections,
  createRemoteGroup,
  createRemoteTag,
  deleteRemoteConnection,
  deleteRemoteGroup,
  deleteRemoteTag,
  listRemoteConnections,
  listRemoteGroups,
  listRemoteTags,
  remoteMailboxKeys,
  syncRemoteConnection
} from './remoteMailboxApi';
import type { FamilyConfig, RemoteConnection, RemoteConnectionGroup, RemoteConnectionTag } from './types';

type MobileView = 'rail' | 'mail';

type Props = {
  config: FamilyConfig;
};

export function ProviderMailboxManager({ config }: Props) {
  const text = useText();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search);
  const [statusFilter, setStatusFilter] = useState<ConnectionStatusFilter>('all');
  const [groupFilter, setGroupFilter] = useState<number | null>(null);
  const [tagFilter, setTagFilter] = useState<number | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [detailDialog, setDetailDialog] = useState<ConnectionDetailMode>(null);
  const [pendingDelete, setPendingDelete] = useState<RemoteConnection | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [pendingGroupDelete, setPendingGroupDelete] = useState<RemoteConnectionGroup | null>(null);
  const [pendingTagDelete, setPendingTagDelete] = useState<RemoteConnectionTag | null>(null);
  const [mobileView, setMobileView] = useState<MobileView>('rail');
  const [mobileMailStage, setMobileMailStage] = useState<MobileMailStage>('list');
  const [newGroupName, setNewGroupName] = useState('');
  const [newTagName, setNewTagName] = useState('');

  // Free-text search stays client-side so note/tags/status buckets in filterConnections
  // stay accurate; the list API only scopes by family + group/tag ids.
  const filters = useMemo(
    () => ({ groupId: groupFilter, tagId: tagFilter }),
    [groupFilter, tagFilter]
  );

  const connections = useQuery({
    queryKey: remoteMailboxKeys.connections(config.family, filters),
    queryFn: () => listRemoteConnections(config.family, filters)
  });
  // Family-wide list (no group/tag filter) so refresh canCreate is not disabled by rail filters.
  // When filters are empty this shares the same query key as `connections`.
  const familyConnections = useQuery({
    queryKey: remoteMailboxKeys.connections(config.family),
    queryFn: () => listRemoteConnections(config.family)
  });
  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(config.family),
    queryFn: () => listRemoteGroups(config.family)
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(),
    queryFn: () => listRemoteTags()
  });

  const invalidateAll = async () => {
    await queryClient.invalidateQueries({ queryKey: ['remote-connections', config.family] });
    await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.groups(config.family) });
    await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.tags() });
  };

  const syncConnection = useMutation({
    mutationFn: (id: number) => syncRemoteConnection(config.family, id),
    onSuccess: async (_, connectionId) => {
      toast.success('同步完成');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connectionId) });
      await invalidateAll();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const removeConnection = useMutation({
    mutationFn: (id: number) => deleteRemoteConnection(config.family, id),
    // 一律用 mutation variables，避免请求中取消 modal 把 pendingDelete 置 null 后漏清选中态
    onSuccess: async (_, connectionId) => {
      toast.success('已删除连接及其导入邮件');
      setSelectedId((current) => {
        if (current === connectionId) {
          // 与清选中同步复位移动端分栏；Strict Mode 下重复调用无害
          setMobileView('rail');
          setMobileMailStage('list');
          return null;
        }
        return current;
      });
      setSelectedIds((ids) => ids.filter((id) => id !== connectionId));
      setPendingDelete(null);
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.messages(connectionId) });
      queryClient.removeQueries({ queryKey: ['remote-connection-message', connectionId] });
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.aliases(connectionId) });
      await invalidateAll();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkSync = useMutation({
    // id 列表经 variables 快照传入，避免 pending 期间改勾选导致同步错集合
    mutationFn: (ids: number[]) => bulkSyncRemoteConnections(config.family, ids),
    onSuccess: async (data, ids) => {
      const rows = data.results || [];
      const okCount = rows.filter((row) => row.status === 'healthy' || row.status === 'ok').length;
      toast.success(`批量同步完成：${okCount}/${rows.length}`);
      await Promise.all(ids.map((connectionId) => queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connectionId) })));
      await invalidateAll();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkDelete = useMutation({
    // id 列表经 variables 快照传入，onSuccess 只读 variables 不清渲染期 selectedIds
    mutationFn: (ids: number[]) => bulkDeleteRemoteConnections(config.family, ids),
    onSuccess: async (data, ids) => {
      const rows = data.results || [];
      const deleted = rows.filter((row) => row.status === 'deleted').length;
      toast.success(`批量删除完成：${deleted}/${rows.length}`);
      setSelectedId((current) => {
        if (current && ids.includes(current)) {
          setMobileView('rail');
          return null;
        }
        return current;
      });
      setSelectedIds((current) => current.filter((id) => !ids.includes(id)));
      setPendingBulkDelete(false);
      for (const connectionId of ids) {
        queryClient.removeQueries({ queryKey: remoteMailboxKeys.messages(connectionId) });
        queryClient.removeQueries({ queryKey: ['remote-connection-message', connectionId] });
        queryClient.removeQueries({ queryKey: remoteMailboxKeys.aliases(connectionId) });
      }
      await invalidateAll();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const addGroup = useMutation({
    mutationFn: () => createRemoteGroup(config.family, newGroupName.trim()),
    onSuccess: async () => {
      setNewGroupName('');
      toast.success('分组已创建');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.groups(config.family) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const removeGroup = useMutation({
    mutationFn: (id: number) => deleteRemoteGroup(id),
    onSuccess: async () => {
      if (pendingGroupDelete && groupFilter === pendingGroupDelete.id) setGroupFilter(null);
      setPendingGroupDelete(null);
      toast.success('分组已删除（连接保留，仅清空分组）');
      await invalidateAll();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const addTag = useMutation({
    mutationFn: () => createRemoteTag(newTagName.trim()),
    onSuccess: async () => {
      setNewTagName('');
      toast.success('标签已创建');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.tags() });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const removeTag = useMutation({
    mutationFn: (id: number) => deleteRemoteTag(id),
    onSuccess: async () => {
      if (pendingTagDelete && tagFilter === pendingTagDelete.id) setTagFilter(null);
      setPendingTagDelete(null);
      toast.success('标签已删除');
      await invalidateAll();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const list = useMemo(
    () => (Array.isArray(connections.data) ? connections.data : []),
    [connections.data]
  );
  const familyList = useMemo(
    () => (Array.isArray(familyConnections.data) ? familyConnections.data : []),
    [familyConnections.data]
  );
  const filtered = useMemo(
    () => filterConnections(list, debouncedSearch, statusFilter),
    [list, debouncedSearch, statusFilter]
  );
  const selected = filtered.find((row) => row.id === selectedId) || list.find((row) => row.id === selectedId) || null;
  const detailTarget =
    detailDialog && selectedId
      ? list.find((row) => row.id === selectedId) || filtered.find((row) => row.id === selectedId) || null
      : null;
  const groupList = Array.isArray(groups.data) ? groups.data : [];
  const tagList = Array.isArray(tags.data) ? tags.data : [];

  const selectConnection = (connection: RemoteConnection) => {
    setSelectedId(connection.id);
    setMobileView('mail');
    setMobileMailStage('list');
  };

  const toggleSelected = (id: number, checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) return current.includes(id) ? current : [...current, id];
      return current.filter((value) => value !== id);
    });
  };

  return (
    <div className="automation-page remote-workspace-page">
      <Panel className="automation-panel remote-workspace-panel">
        <PageHeader
          title={<TitleWithHelp title={config.pageTitle} help={config.help} />}
          description={config.pageDescription}
          actions={
            <div className="table-actions">
              <Button variant="secondary" leadingIcon={<Upload size={16} />} onClick={() => setImportOpen(true)}>
                导入账号
              </Button>
              <Button variant="primary" leadingIcon={<Plus size={16} />} onClick={() => setCreateOpen(true)}>
                添加连接
              </Button>
            </div>
          }
        />

        <RefreshJobsPanel
          key={config.family}
          family={config.family}
          selectedConnectionIds={selectedIds}
          canCreate={familyList.length > 0}
        />

        {config.family === 'outlook' ? <AutoAuthJobsPanel family={config.family} /> : null}

        <div className="remote-workspace remote-workspace-with-groups" data-mobile-view={mobileView}>
          <aside className="remote-group-rail" aria-label="连接分组">
            <section className="remote-group-section">
              <div className="remote-group-rail-title">
                <FolderPlus size={13} aria-hidden />
                <span>分组</span>
              </div>
              <button
                type="button"
                className={`remote-group-item ${groupFilter === null ? 'is-active' : ''}`}
                onClick={() => setGroupFilter(null)}
              >
                <span className="remote-group-item-label">全部连接</span>
                <span className="remote-group-count">{list.length}</span>
              </button>
              {groupList.map((group) => (
                <div key={group.id} className={`remote-group-item-row ${groupFilter === group.id ? 'is-active' : ''}`}>
                  <button type="button" className="remote-group-item" onClick={() => setGroupFilter(group.id)}>
                    <span className="remote-group-item-label">{group.name}</span>
                  </button>
                  <button
                    type="button"
                    className="remote-group-delete"
                    onClick={() => setPendingGroupDelete(group)}
                    aria-label={`删除分组 ${group.name}`}
                  >
                    ×
                  </button>
                </div>
              ))}
              <div className="remote-group-create">
                <input
                  className="input remote-group-input"
                  value={newGroupName}
                  onChange={(event) => setNewGroupName(event.target.value)}
                  placeholder="新建分组"
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && newGroupName.trim() && !addGroup.isPending) addGroup.mutate();
                  }}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!newGroupName.trim() || addGroup.isPending}
                  onClick={() => addGroup.mutate()}
                  aria-label="添加分组"
                >
                  +
                </Button>
              </div>
            </section>

            <section className="remote-group-section">
              <div className="remote-group-rail-title">
                <Tag size={13} aria-hidden />
                <span>标签</span>
              </div>
              <button
                type="button"
                className={`remote-group-item ${tagFilter === null ? 'is-active' : ''}`}
                onClick={() => setTagFilter(null)}
              >
                <span className="remote-group-item-label">全部标签</span>
              </button>
              {tagList.map((tag) => (
                <div key={tag.id} className={`remote-group-item-row ${tagFilter === tag.id ? 'is-active' : ''}`}>
                  <button type="button" className="remote-group-item" onClick={() => setTagFilter(tag.id)}>
                    <span className="remote-group-item-label">{tag.name}</span>
                  </button>
                  <button
                    type="button"
                    className="remote-group-delete"
                    onClick={() => setPendingTagDelete(tag)}
                    aria-label={`删除标签 ${tag.name}`}
                  >
                    ×
                  </button>
                </div>
              ))}
              <div className="remote-group-create">
                <input
                  className="input remote-group-input"
                  value={newTagName}
                  onChange={(event) => setNewTagName(event.target.value)}
                  placeholder="新建标签"
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && newTagName.trim() && !addTag.isPending) addTag.mutate();
                  }}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!newTagName.trim() || addTag.isPending}
                  onClick={() => addTag.mutate()}
                  aria-label="添加标签"
                >
                  +
                </Button>
              </div>
            </section>
          </aside>

          <ConnectionRail
            config={config}
            list={filtered}
            selectedId={selectedId}
            selectedIds={selectedIds}
            loading={connections.isLoading}
            errorMessage={connections.isError ? connections.error.message : undefined}
            loadingLabel={text.common.loading}
            search={search}
            statusFilter={statusFilter}
            syncPending={syncConnection.isPending || bulkSync.isPending}
            onSearchChange={setSearch}
            onStatusFilterChange={setStatusFilter}
            onToggleSelect={toggleSelected}
            onToggleSelectAll={(checked) => setSelectedIds(checked ? filtered.map((row) => row.id) : [])}
            onSelect={selectConnection}
            onSync={(connection) => syncConnection.mutate(connection.id)}
            onOpenAliases={(connection) => {
              setSelectedId(connection.id);
              setDetailDialog('aliases');
            }}
            onOpenCredentials={(connection) => {
              setSelectedId(connection.id);
              setDetailDialog('credentials');
            }}
            onOpenMetadata={(connection) => {
              setSelectedId(connection.id);
              setDetailDialog('metadata');
            }}
            onDelete={setPendingDelete}
          />

          <div className="remote-workspace-main">
            {selectedIds.length > 0 ? (
              <div className="remote-bulk-bar">
                <span>已选 {selectedIds.length} 个连接</span>
                <div className="table-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={bulkSync.isPending}
                    onClick={() => bulkSync.mutate([...selectedIds])}
                  >
                    批量同步
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setExportOpen(true)}>
                    导出凭据
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setPendingBulkDelete(true)}>
                    批量删除
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setSelectedIds([])}>
                    清空选择
                  </Button>
                </div>
              </div>
            ) : null}
            {selected ? (
              <ConnectionMessagePanel
                family={config.family}
                key={selected.id}
                connection={selected}
                mobileStage={mobileMailStage}
                onMobileStageChange={setMobileMailStage}
                onBackToAccounts={() => setMobileView('rail')}
              />
            ) : list.length > 0 ? (
              // 仅在「有连接但尚未选中」时给引导；零连接时让中列的空状态独自说话。
              <div className="remote-pane-empty remote-pane-empty-main" role="status">
                <p className="remote-pane-empty-title">未选择连接</p>
                <p className="remote-pane-empty-text">在中间列表点选一个邮箱，即可查看导入邮件。</p>
              </div>
            ) : null}
          </div>
        </div>
      </Panel>

      <ConnectionCreateDialog open={createOpen} config={config} onClose={() => setCreateOpen(false)} />
      <BatchImportDialog open={importOpen} config={config} onClose={() => setImportOpen(false)} />
      <ExportCredentialsDialog
        open={exportOpen}
        config={config}
        connectionIds={selectedIds}
        onClose={() => setExportOpen(false)}
      />
      <ConnectionDetailDialog
        mode={detailDialog}
        connection={detailTarget}
        config={config}
        onClose={() => setDetailDialog(null)}
      />

      <ConfirmModal
        open={Boolean(pendingDelete)}
        title="删除连接"
        description={
          pendingDelete
            ? `将删除连接 ${pendingDelete.address} 及其导入的远程邮件。此操作不可撤销。`
            : ''
        }
        confirmText="删除连接"
        cancelText="取消"
        danger
        confirmLoading={removeConnection.isPending}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (pendingDelete) removeConnection.mutate(pendingDelete.id);
        }}
      />
      <ConfirmModal
        open={pendingBulkDelete}
        title="批量删除连接"
        description={`将删除已选 ${selectedIds.length} 个连接及其导入邮件。跨家族/无权 ID 会被服务端拒绝。`}
        confirmText="批量删除"
        cancelText="取消"
        danger
        confirmLoading={bulkDelete.isPending}
        onCancel={() => setPendingBulkDelete(false)}
        onConfirm={() => bulkDelete.mutate([...selectedIds])}
      />
      <ConfirmModal
        open={Boolean(pendingGroupDelete)}
        title="删除分组"
        description={
          pendingGroupDelete
            ? `删除分组「${pendingGroupDelete.name}」不会删除连接，仅清空关联分组。`
            : ''
        }
        confirmText="删除分组"
        cancelText="取消"
        danger
        confirmLoading={removeGroup.isPending}
        onCancel={() => setPendingGroupDelete(null)}
        onConfirm={() => {
          if (pendingGroupDelete) removeGroup.mutate(pendingGroupDelete.id);
        }}
      />
      <ConfirmModal
        open={Boolean(pendingTagDelete)}
        title="删除标签"
        description={
          pendingTagDelete
            ? `删除标签「${pendingTagDelete.name}」仅移除标签关联，不会删除连接。`
            : ''
        }
        confirmText="删除标签"
        cancelText="取消"
        danger
        confirmLoading={removeTag.isPending}
        onCancel={() => setPendingTagDelete(null)}
        onConfirm={() => {
          if (pendingTagDelete) removeTag.mutate(pendingTagDelete.id);
        }}
      />
    </div>
  );
}
