import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';

type DNSProvider = {
  id: number;
  provider: string;
  display_name: string;
  enabled: boolean;
};

type DNSChangeSet = {
  id: number;
  provider_account_id: number;
  zone_name: string;
  status: string;
  summary?: string;
};

export function DNSProvidersPage() {
  const queryClient = useQueryClient();
  const [provider, setProvider] = useState('cloudflare');
  const [displayName, setDisplayName] = useState('Cloudflare 主账号');
  const [secret, setSecret] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState<number | ''>('');
  const [zoneName, setZoneName] = useState('');
  const [zoneId, setZoneId] = useState('');
  const [mxTarget, setMxTarget] = useState('');
  const [recordName, setRecordName] = useState('@');

  const providers = useQuery({
    queryKey: ['dns-providers'],
    queryFn: () => api<DNSProvider[]>('/api/dns-providers')
  });
  const changeSets = useQuery({
    queryKey: ['dns-change-sets'],
    queryFn: () => api<DNSChangeSet[]>('/api/dns-change-sets')
  });

  const createProvider = useMutation({
    mutationFn: () =>
      postJSON('/api/dns-providers', {
        provider,
        display_name: displayName,
        secret
      }),
    onSuccess: async () => {
      toast.success('DNS Provider 已添加');
      setSecret('');
      await queryClient.invalidateQueries({ queryKey: ['dns-providers'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const createChangeSet = useMutation({
    mutationFn: () => {
      if (!selectedProviderId) throw new Error('请选择 Provider');
      const operations = {
        zone_id: zoneId,
        mx_target: mxTarget || `mail.${zoneName}`,
        name: recordName || '@'
      };
      return postJSON(`/api/dns-providers/${selectedProviderId}/change-sets`, {
        zone_name: zoneName,
        summary: `MX ${recordName || '@'} -> ${operations.mx_target}`,
        operations
      });
    },
    onSuccess: async () => {
      toast.success('Change-set 已预览保存');
      await queryClient.invalidateQueries({ queryKey: ['dns-change-sets'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const applyChangeSet = useMutation({
    mutationFn: (id: number) => postJSON(`/api/dns-change-sets/${id}/apply`, {}),
    onSuccess: async () => {
      toast.success('已提交 apply');
      await queryClient.invalidateQueries({ queryKey: ['dns-change-sets'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const list = Array.isArray(providers.data) ? providers.data : [];
  const sets = Array.isArray(changeSets.data) ? changeSets.data : [];
  const selected = useMemo(() => list.find((p) => p.id === selectedProviderId), [list, selectedProviderId]);

  return (
    <div className="page-card" style={{ padding: 20 }}>
      <h2 style={{ marginTop: 0 }}>DNS Providers</h2>
      <p style={{ color: 'var(--muted)', marginBottom: 16 }}>
        Cloudflare / Spaceship 账号、MX change-set 预览与 apply（ShiroMail 能力）。Token 加密保存。
      </p>

      <h3>1. 添加 Provider</h3>
      <div style={{ display: 'grid', gap: 8, maxWidth: 560, marginBottom: 24 }}>
        <select value={provider} onChange={(e) => setProvider(e.target.value)}>
          <option value="cloudflare">Cloudflare</option>
          <option value="spaceship">Spaceship</option>
        </select>
        <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="显示名称" />
        <input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="API Token" type="password" />
        <button type="button" onClick={() => createProvider.mutate()} disabled={createProvider.isPending}>
          添加 Provider
        </button>
      </div>

      <div className="data-table-wrap" style={{ marginBottom: 28 }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Provider</th>
              <th>名称</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {list.map((row) => (
              <tr key={row.id}>
                <td>{row.id}</td>
                <td>{row.provider}</td>
                <td>{row.display_name}</td>
                <td>{row.enabled ? '启用' : '停用'}</td>
              </tr>
            ))}
            {!providers.isLoading && list.length === 0 && (
              <tr>
                <td colSpan={4}>暂无 DNS Provider。</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <h3>2. MX Change-set 向导</h3>
      <div style={{ display: 'grid', gap: 8, maxWidth: 560, marginBottom: 24 }}>
        <select
          value={selectedProviderId}
          onChange={(e) => setSelectedProviderId(e.target.value ? Number(e.target.value) : '')}
        >
          <option value="">选择 Provider</option>
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              #{p.id} {p.display_name} ({p.provider})
            </option>
          ))}
        </select>
        <input value={zoneName} onChange={(e) => setZoneName(e.target.value)} placeholder="Zone 域名，如 example.com" />
        {(!selected || selected.provider === 'cloudflare') && (
          <input
            value={zoneId}
            onChange={(e) => setZoneId(e.target.value)}
            placeholder="Cloudflare Zone ID（apply 必填）"
          />
        )}
        <input value={recordName} onChange={(e) => setRecordName(e.target.value)} placeholder="记录名，默认 @" />
        <input
          value={mxTarget}
          onChange={(e) => setMxTarget(e.target.value)}
          placeholder={zoneName ? `MX 目标，默认 mail.${zoneName}` : 'MX 目标主机名'}
        />
        <button type="button" onClick={() => createChangeSet.mutate()} disabled={createChangeSet.isPending || !selectedProviderId}>
          创建预览 Change-set
        </button>
      </div>

      <h3>3. Change-sets</h3>
      <div className="data-table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Zone</th>
              <th>状态</th>
              <th>摘要</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {sets.map((row) => (
              <tr key={row.id}>
                <td>{row.id}</td>
                <td>{row.zone_name}</td>
                <td>{row.status}</td>
                <td>{row.summary}</td>
                <td>
                  <button
                    type="button"
                    disabled={row.status === 'applied' || applyChangeSet.isPending}
                    onClick={() => applyChangeSet.mutate(row.id)}
                  >
                    Apply
                  </button>
                </td>
              </tr>
            ))}
            {!changeSets.isLoading && sets.length === 0 && (
              <tr>
                <td colSpan={5}>暂无 change-set。先添加 Provider 并填写 Zone/MX 信息。</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
