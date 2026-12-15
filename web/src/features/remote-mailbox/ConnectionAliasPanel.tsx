import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Tags } from 'lucide-react';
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
  const rm = text.remoteMailbox;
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
      toast.success(rm.aliasUpdated);
      // 先清 dirty，再 invalidate，让后续 aliases.data 回流覆盖 draft
      setDirty(false);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.aliases(connection.id) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const appendPlusAlias = () => {
    if (!previewPlus) {
      toast.error(rm.aliasNeedTag);
      return;
    }
    const lines = draft
      .split(/[\n,;]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (lines.some((line) => line.toLowerCase() === previewPlus)) {
      toast.message(rm.aliasAlreadyListed);
      return;
    }
    setDraft(lines.length ? `${lines.join('\n')}\n${previewPlus}` : previewPlus);
    setDirty(true);
    setPlusTag('');
    toast.success(rm.aliasAdded.replace('{address}', previewPlus));
  };

  const localPart = connection.address.split('@')[0] || '';

  return (
    <section className="panel-inset remote-alias-panel" aria-label={rm.aliasPanelAria}>
      <div className="remote-reader-toolbar">
        <div className="remote-reader-heading">
          <Tags size={16} />
          <div>
            <div className="automation-primary-cell">{rm.aliasHeading}</div>
            <div className="automation-muted-cell">{rm.aliasPrimary.replace('{address}', connection.address)}</div>
          </div>
        </div>
        <div className="table-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {text.common.close}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={saveAliases.isPending}
            onClick={() => saveAliases.mutate()}
          >
            {rm.saveAliases}
          </Button>
        </div>
      </div>

      <p className="automation-hint">
        <span className="field-label-with-tip">
          {rm.aliasHint.replace('{primary}', '123@outlook.com').replace('{plus}', '123+shop1@outlook.com')}
          <InfoTip text={rm.aliasPlusTip} />
        </span>
      </p>

      <div className="remote-plus-generator flex flex-wrap items-end gap-2 mb-3">
        <label className="api-key-field min-w-[10rem] flex-1">
          <span>{rm.aliasGenerate}</span>
          <input
            className="input mono-input"
            value={plusTag}
            onChange={(event) => setPlusTag(event.target.value)}
            placeholder={rm.aliasTagPlaceholder}
          />
        </label>
        <div className="automation-muted-cell mono-input px-2 py-2">
          {previewPlus || rm.aliasPreviewFallback.replace('{local}', localPart)}
        </div>
        <Button variant="secondary" size="sm" onClick={appendPlusAlias}>
          {rm.aliasAddToList}
        </Button>
      </div>

      {aliases.isError ? (
        <EmptyState compact tone="error" label={aliases.error.message} />
      ) : aliases.isLoading ? (
        <EmptyState compact tone="neutral" icon={<Loader2 size={16} className="animate-spin" />} label={text.common.loading} />
      ) : (
        <label className="api-key-field">
          <span>{rm.aliasRegistered}</span>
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
