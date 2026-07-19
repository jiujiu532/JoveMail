import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { InfoTip } from '../../components/shared';
import { Button } from '../../components/ui';
import { defaultScopesFor } from './familyConfig';
import { remoteMailboxKeys, updateRemoteCredentials } from './remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from './types';

type Props = {
  connection: RemoteConnection;
  family: RemoteFamily;
  onClose: () => void;
};

export function ConnectionCredentialsPanel({ connection, family, onClose }: Props) {
  const queryClient = useQueryClient();
  const [clientId, setClientId] = useState(connection.client_id || '');
  const [refreshToken, setRefreshToken] = useState('');
  const [scopes, setScopes] = useState(connection.scopes_json || defaultScopesFor(connection.provider_kind));
  const [resource, setResource] = useState(connection.resource || '');

  const updateCredentials = useMutation({
    mutationFn: () =>
      updateRemoteCredentials(connection.id, {
        client_id: clientId.trim(),
        refresh_token: refreshToken.trim(),
        scopes: scopes.trim() || undefined,
        resource: resource.trim() || undefined
      }),
    onSuccess: async () => {
      toast.success('凭证已更新，状态已重置为待同步');
      setRefreshToken('');
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', family] });
      onClose();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  return (
    <section className="panel-inset remote-credentials-panel" aria-label="更新 Outlook 凭证">
      <div className="remote-reader-toolbar">
        <div className="remote-reader-heading">
          <KeyRound size={16} />
          <div>
            <div className="automation-primary-cell">更新 / 重新授权凭证</div>
            <div className="automation-muted-cell">{connection.address}</div>
          </div>
        </div>
        <div className="table-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={updateCredentials.isPending || !clientId.trim() || !refreshToken.trim()}
            onClick={() => updateCredentials.mutate()}
          >
            保存凭证
          </Button>
        </div>
      </div>

      <p className="automation-hint">
        Microsoft refresh token 与 client_id 绑定。更新后不会回显 token；若返回新的 refresh token，服务端会加密持久化。
      </p>

      <div className="automation-form-grid">
        <label className="api-key-field">
          <span className="field-label-with-tip">
            Client ID
            <InfoTip text="签发 refresh token 的应用 client_id，必须与 token 匹配。" />
          </span>
          <input className="input mono-input" value={clientId} onChange={(event) => setClientId(event.target.value)} />
        </label>
        <label className="api-key-field">
          <span className="field-label-with-tip">
            Refresh Token
            <InfoTip text="新的 refresh token。保存后页面不会再次完整显示。" />
          </span>
          <input
            className="input mono-input"
            type="password"
            value={refreshToken}
            onChange={(event) => setRefreshToken(event.target.value)}
            placeholder="粘贴新的 refresh token"
            autoComplete="off"
          />
        </label>
        <label className="api-key-field">
          <span>Scopes（可选）</span>
          <input className="input mono-input" value={scopes} onChange={(event) => setScopes(event.target.value)} />
        </label>
        <label className="api-key-field">
          <span>Resource（可选）</span>
          <input className="input mono-input" value={resource} onChange={(event) => setResource(event.target.value)} />
        </label>
      </div>
    </section>
  );
}
