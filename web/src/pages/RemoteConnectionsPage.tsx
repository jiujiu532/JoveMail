import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';

type RemoteConnection = {
  id: number;
  provider_kind: string;
  address: string;
  display_name?: string;
  status: string;
  secret_kind?: string;
};

const PROVIDERS = [
  { value: 'microsoft_graph', label: 'Microsoft Graph' },
  { value: 'microsoft_imap', label: 'Microsoft IMAP' },
  { value: 'gmail_imap', label: 'Gmail IMAP' },
  { value: 'generic_imap', label: '通用 IMAP' }
] as const;

export function RemoteConnectionsPage() {
  const queryClient = useQueryClient();
  const [providerKind, setProviderKind] = useState<string>('gmail_imap');
  const [address, setAddress] = useState('');
  const [secret, setSecret] = useState('');
  const connections = useQuery({
    queryKey: ['remote-connections'],
    queryFn: () => api<RemoteConnection[]>('/api/remote-connections')
  });

  const createConnection = useMutation({
    mutationFn: () =>
      postJSON('/api/remote-connections', {
        provider_kind: providerKind,
        address,
        secret,
        secret_kind: providerKind.startsWith('microsoft') ? 'oauth_refresh' : 'app_password',
        scopes: providerKind === 'microsoft_imap' ? 'IMAP.AccessAsUser.All offline_access' : providerKind === 'microsoft_graph' ? 'Mail.Read offline_access' : ''
      }),
    onSuccess: async () => {
      toast.success('连接已创建');
      setSecret('');
      await queryClient.invalidateQueries({ queryKey: ['remote-connections'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const syncConnection = useMutation({
    mutationFn: (id: number) => postJSON(`/api/remote-connections/${id}/sync`, {}),
    onSuccess: async () => {
      toast.success('同步已触发');
      await queryClient.invalidateQueries({ queryKey: ['remote-connections'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const list = Array.isArray(connections.data) ? connections.data : [];

  return (
    <div className="page-card" style={{ padding: 20 }}>
      <h2 style={{ marginTop: 0 }}>远程邮箱连接</h2>
      <p style={{ color: 'var(--muted)', marginBottom: 16 }}>
        管理 Outlook/Hotmail/Gmail/IMAP 账号（行为基线参考 outlookEmail）。凭据加密存储，不会再次回显。
      </p>
      <div style={{ display: 'grid', gap: 8, maxWidth: 560, marginBottom: 20 }}>
        <select value={providerKind} onChange={(e) => setProviderKind(e.target.value)}>
          {PROVIDERS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
        <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="邮箱地址" />
        <input
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={providerKind.startsWith('microsoft') ? 'Refresh Token' : 'App Password / IMAP 密码'}
          type="password"
        />
        <button type="button" onClick={() => createConnection.mutate()} disabled={createConnection.isPending}>
          添加连接
        </button>
      </div>
      <div className="data-table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>类型</th>
              <th>地址</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {list.map((row) => (
              <tr key={row.id}>
                <td>{row.provider_kind}</td>
                <td>{row.address}</td>
                <td>{row.status}</td>
                <td>
                  <button type="button" onClick={() => syncConnection.mutate(row.id)} disabled={syncConnection.isPending}>
                    同步
                  </button>
                </td>
              </tr>
            ))}
            {!connections.isLoading && list.length === 0 && (
              <tr>
                <td colSpan={4}>暂无远程连接。</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
