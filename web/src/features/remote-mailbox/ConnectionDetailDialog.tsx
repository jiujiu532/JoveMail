import { X } from 'lucide-react';
import { DialogShell, IconButton } from '../../components/shared';
import { useText } from '../../locales';
import { ConnectionAliasPanel } from './ConnectionAliasPanel';
import { ConnectionCredentialsPanel } from './ConnectionCredentialsPanel';
import { ConnectionMetaPanel } from './ConnectionMetaPanel';
import type { FamilyConfig, RemoteConnection } from './types';

export type ConnectionDetailMode = 'aliases' | 'credentials' | 'metadata' | null;

type Props = {
  mode: ConnectionDetailMode;
  connection: RemoteConnection | null;
  config: FamilyConfig;
  onClose: () => void;
};

export function ConnectionDetailDialog({ mode, connection, config, onClose }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  if (!mode || !connection) return null;

  const title =
    mode === 'aliases'
      ? rm.detailAliasesTitle
      : mode === 'credentials'
        ? rm.detailCredentialsTitle
        : rm.detailMetaTitle;

  return (
    <DialogShell
      open
      onClose={onClose}
      className="modal-panel remote-dialog-panel"
      titleId="remote-detail-title"
      ariaLabel={title}
    >
      <div className="modal-header remote-dialog-header">
        <div>
          <h2 id="remote-detail-title">{title}</h2>
          <p>{connection.address}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} ariaLabel={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>

      <div className="modal-body remote-dialog-body">
        {mode === 'aliases' ? (
          <ConnectionAliasPanel connection={connection} family={config.family} onClose={onClose} />
        ) : mode === 'credentials' ? (
          <ConnectionCredentialsPanel connection={connection} family={config.family} onClose={onClose} />
        ) : (
          <ConnectionMetaPanel key={connection.id} connection={connection} config={config} onClose={onClose} />
        )}
      </div>
    </DialogShell>
  );
}
