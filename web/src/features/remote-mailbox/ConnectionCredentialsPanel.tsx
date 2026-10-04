import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { InfoTip } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { defaultScopesFor } from './familyConfig';
import { updateRemoteCredentials } from './remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from './types';

type Props = {
  connection: RemoteConnection;
  family: RemoteFamily;
  onClose: () => void;
};

export function ConnectionCredentialsPanel({ connection, family, onClose }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const queryClient = useQueryClient();
  const [clientId, setClientId] = useState(connection.client_id || '');
  const [refreshToken, setRefreshToken] = useState('');
  const [scopes, setScopes] = useState(connection.scopes_json || defaultScopesFor(connection.provider_kind));
  const [resource, setResource] = useState(connection.resource || '');

  const updateCredentials = useMutation({
    mutationFn: () =>
      updateRemoteCredentials(family, connection.id, {
        client_id: clientId.trim(),
        refresh_token: refreshToken.trim(),
        scopes: scopes.trim() || undefined,
        resource: resource.trim() || undefined
      }),
    onSuccess: async () => {
      toast.success(rm.credentialsUpdated);
      setRefreshToken('');
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', family] });
      onClose();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  return (
    <section className="panel-inset remote-credentials-panel" aria-label={rm.credentialsAria}>
      <div className="remote-reader-toolbar">
        <div className="remote-reader-heading">
          <KeyRound size={16} />
          <div>
            <div className="automation-primary-cell">{rm.credentialsHeading}</div>
            <div className="automation-muted-cell">{connection.address}</div>
          </div>
        </div>
        <div className="table-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {text.common.cancel}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={updateCredentials.isPending || !clientId.trim() || !refreshToken.trim()}
            onClick={() => updateCredentials.mutate()}
          >
            {rm.saveCredentials}
          </Button>
        </div>
      </div>

      <p className="automation-hint">{rm.credentialsHint}</p>

      <div className="automation-form-grid">
        <label className="api-key-field">
          <span className="field-label-with-tip">
            Client ID
            <InfoTip text={rm.credentialsClientIdTip} />
          </span>
          <input className="input mono-input" value={clientId} onChange={(event) => setClientId(event.target.value)} />
        </label>
        <label className="api-key-field">
          <span className="field-label-with-tip">
            Refresh Token
            <InfoTip text={rm.credentialsTokenTip} />
          </span>
          <input
            className="input mono-input"
            type="password"
            value={refreshToken}
            onChange={(event) => setRefreshToken(event.target.value)}
            placeholder={rm.credentialsTokenPlaceholder}
            autoComplete="off"
          />
        </label>
        <label className="api-key-field">
          <span>{rm.scopesOptional}</span>
          <input className="input mono-input" value={scopes} onChange={(event) => setScopes(event.target.value)} />
        </label>
        <label className="api-key-field">
          <span>{rm.resourceOptional}</span>
          <input className="input mono-input" value={resource} onChange={(event) => setResource(event.target.value)} />
        </label>
      </div>
    </section>
  );
}
