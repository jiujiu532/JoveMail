import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { DialogShell, IconButton, InfoTip } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { ConnectionCreateForm } from './ConnectionCreateForm';
import { defaultScopesFor, isProviderAllowed, localizeFamily, secretKindFor } from './familyConfig';
import { createRemoteConnection } from './remoteMailboxApi';
import type { FamilyConfig, ProviderKind } from './types';

type Props = {
  open: boolean;
  config: FamilyConfig;
  onClose: () => void;
};

export function ConnectionCreateDialog({ open, config, onClose }: Props) {
  const text = useText();
  const copy = text.remoteMailbox;
  const family = localizeFamily(config, text);
  const queryClient = useQueryClient();
  const [providerKind, setProviderKind] = useState<ProviderKind>(config.defaultProvider);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [address, setAddress] = useState('');
  const [secret, setSecret] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [clientId, setClientId] = useState('');
  const [scopes, setScopes] = useState(defaultScopesFor(config.defaultProvider));
  const [resource, setResource] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');

  useEffect(() => {
    if (!open) {
      setSecret('');
      setProxyUrl('');
      setClientId('');
      return;
    }
    setProviderKind(config.defaultProvider);
    setShowAdvanced(false);
    setAddress('');
    setSecret('');
    setDisplayName('');
    setClientId('');
    setScopes(defaultScopesFor(config.defaultProvider));
    setResource('');
    setProxyUrl('');
  }, [config.defaultProvider, open]);

  const createConnection = useMutation({
    mutationFn: () => {
      if (!isProviderAllowed(config.family, providerKind)) {
        throw new Error(copy.providerNotInModule);
      }
      return createRemoteConnection(config.family, {
        provider_kind: providerKind,
        address: address.trim(),
        display_name: displayName.trim() || undefined,
        secret: secret.trim(),
        secret_kind: secretKindFor(providerKind),
        scopes: scopes.trim() || defaultScopesFor(providerKind) || undefined,
        client_id: clientId.trim() || undefined,
        resource: resource.trim() || undefined,
        proxy_url: proxyUrl.trim() || undefined
      });
    },
    onSuccess: async () => {
      toast.success(copy.created);
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', config.family] });
      onClose();
    },
    onError: (err: Error) => toast.error(err.message)
  });

  if (!open) return null;

  const createDisabled =
    createConnection.isPending ||
    !address.trim() ||
    !secret.trim() ||
    (config.supportsCredentialsUpdate && !clientId.trim());

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      className="modal-panel remote-dialog-panel"
      titleId="remote-create-title"
      ariaLabel={copy.createAria.replace('{title}', family.pageTitle)}
    >
      <div className="modal-header remote-dialog-header">
        <div>
          <h2 id="remote-create-title" className="title-with-help">
            <span>{copy.addConnection}</span>
            <InfoTip text={copy.createFormTip} />
          </h2>
          <p>{family.pageTitle}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} ariaLabel={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>

      <div className="modal-body remote-dialog-body">
        <ConnectionCreateForm
          config={config}
          providerKind={providerKind}
          showAdvanced={showAdvanced}
          address={address}
          secret={secret}
          displayName={displayName}
          clientId={clientId}
          scopes={scopes}
          resource={resource}
          proxyUrl={proxyUrl}
          onProviderKindChange={setProviderKind}
          onShowAdvancedChange={setShowAdvanced}
          onAddressChange={setAddress}
          onSecretChange={setSecret}
          onDisplayNameChange={setDisplayName}
          onClientIdChange={setClientId}
          onScopesChange={setScopes}
          onResourceChange={setResource}
          onProxyUrlChange={setProxyUrl}
        />
      </div>

      <div className="modal-footer remote-dialog-footer">
        <Button variant="secondary" onClick={onClose}>
          {text.common.cancel}
        </Button>
        <Button
          variant="primary"
          leadingIcon={<Plus size={14} />}
          disabled={createDisabled}
          onClick={() => createConnection.mutate()}
        >
          {copy.addConnection}
        </Button>
      </div>
    </DialogShell>
  );
}
