import { useEffect, useMemo, useState } from 'react';
import { Download, X } from 'lucide-react';
import { toast } from 'sonner';
import { DialogShell, Field, IconButton } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { localizeFamily } from './familyConfig';
import { exportSelectedRemoteConnections, verifyRemoteExportPassword } from './remoteMailboxApi';
import type { FamilyConfig } from './types';

type FamilyExportBatch = {
  config: FamilyConfig;
  connectionIds: number[];
};

type Props = {
  open: boolean;
  config: FamilyConfig;
  connectionIds: number[];
  itemsByFamily?: FamilyExportBatch[];
  onClose: () => void;
};

const EXPORT_BATCH_MAX = 50;

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function chunkIds(ids: number[], size = EXPORT_BATCH_MAX): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

export function ExportCredentialsDialog({ open, config, connectionIds, itemsByFamily, onClose }: Props) {
  const text = useText();
  const copy = text.remoteMailbox;
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);

  const effectiveGroups = useMemo<FamilyExportBatch[]>(() => {
    if (itemsByFamily && itemsByFamily.length > 0) {
      return itemsByFamily.filter((item) => item.connectionIds.length > 0);
    }
    return connectionIds.length > 0 ? [{ config, connectionIds }] : [];
  }, [config, connectionIds, itemsByFamily]);

  const totalCount = useMemo(
    () => effectiveGroups.reduce((sum, group) => sum + group.connectionIds.length, 0),
    [effectiveGroups]
  );

  const displayTitle = useMemo(() => {
    if (effectiveGroups.length > 1) {
      return effectiveGroups
        .map((group) => `${localizeFamily(group.config, text).pageTitle} (${group.connectionIds.length})`)
        .join(' + ');
    }
    const targetConfig = effectiveGroups[0]?.config ?? config;
    return localizeFamily(targetConfig, text).pageTitle;
  }, [config, effectiveGroups, text]);

  useEffect(() => {
    if (!open) {
      setPassword('');
      setPending(false);
    }
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    if (!password.trim() || totalCount === 0 || pending) return;
    setPending(true);
    try {
      const verified = await verifyRemoteExportPassword(password);
      const allLines: string[] = [];
      for (const group of effectiveGroups) {
        for (const chunk of chunkIds(group.connectionIds)) {
          const payload = await exportSelectedRemoteConnections(
            group.config.family,
            chunk,
            verified.verify_token
          );
          const lines = payload.split(/\r?\n/).filter((line) => line.trim().length > 0);
          allLines.push(...lines);
        }
      }
      const exported = allLines.length;
      if (exported === 0) {
        toast.error(copy.nothingToExport);
        return;
      }
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
      const fileScope = effectiveGroups.length > 1 ? 'all' : (effectiveGroups[0]?.config.family ?? config.family);
      downloadTextFile(`remote_connections_${fileScope}_${stamp}.txt`, allLines.join('\n'));
      toast.success(
        exported === totalCount
          ? copy.exportedAll.replace('{count}', String(exported))
          : copy.exportedPartial.replace('{exported}', String(exported)).replace('{total}', String(totalCount))
      );
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : copy.exportFailed);
    } finally {
      setPending(false);
    }
  };

  return (
    <DialogShell
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      className="modal-panel remote-dialog-panel remote-export-dialog"
      titleId="remote-export-title"
      ariaLabel={copy.exportAria}
    >
      <div className="modal-header remote-dialog-header">
        <div>
          <h2 id="remote-export-title">{copy.exportTitle}</h2>
          <p>
            {copy.exportDesc.replace('{count}', String(totalCount)).replace('{title}', displayTitle)}
          </p>
        </div>
        <IconButton
          className="modal-close-btn"
          title={text.common.close}
          ariaLabel={text.common.close}
          onClick={onClose}
          disabled={pending}
        >
          <X size={16} />
        </IconButton>
      </div>

      <div className="modal-body remote-dialog-body">
        <Field
          label={copy.loginPassword}
          type="password"
          value={password}
          onChange={setPassword}
          required
          hint={copy.loginPasswordHint}
        />
      </div>

      <div className="modal-footer remote-dialog-footer">
        <Button variant="secondary" onClick={onClose} disabled={pending}>
          {text.common.cancel}
        </Button>
        <Button
          variant="primary"
          leadingIcon={<Download size={14} />}
          disabled={pending || !password.trim() || totalCount === 0}
          onClick={() => {
            void submit();
          }}
        >
          {pending ? copy.exporting : copy.verifyAndDownload}
        </Button>
      </div>
    </DialogShell>
  );
}
