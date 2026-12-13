import { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { toast } from 'sonner';
import { DialogShell, Field, IconButton } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { localizeFamily } from './familyConfig';
import { exportSelectedRemoteConnections, verifyRemoteExportPassword } from './remoteMailboxApi';
import type { FamilyConfig } from './types';

type Props = {
  open: boolean;
  config: FamilyConfig;
  connectionIds: number[];
  onClose: () => void;
};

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

export function ExportCredentialsDialog({ open, config, connectionIds, onClose }: Props) {
  const text = useText();
  const copy = text.remoteMailbox;
  const family = localizeFamily(config, text);
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) {
      setPassword('');
      setPending(false);
    }
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    if (!password.trim() || connectionIds.length === 0 || pending) return;
    setPending(true);
    try {
      const verified = await verifyRemoteExportPassword(password);
      const payload = await exportSelectedRemoteConnections(config.family, connectionIds, verified.verify_token);
      const exported = payload.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
      if (exported === 0) {
        toast.error(copy.nothingToExport);
        return;
      }
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
      downloadTextFile(`remote_connections_${config.family}_${stamp}.txt`, payload);
      toast.success(
        exported === connectionIds.length
          ? copy.exportedAll.replace('{count}', String(exported))
          : copy.exportedPartial.replace('{exported}', String(exported)).replace('{total}', String(connectionIds.length))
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
            {copy.exportDesc.replace('{count}', String(connectionIds.length)).replace('{title}', family.pageTitle)}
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
          disabled={pending || !password.trim() || connectionIds.length === 0}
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
