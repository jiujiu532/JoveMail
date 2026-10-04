import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { SelectDropdown } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { listRemoteGroups, listRemoteTags, patchRemoteConnectionMeta, remoteMailboxKeys } from './remoteMailboxApi';
import type { FamilyConfig, RemoteConnection } from './types';

type Props = {
  connection: RemoteConnection;
  config: FamilyConfig;
  onClose: () => void;
};

export function ConnectionMetaPanel({ connection, config, onClose }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const queryClient = useQueryClient();
  const [displayName, setDisplayName] = useState(connection.display_name || '');
  const [note, setNote] = useState(connection.note || '');
  const [groupId, setGroupId] = useState<number | ''>(connection.group_id ?? '');
  const [tagIds, setTagIds] = useState<number[]>(
    Array.isArray(connection.tags) ? connection.tags.map((tag) => tag.id) : []
  );
  const [proxyUrl, setProxyUrl] = useState('');
  const [clearProxy, setClearProxy] = useState(false);

  useEffect(() => {
    setDisplayName(connection.display_name || '');
    setNote(connection.note || '');
    setGroupId(connection.group_id ?? '');
    setTagIds(Array.isArray(connection.tags) ? connection.tags.map((tag) => tag.id) : []);
    setProxyUrl('');
    setClearProxy(false);
    // 仅在切换到不同连接（id 变化）时才用 props 重置表单；同一连接在后台
    // 刷新（列表 refetch 换了对象引用但 id 不变）时不应覆盖用户尚未保存的编辑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.id]);

  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(config.family),
    queryFn: () => listRemoteGroups(config.family)
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(),
    queryFn: () => listRemoteTags()
  });

  const save = useMutation({
    mutationFn: () => {
      const clearGroup = groupId === '';
      return patchRemoteConnectionMeta(config.family, connection.id, {
        display_name: displayName.trim(),
        note: note.trim(),
        ...(clearGroup ? { clear_group: true } : { group_id: Number(groupId) }),
        tag_ids: tagIds,
        ...(clearProxy ? { clear_proxy: true } : proxyUrl.trim() ? { proxy_url: proxyUrl.trim() } : {})
      });
    },
    onSuccess: async () => {
      toast.success(rm.metaUpdated);
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', config.family] });
      onClose();
    },
    onError: (err: Error) => toast.error(err.message)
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
          <Button variant="primary" size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
            {rm.save}
          </Button>
        </div>
      </div>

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
            onChange={(value) => setGroupId(value ? Number(value) : '')}
            options={[
              { value: '', label: rm.noGroup },
              ...(groups.data || []).map((group) => ({ value: String(group.id), label: group.name }))
            ]}
          />
        </label>
        <div className="api-key-field">
          <span>{rm.tags}</span>
          <div className="remote-tag-checklist">
            {(tags.data || []).length === 0 ? (
              <span className="automation-muted-cell">{rm.noTagsHint}</span>
            ) : (
              (tags.data || []).map((tag) => (
                <label key={tag.id} className="remote-checkbox-row">
                  <input
                    type="checkbox"
                    checked={tagIds.includes(tag.id)}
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
