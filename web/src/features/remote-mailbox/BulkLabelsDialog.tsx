import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderOpen, Tag, Tags, X } from 'lucide-react';
import { toast } from 'sonner';
import { DialogShell, IconButton, SegmentedTabs, SelectDropdown } from '../../components/shared';
import { Button } from '../../components/ui';
import { remoteFamilyLabel } from '../../lib/remoteFamilies';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { checkedGroups, checkedLabels } from './ConnectionLabels';
import {
  bulkPatchRemoteConnectionsMeta,
  listRemoteGroups,
  listRemoteTags,
  remoteMailboxKeys
} from './remoteMailboxApi';
import { REMOTE_BATCH_MAX } from './parseImport';
import type { BulkMetaRemoteConnectionsInput, RemoteConnection, RemoteFamily } from './types';

type GroupActionValue = '__keep__' | '__clear__' | string;
type TagMode = 'keep' | 'add' | 'replace' | 'remove';

type Props = {
  open: boolean;
  connections: RemoteConnection[];
  onClose: () => void;
  onOpenManageLabels?: () => void;
};

const KEEP_GROUP = '__keep__';
const CLEAR_GROUP = '__clear__';
const BULK_META_CHUNK_SIZE = REMOTE_BATCH_MAX;

export type BulkMetaRequestBatch = {
  family: RemoteFamily;
  input: BulkMetaRemoteConnectionsInput;
};

/**
 * 将所选连接按服务商分组并按每批最多 50 条分片，生成 bulk-meta 请求载荷。
 * 仅携带分组与标签字段，绝不覆盖显示名、备注或代理配置。
 */
export function buildBulkMetaBatches(params: {
  connections: RemoteConnection[];
  outlookGroupAction: GroupActionValue;
  gmailGroupAction: GroupActionValue;
  tagMode: TagMode;
  selectedTagIds: number[];
  chunkSize?: number;
}): BulkMetaRequestBatch[] {
  const chunkSize = Math.max(1, params.chunkSize ?? BULK_META_CHUNK_SIZE);
  const byFamily: Record<RemoteFamily, number[]> = { outlook: [], gmail: [] };
  for (const row of params.connections) {
    byFamily[familyOf(row)].push(row.id);
  }

  const familyEntries: Array<{ family: RemoteFamily; ids: number[]; groupAction: GroupActionValue }> = [
    { family: 'outlook', ids: byFamily.outlook, groupAction: params.outlookGroupAction },
    { family: 'gmail', ids: byFamily.gmail, groupAction: params.gmailGroupAction }
  ];

  const batches: BulkMetaRequestBatch[] = [];
  for (const { family, ids, groupAction } of familyEntries) {
    if (ids.length === 0) continue;

    const baseMeta: Omit<BulkMetaRemoteConnectionsInput, 'connection_ids'> = {};
    if (groupAction === CLEAR_GROUP) {
      baseMeta.clear_group = true;
    } else if (groupAction !== KEEP_GROUP) {
      baseMeta.group_id = Number(groupAction);
    }

    if (params.tagMode === 'replace') {
      baseMeta.tag_mode = 'replace';
      baseMeta.tag_ids = [...params.selectedTagIds];
    } else if ((params.tagMode === 'add' || params.tagMode === 'remove') && params.selectedTagIds.length > 0) {
      baseMeta.tag_mode = params.tagMode;
      baseMeta.tag_ids = [...params.selectedTagIds];
    }

    if (Object.keys(baseMeta).length === 0) continue;

    for (let i = 0; i < ids.length; i += chunkSize) {
      batches.push({
        family,
        input: {
          connection_ids: ids.slice(i, i + chunkSize),
          ...baseMeta
        }
      });
    }
  }
  return batches;
}

function familyOf(connection: RemoteConnection): RemoteFamily {
  return connection.provider_kind.startsWith('gmail') || connection.provider_kind === 'generic_imap'
    ? 'gmail'
    : 'outlook';
}

export function BulkLabelsDialog({ open, connections, onClose, onOpenManageLabels }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();

  const [outlookGroupAction, setOutlookGroupAction] = useState<GroupActionValue>(KEEP_GROUP);
  const [gmailGroupAction, setGmailGroupAction] = useState<GroupActionValue>(KEEP_GROUP);
  const [tagMode, setTagMode] = useState<TagMode>('keep');
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);

  useEffect(() => {
    if (!open) return;
    setOutlookGroupAction(KEEP_GROUP);
    setGmailGroupAction(KEEP_GROUP);
    setTagMode('keep');
    setSelectedTagIds([]);
  }, [open]);

  const outlookSelected = useMemo(
    () => connections.filter((row) => familyOf(row) === 'outlook'),
    [connections]
  );
  const gmailSelected = useMemo(
    () => connections.filter((row) => familyOf(row) === 'gmail'),
    [connections]
  );
  const presentFamilies = useMemo<RemoteFamily[]>(() => {
    const list: RemoteFamily[] = [];
    if (outlookSelected.length > 0) list.push('outlook');
    if (gmailSelected.length > 0) list.push('gmail');
    return list;
  }, [gmailSelected.length, outlookSelected.length]);

  const outlookGroups = useQuery({
    queryKey: remoteMailboxKeys.groups('outlook'),
    queryFn: () => listRemoteGroups('outlook'),
    select: (rows) => checkedGroups(rows, 'outlook'),
    enabled: open && outlookSelected.length > 0
  });
  const gmailGroups = useQuery({
    queryKey: remoteMailboxKeys.groups('gmail'),
    queryFn: () => listRemoteGroups('gmail'),
    select: (rows) => checkedGroups(rows, 'gmail'),
    enabled: open && gmailSelected.length > 0
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(),
    queryFn: listRemoteTags,
    select: (rows) => checkedLabels(rows),
    enabled: open
  });

  const outlookChangeActive = outlookSelected.length > 0 && outlookGroupAction !== KEEP_GROUP;
  const gmailChangeActive = gmailSelected.length > 0 && gmailGroupAction !== KEEP_GROUP;
  const tagChangeActive =
    tagMode === 'replace' || ((tagMode === 'add' || tagMode === 'remove') && selectedTagIds.length > 0);
  const hasEffectiveChange = outlookChangeActive || gmailChangeActive || tagChangeActive;

  const queriesReady =
    (!outlookChangeActive || (outlookGroups.isSuccess && !outlookGroups.isFetching)) &&
    (!gmailChangeActive || (gmailGroups.isSuccess && !gmailGroups.isFetching)) &&
    (!tagChangeActive || (tags.isSuccess && !tags.isFetching));

  const applyMutation = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async () => {
      // 按服务商分组 + 每 50 条分片调用 bulk-meta，彻底规避逐条 PATCH 触发的 429 限流。
      const batches = buildBulkMetaBatches({
        connections,
        outlookGroupAction,
        gmailGroupAction,
        tagMode,
        selectedTagIds
      });

      let succeeded = 0;
      let failed = 0;
      let total = 0;
      let firstError = '';

      for (const batch of batches) {
        const chunkLen = batch.input.connection_ids.length;
        total += chunkLen;
        try {
          const response = await bulkPatchRemoteConnectionsMeta(batch.family, batch.input);
          const items = Array.isArray(response?.results) ? response.results : null;
          if (items && items.length > 0) {
            for (const item of items) {
              if (item.status === 'updated' || item.status === 'ok' || item.status === 'success') {
                succeeded += 1;
              } else {
                failed += 1;
                if (!firstError && item.error) {
                  firstError = item.error;
                }
              }
            }
          } else {
            succeeded += chunkLen;
          }
        } catch (err) {
          failed += chunkLen;
          if (!firstError && err instanceof Error) {
            firstError = err.message;
          }
        }
      }

      return { succeeded, failed, total, firstError };
    },
    onSuccess: async ({ succeeded, failed, firstError }) => {
      await queryClient.invalidateQueries({ queryKey: ['remote-connections'] });
      if (failed === 0) {
        toast.success(
          zh
            ? `已更新 ${succeeded} 个账号的分组与标签`
            : `Updated groups & tags for ${succeeded} accounts`
        );
        onClose();
        return;
      }
      if (succeeded > 0) {
        toast.warning(
          zh
            ? `已更新 ${succeeded} 个账号，${failed} 个失败`
            : `Updated ${succeeded} accounts, ${failed} failed`
        );
        onClose();
        return;
      }
      toast.error(firstError || (zh ? '批量更新分组与标签失败' : 'Failed to update labels'));
    },
    onError: (err: Error) => {
      toast.error(err.message || (zh ? '批量更新分组与标签失败' : 'Failed to update labels'));
    }
  });

  if (!open) return null;

  const toggleTag = (id: number) => {
    setSelectedTagIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    );
  };

  const summaryText =
    presentFamilies.length > 1
      ? zh
        ? `已选择 ${connections.length} 个账号（Outlook ${outlookSelected.length} · Gmail ${gmailSelected.length}）`
        : `${connections.length} accounts selected (Outlook ${outlookSelected.length} · Gmail ${gmailSelected.length})`
      : presentFamilies.length === 1
        ? zh
          ? `已选择 ${connections.length} 个 ${remoteFamilyLabel(presentFamilies[0], text)} 账号`
          : `${connections.length} ${remoteFamilyLabel(presentFamilies[0], text)} accounts selected`
        : zh
          ? '未选择账号'
          : 'No accounts selected';

  const buildGroupOptions = (family: RemoteFamily) => {
    const list = family === 'outlook' ? (outlookGroups.data ?? []) : (gmailGroups.data ?? []);
    return [
      { value: KEEP_GROUP, label: zh ? '保持不变' : 'Keep unchanged' },
      { value: CLEAR_GROUP, label: zh ? '清除分组' : 'Clear group' },
      ...list.map((group) => ({ value: String(group.id), label: group.name }))
    ];
  };

  const tagItems = tags.data ?? [];
  const mixedFamilies = presentFamilies.length > 1;
  const singleFamily = presentFamilies[0] ?? 'outlook';

  return (
    <DialogShell
      open={open}
      onClose={() => {
        if (!applyMutation.isPending) onClose();
      }}
      closeOnBackdrop={!applyMutation.isPending}
      closeOnEscape={!applyMutation.isPending}
      className="modal-panel remote-dialog-panel bulk-labels-dialog"
      titleId="bulk-labels-title"
      ariaLabel={zh ? '批量设置分组与标签' : 'Bulk assign groups and tags'}
    >
      <div className="modal-header remote-dialog-header">
        <div>
          <h2 id="bulk-labels-title">{zh ? '批量设置分组与标签' : 'Bulk assign groups & tags'}</h2>
          <p>{summaryText}</p>
        </div>
        <IconButton
          className="modal-close-btn"
          title={text.common.close}
          ariaLabel={text.common.close}
          disabled={applyMutation.isPending}
          onClick={onClose}
        >
          <X size={16} />
        </IconButton>
      </div>

      <div className="modal-body bulk-labels-body">
        <section className="connection-labels-section" aria-label={rm.groups}>
          <div className="connection-labels-section-head">
            <div className="connection-labels-section-title-group">
              <span className="connection-labels-icon-badge is-group" aria-hidden="true">
                <FolderOpen size={14} />
              </span>
              <h3 className="connection-labels-section-title">{rm.groups}</h3>
              <span className="connection-labels-scope-pill">
                {zh ? '按服务商分别设置' : 'Scoped per provider'}
              </span>
            </div>
          </div>

          {(outlookGroups.isError || gmailGroups.isError) ? (
            <div role="alert" className="connection-labels-alert">
              <span>{zh ? '暂时无法读取分组列表' : 'Could not load groups'}</span>
              <Button
                size="sm"
                variant="ghost"
                loading={outlookGroups.isFetching || gmailGroups.isFetching}
                onClick={() => {
                  if (outlookGroups.isError) void outlookGroups.refetch();
                  if (gmailGroups.isError) void gmailGroups.refetch();
                }}
              >
                {text.common.retry}
              </Button>
            </div>
          ) : mixedFamilies ? (
            <div className="bulk-labels-group-grid">
              <label className="api-key-field">
                <span>{zh ? `Outlook 分组（${outlookSelected.length}）` : `Outlook group (${outlookSelected.length})`}</span>
                <SelectDropdown
                  size="sm"
                  className="form-select-dropdown"
                  value={outlookGroupAction}
                  ariaLabel={zh ? 'Outlook 分组' : 'Outlook group'}
                  disabled={applyMutation.isPending || outlookGroups.isPending}
                  onChange={setOutlookGroupAction}
                  options={buildGroupOptions('outlook')}
                />
              </label>
              <label className="api-key-field">
                <span>{zh ? `Gmail 分组（${gmailSelected.length}）` : `Gmail group (${gmailSelected.length})`}</span>
                <SelectDropdown
                  size="sm"
                  className="form-select-dropdown"
                  value={gmailGroupAction}
                  ariaLabel={zh ? 'Gmail 分组' : 'Gmail group'}
                  disabled={applyMutation.isPending || gmailGroups.isPending}
                  onChange={setGmailGroupAction}
                  options={buildGroupOptions('gmail')}
                />
              </label>
            </div>
          ) : (
            <label className="api-key-field">
              <span>{zh ? `${remoteFamilyLabel(singleFamily, text)} 分组` : `${remoteFamilyLabel(singleFamily, text)} group`}</span>
              <SelectDropdown
                size="sm"
                className="form-select-dropdown"
                value={singleFamily === 'outlook' ? outlookGroupAction : gmailGroupAction}
                ariaLabel={zh ? `${remoteFamilyLabel(singleFamily, text)} 分组` : `${remoteFamilyLabel(singleFamily, text)} group`}
                disabled={
                  applyMutation.isPending ||
                  (singleFamily === 'outlook' ? outlookGroups.isPending : gmailGroups.isPending)
                }
                onChange={(value) => {
                  if (singleFamily === 'outlook') setOutlookGroupAction(value);
                  else setGmailGroupAction(value);
                }}
                options={buildGroupOptions(singleFamily)}
              />
            </label>
          )}
        </section>

        <section className="connection-labels-section" aria-label={rm.tags}>
          <div className="connection-labels-section-head">
            <div className="connection-labels-section-title-group">
              <span className="connection-labels-icon-badge is-tag" aria-hidden="true">
                <Tag size={14} />
              </span>
              <h3 className="connection-labels-section-title">{zh ? '账号标签' : 'Account tags'}</h3>
              <span className="connection-labels-scope-pill">
                {zh ? '所有服务商共用' : 'Shared across providers'}
              </span>
            </div>
            {onOpenManageLabels ? (
              <button
                type="button"
                className="bulk-labels-manage-link"
                disabled={applyMutation.isPending}
                onClick={() => {
                  onClose();
                  onOpenManageLabels();
                }}
              >
                {zh ? '管理分组与标签' : 'Manage labels'}
              </button>
            ) : null}
          </div>

          <SegmentedTabs
            size="xs"
            variant="solid"
            fullWidth
            value={tagMode}
            ariaLabel={zh ? '标签修改方式' : 'Tag update mode'}
            disabled={applyMutation.isPending}
            onValueChange={setTagMode}
            items={[
              { value: 'keep', label: zh ? '不修改标签' : 'Keep tags' },
              { value: 'add', label: zh ? '追加标签' : 'Add tags' },
              { value: 'replace', label: zh ? '替换为所选' : 'Replace' },
              { value: 'remove', label: zh ? '移除所选' : 'Remove' }
            ]}
          />

          {tagMode !== 'keep' ? (
            tags.isError ? (
              <div role="alert" className="connection-labels-alert">
                <span>{zh ? '暂时无法读取标签列表' : 'Could not load tags'}</span>
                <Button size="sm" variant="ghost" loading={tags.isFetching} onClick={() => void tags.refetch()}>
                  {text.common.retry}
                </Button>
              </div>
            ) : tags.isPending ? (
              <div role="status" className="connection-labels-empty">
                {text.common.loading}
              </div>
            ) : tagItems.length === 0 ? (
              <div className="connection-labels-empty">
                <span>{zh ? '尚无可用标签。' : 'No tags available yet.'}</span>
                {onOpenManageLabels ? (
                  <button
                    type="button"
                    className="bulk-labels-manage-link"
                    onClick={() => {
                      onClose();
                      onOpenManageLabels();
                    }}
                  >
                    {zh ? '去创建标签' : 'Create tags'}
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                <div className="bulk-labels-tag-grid" role="group" aria-label={rm.tags}>
                  {tagItems.map((tag) => {
                    const checked = selectedTagIds.includes(tag.id);
                    return (
                      <label
                        key={tag.id}
                        className={`bulk-labels-tag-chip ${checked ? 'is-selected' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={applyMutation.isPending}
                          onChange={() => toggleTag(tag.id)}
                        />
                        <span className="truncate" title={tag.name}>{tag.name}</span>
                      </label>
                    );
                  })}
                </div>
                <p className="automation-hint">
                  {tagMode === 'replace'
                    ? selectedTagIds.length === 0
                      ? (zh ? '未勾选任何标签时，将清空所选账号的现有标签。' : 'Leaving all unchecked will clear existing tags on selected accounts.')
                      : (zh ? `所选账号的标签将统一替换为这 ${selectedTagIds.length} 个标签。` : `Selected accounts will be set to these ${selectedTagIds.length} tags.`)
                    : tagMode === 'add'
                      ? (zh ? '在保留原有标签的基础上，追加上方勾选的标签。' : 'Adds checked tags while keeping existing tags on each account.')
                      : (zh ? '仅从所选账号中移除上方勾选的标签，其余标签保持不变。' : 'Removes only checked tags while keeping all other tags.')}
                </p>
              </>
            )
          ) : null}
        </section>
      </div>

      <div className="modal-footer remote-dialog-footer">
        <Button variant="secondary" onClick={onClose} disabled={applyMutation.isPending}>
          {text.common.cancel}
        </Button>
        <Button
          variant="primary"
          leadingIcon={<Tags size={14} />}
          loading={applyMutation.isPending}
          disabled={!hasEffectiveChange || !queriesReady || connections.length === 0}
          onClick={() => applyMutation.mutate()}
        >
          {zh ? `应用到 ${connections.length} 个账号` : `Apply to ${connections.length} accounts`}
        </Button>
      </div>
    </DialogShell>
  );
}
