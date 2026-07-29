import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { SelectDropdown } from '../../components/shared';
import { Button } from '../../components/ui';
import { listRemoteGroups, listRemoteTags, patchRemoteConnectionMeta, remoteMailboxKeys } from './remoteMailboxApi';
import type { FamilyConfig, RemoteConnection } from './types';

type Props = {
  connection: RemoteConnection;
  config: FamilyConfig;
  onClose: () => void;
};

export function ConnectionMetaPanel({ connection, config, onClose }: Props) {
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
      toast.success('连接信息已更新');
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', config.family] });
      onClose();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const toggleTag = (id: number) => {
    setTagIds((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
  };

  return (
    <section className="panel-inset remote-meta-panel" aria-label="编辑连接信息">
      <div className="remote-reader-toolbar">
        <div className="remote-reader-heading">
          <Settings2 size={16} />
          <div>
            <div className="automation-primary-cell">编辑连接信息</div>
            <div className="automation-muted-cell">{connection.address}</div>
          </div>
        </div>
        <div className="table-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
            保存
          </Button>
        </div>
      </div>

      <div className="automation-form-grid">
        <label className="api-key-field">
          <span>显示名称</span>
          <input
            className="input"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder="可选"
          />
        </label>
        <label className="api-key-field">
          <span>备注</span>
          <input className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="可选" />
        </label>
        <label className="api-key-field">
          <span>分组</span>
          <SelectDropdown
            className="form-select-dropdown"
            value={groupId === '' ? '' : String(groupId)}
            ariaLabel="选择分组"
            onChange={(value) => setGroupId(value ? Number(value) : '')}
            options={[
              { value: '', label: '不分组' },
              ...(groups.data || []).map((group) => ({ value: String(group.id), label: group.name }))
            ]}
          />
        </label>
        <div className="api-key-field">
          <span>标签</span>
          <div className="remote-tag-checklist">
            {(tags.data || []).length === 0 ? (
              <span className="automation-muted-cell">暂无标签，可在左侧标签栏新建</span>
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
          <span className="field-label-with-tip">
            出站代理
          </span>
          <div className="automation-muted-cell" style={{ marginBottom: 6 }}>
            {connection.proxy_url_set
              ? `已配置：${connection.proxy_url_display || '（脱敏显示）'}`
              : '未配置（直连）'}
          </div>
          <input
            className="input mono-input"
            value={proxyUrl}
            onChange={(event) => {
              setProxyUrl(event.target.value);
              if (event.target.value.trim()) setClearProxy(false);
            }}
            placeholder="留空表示不修改；填写则覆盖。支持 {mail}"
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
            <span>清除代理（改为直连）</span>
          </label>
        </label>
      </div>
    </section>
  );
}
