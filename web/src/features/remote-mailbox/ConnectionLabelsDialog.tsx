import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '../../api';
import { ConfirmModal, DialogShell, IconButton } from '../../components/shared';
import { Button, Input } from '../../components/ui';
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
type Action = { kind: Kind; name: string; id?: number };

type Props = { family: RemoteFamily; onClose: () => void };

export function ConnectionLabelsDialog(props: Props) {
  return <LabelsEditor key={props.family} {...props} />;
}

function LabelsEditor({ family, onClose }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const client = useQueryClient();
  const [names, setNames] = useState({ group: '', tag: '' });
  const [remove, setRemove] = useState<Action | null>(null);
  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(family), queryFn: () => listRemoteGroups(family),
    select: (items) => checkedGroups(items, family)
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(), queryFn: listRemoteTags, select: (items) => checkedLabels(items)
  });
  const rows = { group: groups.data ?? [], tag: tags.data ?? [] };
  const change = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async ({ kind, name, id }: Action) => {
      if (id != null) {
        const result = kind === 'group' ? await deleteRemoteGroup(id) : await deleteRemoteTag(id);
        if (result?.ok !== true) throw new Error('Unconfirmed deletion');
        return;
      }
      const result = kind === 'group' ? await createRemoteGroup(family, name) : await createRemoteTag(name);
      if (!Number.isSafeInteger(result?.id) || result.id < 1 || result.name !== name ||
        (kind === 'group' && (!('family' in result) || result.family !== family))) throw new Error('Unconfirmed creation');
    },
    onSuccess: (_, { kind, id }) => {
      if (id == null) setNames((current) => ({ ...current, [kind]: '' }));
      toast.success(kind === 'group'
        ? (id == null ? rm.groupCreated : rm.groupDeleted)
        : (id == null ? rm.tagCreated : rm.tagDeleted));
    },
    onSettled: async (_, _error, { kind, id }) => {
      setRemove(null);
      // 分组仅属于一个服务商，账号标签删除则影响全部自绑服务商。
      await Promise.all([
        client.invalidateQueries({ queryKey: kind === 'group' ? remoteMailboxKeys.groups(family) : remoteMailboxKeys.tags() }),
        id == null ? undefined : client.invalidateQueries({ queryKey: kind === 'group' ? ['remote-connections', family] : ['remote-connections'] })
      ]);
    }
  });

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
    return (
      <section className="grid min-w-0 gap-2 py-4" aria-label={group ? rm.groups : rm.tags}>
        <h3 className="text-sm font-semibold">
          {group ? `${remoteFamilyLabel(family, text)} · ${rm.groups}` : (zh ? '账号标签 · 所有服务商共用' : 'Account tags · All providers')}
        </h3>
        <form className="flex min-w-0 flex-wrap gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (ready) change.mutate({ kind, name });
        }}>
          <Input className="min-w-0 flex-1" controlSize="sm" aria-label={label} placeholder={label} value={names[kind]}
            disabled={change.isPending} aria-invalid={duplicate} onChange={(event) => {
              setNames({ ...names, [kind]: event.target.value });
              if (failed) change.reset();
            }} />
          <Button type="submit" size="sm" variant="secondary" leadingIcon={<Plus size={14} />}
            disabled={!ready} loading={adding}>{group ? rm.addGroupAria : rm.addTagAria}</Button>
        </form>
        {(failed || duplicate) && <p role="alert" className="field-error">
          {duplicate || conflict ? (zh ? '名称已存在，请换一个名称。' : 'That name already exists.')
            : (zh ? '更改未确认，请核对列表后再操作。' : 'Change unconfirmed. Check the list before trying again.')}
        </p>}
        {query.isError ? (
          <div role="alert" className="flex items-center justify-between gap-2 text-sm">
            {zh ? '暂时无法读取列表' : 'Could not load the list'}
            <Button size="sm" variant="ghost" loading={query.isFetching} onClick={() => void query.refetch()}>{text.common.retry}</Button>
          </div>
        ) : query.isPending ? <span role="status">{text.common.loading}</span> : items.length ? (
          <ul className="divide-y divide-[var(--border)]">
            {items.map((row) => (
              <li key={row.id} className="flex min-w-0 items-center justify-between gap-2 py-1 text-sm">
                <span className="min-w-0 truncate" title={row.name}>{row.name}</span>
                <IconButton title={(group ? rm.deleteGroupAria : rm.deleteTagAria).replace('{name}', row.name)}
                  disabled={busy} onClick={() => setRemove({ kind, id: row.id, name: row.name })}>
                  <Trash2 size={14} />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : <span className="text-xs text-[var(--muted)]">{group ? (zh ? '尚无分组' : 'No groups yet') : (zh ? '尚无标签' : 'No tags yet')}</span>}
      </section>
    );
  }

  if (remove) {
    const group = remove.kind === 'group';
    const query = group ? groups : tags;
    const unchanged = rows[remove.kind].some((row) => row.id === remove.id && row.name === remove.name);
    return <ConfirmModal open danger title={group ? rm.deleteGroup : rm.deleteTag}
      description={(group ? rm.deleteGroupDesc : rm.deleteTagDesc).replace('{name}', remove.name) +
        (group ? '' : (zh ? ' 此操作影响所有服务商。' : ' This applies to all providers.'))}
      confirmText={text.common.delete} confirmLoading={change.isPending}
      confirmDisabled={!unchanged || !query.isSuccess || query.isFetching}
      onConfirm={() => change.mutate(remove)} onCancel={() => setRemove(null)} />;
  }
  return (
    <DialogShell open className="modal-panel" titleId="connection-labels-title" onClose={onClose}
      closeOnBackdrop={!change.isPending} closeOnEscape={!change.isPending}>
      <div className="modal-header">
        <div>
          <h2 id="connection-labels-title">{zh ? '分组与标签' : 'Groups and tags'}</h2>
          <p>{zh ? `在账号的「${text.placeholders.externalEditMeta}」中关联，按名称搜索。` : `Assign in “${text.placeholders.externalEditMeta}” and search by name.`}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} disabled={change.isPending} onClick={onClose}><X size={16} /></IconButton>
      </div>
      <div className="min-h-0 divide-y divide-[var(--border)] overflow-y-auto">
        {section('group', rows.group)}
        {section('tag', rows.tag)}
      </div>
    </DialogShell>
  );
}
