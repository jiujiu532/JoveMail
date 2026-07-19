import { X } from 'lucide-react';
import { DialogShell } from '../../components/shared';
import { Button } from '../../components/ui';
import { ConnectionAliasPanel } from './ConnectionAliasPanel';
import { ConnectionCredentialsPanel } from './ConnectionCredentialsPanel';
import type { FamilyConfig, RemoteConnection } from './types';

type Props = {
  mode: 'aliases' | 'credentials' | null;
  connection: RemoteConnection | null;
  config: FamilyConfig;
  onClose: () => void;
};

export function ConnectionDetailDialog({ mode, connection, config, onClose }: Props) {
  if (!mode || !connection) return null;

  const title = mode === 'aliases' ? 'JoveMail 本地查询别名' : '更新 / 重新授权凭证';

  return (
    <DialogShell
      open
      onClose={onClose}
      className="modal-panel remote-dialog-panel"
      titleId="remote-detail-title"
      ariaLabel={title}
    >
      <div className="remote-dialog-header">
        <div>
          <h2 id="remote-detail-title">{title}</h2>
          <p>{connection.address}</p>
        </div>
        <Button variant="ghost" size="sm" leadingIcon={<X size={14} />} onClick={onClose} aria-label="关闭">
          关闭
        </Button>
      </div>

      {mode === 'aliases' ? (
        <ConnectionAliasPanel connection={connection} onClose={onClose} />
      ) : (
        <ConnectionCredentialsPanel connection={connection} family={config.family} onClose={onClose} />
      )}
    </DialogShell>
  );
}
