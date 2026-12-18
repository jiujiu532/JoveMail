import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { SelectDropdown } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { checkedGroups, checkedLabels } from './ConnectionLabels';
import { isProviderAllowed } from './familyConfig';
import { listRemoteGroups, listRemoteTags, patchRemoteConnectionMeta, remoteMailboxKeys } from './remoteMailboxApi';
import type { FamilyConfig, RemoteConnection } from './types';

type Props = {
  connection: RemoteConnection;
  config: FamilyConfig;
  onClose: () => void;
};

export function ConnectionMetaPanel(props: Props) {
  const { connection, config } = props;
  if (connection.access_mode !== 'self_bound' || !isProviderAllowed(config.family, connection.provider_kind)) return null;
  // 只在更换厂商或连接时清空草稿，同一连接的后台刷新保留编辑。
  return <ConnectionMetaForm key={`${config.family}-${connection.id}`} {...props} />;
}

function ConnectionMetaForm({ connection, config, onClose }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [displayName, setDisplayName] = useState(connection.display_name || '');
  const [note, setNote] = useState(connection.note || '');
  const [groupId, setGroupId] = useState<number | ''>(connection.group_id ?? '');
  const [tagIds, setTagIds] = useState<number[]>(
    Array.isArray(connection.tags) ? connection.tags.map((tag) => tag.id) : []
  );
  const [proxyUrl, setProxyUrl] = useState('');
  const [clearProxy, setClearProxy] = useState(false);

  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(config.family),
    queryFn: () => listRemoteGroups(config.family),
    select: (rows) => checkedGroups(rows, config.family)
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(),
    queryFn: listRemoteTags,
    select: (rows) => checkedLabels(rows)
  });

  const familyGroups = groups.data ?? [];
  const labelsReady = groups.isSuccess && tags.isSuccess && !groups.isFetching && !tags.isFetching;
  const validLabels = (groupId === '' || familyGroups.some((group) => group.id === groupId)) &&
    tagIds.length <= 100 && tagIds.every((id) => tags.data?.some((tag) => tag.id === id));
  const save = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async () => {
      const clearGroup = groupId === '';
      const result = await patchRemoteConnectionMeta(config.family, connection.id, {
        display_name: displayName.trim(),
        note: note.trim(),
        ...(clearGroup ? { clear_group: true } : { group_id: Number(groupId) }),
        tag_ids: tagIds,
        ...(clearProxy ? { clear_proxy: true } : proxyUrl.trim() ? { proxy_url: proxyUrl.trim() } : {})
      });
      const confirmedTags = checkedLabels(result?.tags ?? []);
      if (result?.id !== connection.id || result.access_mode !== 'self_bound' || result.provider_kind !== connection.provider_kind ||
        (result.group_id ?? '') !== groupId || confirmedTags.length !== tagIds.length ||
        confirmedTags.some((tag) => !tagIds.includes(tag.id))) throw new Error('Unconfirmed metadata');
    },
    onSuccess: () => {
      toast.success(rm.metaUpdated);
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['remote-connections', config.family] })
  });

  const toggleTag = (id: number) => {
    setTagIds((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
  };

  return (
    <section className="panel-inset remote-meta-panel" aria-label={rm.metaAria}>
      <div className="remote-reader-toolbar">
        <div className="remote-reader-heading">
          <Settings2 size={16} />
          <div>
            <div className="automation-primary-cell">{rm.metaHeading}</div>
            <div className="automation-muted-cell">{connection.address}</div>
          </div>
        </div>
        <div className="table-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {text.common.cancel}
          </Button>
          <Button variant="primary" size="sm" loading={save.isPending} disabled={!labelsReady || !validLabels} onClick={() => save.mutate()}>
            {rm.save}
          </Button>
        </div>
      </div>

      {save.isError && <p role="alert" className="field-error">
        {zh ? '更新结果未确认，请核对账号、分组和标签。' : 'Update unconfirmed. Check the account, group and tags.'}
      </p>}
      {groups.isError || tags.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {zh ? '未能读取分组或标签。' : 'Could not load groups or tags.'}
          <Button size="sm" variant="ghost" loading={groups.isFetching || tags.isFetching} onClick={() => {
            if (groups.isError) void groups.refetch();
            if (tags.isError) void tags.refetch();
          }}>{text.common.retry}</Button>
        </div>
      ) : !validLabels && !groups.isPending && !tags.isPending ? (
        <p role="alert" className="field-error">{zh ? '分组或标签已变更，请关闭后重新核对。' : 'Groups or tags changed. Reopen to review.'}</p>
      ) : null}
      <div className="automation-form-grid">
        <label className="api-key-field">
          <span>{rm.displayName}</span>
          <input
            className="input"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder={rm.optionalPlaceholder}
          />
        </label>
        <label className="api-key-field">
          <span>{rm.note}</span>
          <input
            className="input"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={rm.optionalPlaceholder}
          />
        </label>
        <label className="api-key-field">
          <span>{rm.groups}</span>
          <SelectDropdown
            className="form-select-dropdown"
            value={groupId === '' ? '' : String(groupId)}
            ariaLabel={rm.pickGroupAria}
            disabled={!labelsReady || save.isPending}
            onChange={(value) => setGroupId(value ? Number(value) : '')}
            options={[
              { value: '', label: rm.noGroup },
              ...familyGroups.map((group) => ({ value: String(group.id), label: group.name }))
            ]}
          />
        </label>
        <div className="api-key-field">
          <span>{rm.tags}</span>
          <div className="remote-tag-checklist">
            {(tags.data || []).length === 0 ? (
              <span className="automation-muted-cell">{tags.isPending ? text.common.loading : tags.isError ? '—' :
                (zh ? '可在工具栏的「分组与标签」中创建。' : 'Create tags under Groups and tags in the toolbar.')}</span>
            ) : (
              (tags.data || []).map((tag) => (
                <label key={tag.id} className="remote-checkbox-row">
                  <input
                    type="checkbox"
                    checked={tagIds.includes(tag.id)}
                    disabled={!labelsReady || save.isPending || (tagIds.length >= 100 && !tagIds.includes(tag.id))}
                    onChange={() => toggleTag(tag.id)}
                  />
                  <span>{tag.name}</span>
                </label>
              ))
            )}
          </div>
        </div>
        <label className="api-key-field">
          <span className="field-label-with-tip">{rm.proxyLabel}</span>
          <div className="automation-muted-cell" style={{ marginBottom: 6 }}>
            {connection.proxy_url_set
              ? rm.proxyConfigured.replace('{display}', connection.proxy_url_display || rm.proxyMasked)
              : rm.proxyNotSet}
          </div>
          <input
            className="input mono-input"
            value={proxyUrl}
            onChange={(event) => {
              setProxyUrl(event.target.value);
              if (event.target.value.trim()) setClearProxy(false);
            }}
            placeholder={rm.proxyEditPlaceholder}
            autoComplete="off"
            disabled={clearProxy}
          />
          <label className="remote-checkbox-row" style={{ marginTop: 8 }}>
            <input
              type="checkbox"
              checked={clearProxy}
              onChange={(event) => {
                setClearProxy(event.target.checked);
                if (event.target.checked) setProxyUrl('');
              }}
            />
            <span>{rm.clearProxy}</span>
          </label>
        </label>
      </div>
    </section>
  );
}
