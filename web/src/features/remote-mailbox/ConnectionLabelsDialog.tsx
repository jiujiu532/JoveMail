import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderOpen, Plus, Tag, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '../../api';
import { ConfirmModal, DialogShell, IconButton, SelectDropdown } from '../../components/shared';
import { Button, Input } from '../../components/ui';
import { runDeleteRowsEffect } from '../../lib/feedback';
import { remoteFamilyLabel } from '../../lib/remoteFamilies';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { checkedGroups, checkedLabels } from './ConnectionLabels';
import {
  createRemoteGroup, createRemoteTag, deleteRemoteGroup, deleteRemoteTag,
  listRemoteGroups, listRemoteTags, remoteMailboxKeys
} from './remoteMailboxApi';
import type { RemoteFamily } from './types';

type Kind = 'group' | 'tag';
type Label = { id: number; name: string };
type Action = { kind: Kind; name: string; id?: number; family?: RemoteFamily };

type Props = {
  family: RemoteFamily;
  availableFamilies?: RemoteFamily[];
  onClose: () => void;
};

export function ConnectionLabelsDialog(props: Props) {
  return <LabelsEditor key={props.family} {...props} />;
}

function LabelsEditor({ family, availableFamilies, onClose }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const client = useQueryClient();

  const families: RemoteFamily[] =
    availableFamilies && availableFamilies.length > 0 ? availableFamilies : [family];
  const [groupFamily, setGroupFamily] = useState<RemoteFamily>(
    families.includes(family) ? family : families[0]
  );
  const [names, setNames] = useState({ group: '', tag: '' });
  const [remove, setRemove] = useState<Action | null>(null);

  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(groupFamily),
    queryFn: () => listRemoteGroups(groupFamily),
    select: (items) => checkedGroups(items, groupFamily)
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(),
    queryFn: listRemoteTags,
    select: (items) => checkedLabels(items)
  });

  const rows = { group: groups.data ?? [], tag: tags.data ?? [] };

  const change = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async ({ kind, name, id, family: targetFamily }: Action) => {
      const effectiveFamily = targetFamily ?? groupFamily;
      if (id != null) {
        const result = kind === 'group' ? await deleteRemoteGroup(id) : await deleteRemoteTag(id);
        if (result?.ok !== true) throw new Error('Unconfirmed deletion');
        return;
      }
      const result = kind === 'group'
        ? await createRemoteGroup(effectiveFamily, name)
        : await createRemoteTag(name);
      if (
        !Number.isSafeInteger(result?.id) ||
        result.id < 1 ||
        result.name !== name ||
        (kind === 'group' && (!('family' in result) || result.family !== effectiveFamily))
      ) {
        throw new Error('Unconfirmed creation');
      }
    },
    onSuccess: async (_, { kind, id, family: targetFamily }) => {
      const effectiveFamily = targetFamily ?? groupFamily;
      if (id == null) {
        setNames((current) => ({ ...current, [kind]: '' }));
        await client.invalidateQueries({
          queryKey: kind === 'group'
            ? remoteMailboxKeys.groups(effectiveFamily)
            : remoteMailboxKeys.tags()
        });
        toast.success(kind === 'group' ? rm.groupCreated : rm.tagCreated);
        return;
      }
      // 先关闭确认弹窗切回分组/标签列表，再在刷新前播放粒子消散
      setRemove(null);
      await runDeleteRowsEffect([`${kind}-${id}`]);
      // 分组仅属于一个服务商，账号标签删除则影响全部自绑服务商。
      await Promise.all([
        client.invalidateQueries({
          queryKey: kind === 'group'
            ? remoteMailboxKeys.groups(effectiveFamily)
            : remoteMailboxKeys.tags()
        }),
        client.invalidateQueries({
          queryKey: kind === 'group'
            ? ['remote-connections', effectiveFamily]
            : ['remote-connections']
        })
      ]);
      toast.success(kind === 'group' ? rm.groupDeleted : rm.tagDeleted);
    },
    onError: async (_, { kind, id, family: targetFamily }) => {
      const effectiveFamily = targetFamily ?? groupFamily;
      setRemove(null);
      // 失败时不播消散动效，仅刷新核对真实列表状态。
      await Promise.all([
        client.invalidateQueries({
          queryKey: kind === 'group'
            ? remoteMailboxKeys.groups(effectiveFamily)
            : remoteMailboxKeys.tags()
        }),
        id == null
          ? undefined
          : client.invalidateQueries({
              queryKey: kind === 'group'
                ? ['remote-connections', effectiveFamily]
                : ['remote-connections']
            })
      ]);
    }
  });

  const handleGroupFamilyChange = (nextFamily: RemoteFamily) => {
    if (nextFamily === groupFamily) return;
    setGroupFamily(nextFamily);
    setNames((current) => ({ ...current, group: '' }));
    if (change.isError && change.variables?.kind === 'group') {
      change.reset();
    }
  };

  function section(kind: Kind, items: Label[]) {
    const group = kind === 'group';
    const query = group ? groups : tags;
    const adding = change.isPending && change.variables.kind === kind && change.variables.id == null;
    const failed = change.isError && change.variables.kind === kind;
    const conflict = change.error instanceof ApiError && change.error.status === 409;
    const busy = query.isFetching || change.isPending;
    const name = names[kind].trim();
    const duplicate = items.some((row) => row.name === name);
    const ready = query.isSuccess && !busy && !!name && !duplicate;
    const label = group ? rm.newGroup : rm.newTag;
    const sectionTitle = group ? rm.groups : (zh ? '账号标签' : 'Account tags');
    const scopeHint = group
      ? (families.length > 1
          ? (zh ? '仅当前服务商' : 'Provider-scoped')
          : `${remoteFamilyLabel(groupFamily, text)} · ${zh ? '仅当前服务商' : 'Provider-scoped'}`)
      : (zh ? '所有服务商共用' : 'Shared across providers');

    return (
      <section className="connection-labels-section" aria-label={group ? rm.groups : rm.tags}>
        <div className="connection-labels-section-head">
          <div className="connection-labels-section-title-group">
            <span className={`connection-labels-icon-badge ${group ? 'is-group' : 'is-tag'}`} aria-hidden="true">
              {group ? <FolderOpen size={14} /> : <Tag size={14} />}
            </span>
            <h3 className="connection-labels-section-title">{sectionTitle}</h3>
            <span className="connection-labels-scope-pill">{scopeHint}</span>
            <span className="connection-labels-count-pill" aria-label={zh ? `共 ${items.length} 项` : `${items.length} items`}>
              {items.length}
            </span>
          </div>

          {group && families.length > 1 ? (
            <SelectDropdown
              size="sm"
              className="connection-labels-family-select"
              value={groupFamily}
              ariaLabel={zh ? '切换分组所属服务商' : 'Select provider for groups'}
              disabled={change.isPending}
              onChange={(value) => handleGroupFamilyChange(value as RemoteFamily)}
              options={families.map((itemFamily) => ({
                value: itemFamily,
                label: remoteFamilyLabel(itemFamily, text)
              }))}
            />
          ) : null}
        </div>

        <form
          className="connection-labels-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) {
              change.mutate(group ? { kind, name, family: groupFamily } : { kind, name });
            }
          }}
        >
          <Input
            className="min-w-0 flex-1"
            controlSize="sm"
            aria-label={label}
            placeholder={label}
            value={names[kind]}
            disabled={change.isPending}
            aria-invalid={duplicate}
            onChange={(event) => {
              setNames({ ...names, [kind]: event.target.value });
              if (failed) change.reset();
            }}
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            leadingIcon={<Plus size={14} />}
            disabled={!ready}
            loading={adding}
          >
            {group ? rm.addGroupAria : rm.addTagAria}
          </Button>
        </form>

        {(failed || duplicate) && (
          <p role="alert" className="field-error connection-labels-error">
            {duplicate || conflict
              ? (zh ? '名称已存在，请换一个名称。' : 'That name already exists.')
              : (zh ? '更改未确认，请核对列表后再操作。' : 'Change unconfirmed. Check the list before trying again.')}
          </p>
        )}

        {query.isError ? (
          <div role="alert" className="connection-labels-alert">
            <span>{zh ? '暂时无法读取列表' : 'Could not load the list'}</span>
            <Button size="sm" variant="ghost" loading={query.isFetching} onClick={() => void query.refetch()}>
              {text.common.retry}
            </Button>
          </div>
        ) : query.isPending ? (
          <div role="status" className="connection-labels-empty">
            {text.common.loading}
          </div>
        ) : items.length ? (
          <ul className="connection-labels-items">
            {items.map((row) => (
              <li key={row.id} data-row-key={`${kind}-${row.id}`} className="connection-labels-item">
                <span className="connection-labels-item-main">
                  <span className={`connection-labels-item-dot ${group ? 'is-group' : 'is-tag'}`} aria-hidden="true" />
                  <span className="connection-labels-item-name" title={row.name}>
                    {row.name}
                  </span>
                </span>
                <IconButton
                  className="connection-labels-delete-btn"
                  title={(group ? rm.deleteGroupAria : rm.deleteTagAria).replace('{name}', row.name)}
                  disabled={busy}
                  onClick={() => setRemove(group
                    ? { kind, id: row.id, name: row.name, family: groupFamily }
                    : { kind, id: row.id, name: row.name })}
                >
                  <Trash2 size={14} />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : (
          <div className="connection-labels-empty">
            {group
              ? (zh ? `尚无 ${remoteFamilyLabel(groupFamily, text)} 分组，在上方输入名称即可添加。` : `No ${remoteFamilyLabel(groupFamily, text)} groups yet.`)
              : (zh ? '尚无通用标签，在上方输入名称即可添加。' : 'No shared tags yet.')}
          </div>
        )}
      </section>
    );
  }

  if (remove) {
    const group = remove.kind === 'group';
    const query = group ? groups : tags;
    const unchanged = rows[remove.kind].some((row) => row.id === remove.id && row.name === remove.name);
    return (
      <ConfirmModal
        open
        danger
        title={group ? rm.deleteGroup : rm.deleteTag}
        description={
          (group ? rm.deleteGroupDesc : rm.deleteTagDesc).replace('{name}', remove.name) +
          (group ? '' : (zh ? ' 此操作影响所有服务商。' : ' This applies to all providers.'))
        }
        confirmText={text.common.delete}
        confirmLoading={change.isPending}
        confirmDisabled={!unchanged || !query.isSuccess || query.isFetching}
        onConfirm={() => change.mutate(remove)}
        onCancel={() => setRemove(null)}
      />
    );
  }

  return (
    <DialogShell
      open
      className="modal-panel connection-labels-dialog"
      titleId="connection-labels-title"
      onClose={onClose}
      closeOnBackdrop={!change.isPending}
      closeOnEscape={!change.isPending}
    >
      <div className="modal-header">
        <div>
          <h2 id="connection-labels-title">{zh ? '分组与标签' : 'Groups and tags'}</h2>
          <p>
            {zh
              ? `在账号的「${text.placeholders.externalEditMeta}」或勾选后批量操作中分配，并支持按名称搜索。`
              : `Assign via “${text.placeholders.externalEditMeta}” or bulk actions, and filter by name.`}
          </p>
        </div>
        <IconButton
          className="modal-close-btn"
          title={text.common.close}
          disabled={change.isPending}
          onClick={onClose}
        >
          <X size={16} />
        </IconButton>
      </div>
      <div className="modal-body connection-labels-body">
        {section('group', rows.group)}
        {section('tag', rows.tag)}
      </div>
    </DialogShell>
  );
}
