import { X } from 'lucide-react';
import { DialogShell } from '../../components/shared';
import { Button } from '../../components/ui';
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
  if (!mode || !connection) return null;

  const title =
    mode === 'aliases' ? 'JoveMail 本地查询别名' : mode === 'credentials' ? '更新 / 重新授权凭证' : '编辑连接信息';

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
        <ConnectionAliasPanel connection={connection} family={config.family} onClose={onClose} />
      ) : mode === 'credentials' ? (
        <ConnectionCredentialsPanel connection={connection} family={config.family} onClose={onClose} />
      ) : (
        <ConnectionMetaPanel key={connection.id} connection={connection} config={config} onClose={onClose} />
      )}
    </DialogShell>
  );
}
