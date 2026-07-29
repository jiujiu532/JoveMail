import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Tags } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { EmptyState, InfoTip } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { listRemoteAliases, remoteMailboxKeys, replaceRemoteAliases } from './remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from './types';

type Props = {
  connection: RemoteConnection;
  family: RemoteFamily;
  onClose: () => void;
};

/** Build primaryLocal+tag@domain from connection primary address. */
export function buildPlusAlias(primary: string, tag: string): string | null {
  const normalized = primary.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0) return null;
  let local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  const cleanTag = tag.trim().replace(/[@+\s]/g, '');
  if (!local || !domain || !cleanTag) return null;
  return `${local}+${cleanTag}@${domain}`;
}

export function ConnectionAliasPanel({ connection, family, onClose }: Props) {
  const text = useText();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState('');
  const [plusTag, setPlusTag] = useState('');
  // dirty=true 表示用户已本地编辑；refetch 不得覆盖未保存 draft
  const [dirty, setDirty] = useState(false);

  const aliases = useQuery({
    queryKey: remoteMailboxKeys.aliases(connection.id),
    queryFn: () => listRemoteAliases(family, connection.id)
  });

  // 切换连接时重置 draft/dirty（对齐 ConnectionMetaPanel 仅依赖 connection.id）
  useEffect(() => {
    setDraft('');
    setPlusTag('');
    setDirty(false);
  }, [connection.id]);

  // 仅在未编辑时用服务器数据灌 draft；编辑中的 refetch/invalidate 不覆盖
  useEffect(() => {
    if (dirty || !aliases.data) return;
    setDraft(aliases.data.map((item) => item.normalized_address).join('\n'));
  }, [aliases.data, dirty]);

  const previewPlus = useMemo(
    () => buildPlusAlias(connection.address, plusTag),
    [connection.address, plusTag]
  );

  const saveAliases = useMutation({
    mutationFn: () => {
      const next = draft
        .split(/[\n,;]+/)
        .map((value) => value.trim())
        .filter(Boolean);
      return replaceRemoteAliases(family, connection.id, next);
    },
    onSuccess: async () => {
      toast.success('本地查询别名已更新');
      // 先清 dirty，再 invalidate，让后续 aliases.data 回流覆盖 draft
      setDirty(false);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.aliases(connection.id) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const appendPlusAlias = () => {
    if (!previewPlus) {
      toast.error('请输入标签，例如 shop1');
      return;
    }
    const lines = draft
      .split(/[\n,;]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (lines.some((line) => line.toLowerCase() === previewPlus)) {
      toast.message('该 plus 别名已在列表中');
      return;
    }
    setDraft(lines.length ? `${lines.join('\n')}\n${previewPlus}` : previewPlus);
    setDirty(true);
    setPlusTag('');
    toast.success(`已加入 ${previewPlus}（保存后生效；取信时未保存也会按主号 plus 回退）`);
  };

  return (
    <section className="panel-inset remote-alias-panel" aria-label="JoveMail 本地查询别名">
      <div className="remote-reader-toolbar">
        <div className="remote-reader-heading">
          <Tags size={16} />
          <div>
            <div className="automation-primary-cell">别名 / Plus 地址</div>
            <div className="automation-muted-cell">主号 {connection.address}</div>
          </div>
        </div>
        <div className="table-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={saveAliases.isPending}
            onClick={() => saveAliases.mutate()}
          >
            保存别名
          </Button>
        </div>
      </div>

      <p className="automation-hint">
        <span className="field-label-with-tip">
          商家只导入了主号也可以用 plus 取信：例如主号是 <code>123@outlook.com</code>，注册用
          <code>123+shop1@outlook.com</code> 时，直接用 plus 地址调远程取信即可，邮件在主号收件箱里。
          <InfoTip text="Plus 回退不依赖商家发货里的别名列表：系统会把 123+xxx@outlook.com 自动解析到主号 123@outlook.com。也可在此登记别名便于管理；不会在 Gmail/Microsoft 后台创建别名。" />
        </span>
      </p>

      <div className="remote-plus-generator flex flex-wrap items-end gap-2 mb-3">
        <label className="api-key-field min-w-[10rem] flex-1">
          <span>基于主号生成 plus 别名</span>
          <input
            className="input mono-input"
            value={plusTag}
            onChange={(event) => setPlusTag(event.target.value)}
            placeholder="标签，如 shop1 / siteA"
          />
        </label>
        <div className="automation-muted-cell mono-input px-2 py-2">
          {previewPlus || `${connection.address.split('@')[0]}+标签@...`}
        </div>
        <Button variant="secondary" size="sm" onClick={appendPlusAlias}>
          加入列表
        </Button>
      </div>

      {aliases.isError ? (
        <EmptyState label={aliases.error.message} />
      ) : aliases.isLoading ? (
        <EmptyState label={text.common.loading} />
      ) : (
        <label className="api-key-field">
          <span>已登记的本地查询别名（每行一个，可选）</span>
          <textarea
            className="input mono-input remote-alias-textarea"
            rows={6}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setDirty(true);
            }}
            placeholder={'123+shop1@outlook.com\n123+siteA@outlook.com'}
          />
        </label>
      )}
    </section>
  );
}
