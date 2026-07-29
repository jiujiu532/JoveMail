import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { DialogShell } from '../../components/shared';
import { Button } from '../../components/ui';
import { ConnectionCreateForm } from './ConnectionCreateForm';
import { defaultScopesFor, isProviderAllowed, secretKindFor } from './familyConfig';
import { createRemoteConnection } from './remoteMailboxApi';
import type { FamilyConfig, ProviderKind } from './types';

type Props = {
  open: boolean;
  config: FamilyConfig;
  onClose: () => void;
};

export function ConnectionCreateDialog({ open, config, onClose }: Props) {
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
        throw new Error('该 Provider 不属于当前管理模块');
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
      toast.success('连接已创建');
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
      ariaLabel={`添加 ${config.pageTitle} 连接`}
    >
      <div className="remote-dialog-header">
        <div>
          <h2 id="remote-create-title">添加连接</h2>
          <p>{config.pageTitle}</p>
        </div>
        <Button variant="ghost" size="sm" leadingIcon={<X size={14} />} onClick={onClose} aria-label="关闭">
          关闭
        </Button>
      </div>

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

      <div className="remote-dialog-footer">
        <Button variant="ghost" size="sm" onClick={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          size="sm"
          leadingIcon={<Plus size={14} />}
          disabled={createDisabled}
          onClick={() => createConnection.mutate()}
        >
          添加连接
        </Button>
      </div>
    </DialogShell>
  );
}
