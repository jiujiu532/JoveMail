import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronDown,
  Cloud,
  Layers3,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';
import { ConfirmModal, EmptyState, InfoTip, SelectDropdown, StatusPill, TitleWithHelp } from '../components/shared';
import { Button, PageHeader, Panel } from '../components/ui';
import { dnsHelp } from '../lib/automationHelp';
import { useText } from '../locales';
import '../styles/automation.css';

type DNSProvider = {
  id: number;
  provider: string;
  display_name: string;
  enabled: boolean;
  auth_type?: string;
};

type DNSZone = { id: string; name: string; status?: string };

type DNSRecord = {
  id?: string;
  type: string;
  name: string;
  content: string;
  ttl?: number;
  priority?: number;
};

type DNSChange = {
  operation: string;
  before?: DNSRecord;
  after?: DNSRecord;
};

type DNSChangeSet = {
  id: number;
  provider_account_id: number;
  zone_name: string;
  status: string;
  summary?: string;
};

const emptyDesired = (): DNSRecord => ({ type: 'MX', name: '@', content: '', ttl: 300, priority: 10 });

const RECORD_TYPES = ['MX', 'A', 'AAAA', 'CNAME', 'TXT', 'NS', 'SRV'] as const;

export function DNSProvidersPage() {
  const text = useText();
  const queryClient = useQueryClient();

  const [provider, setProvider] = useState('cloudflare');
  const [authType, setAuthType] = useState('token');
  const [displayName, setDisplayName] = useState('Cloudflare 主账号');
  const [secret, setSecret] = useState('');
  const [apiSecret, setAPISecret] = useState('');
  const [email, setEmail] = useState('');
  const [showAddAccount, setShowAddAccount] = useState(false);

  const [selectedProviderId, setSelectedProviderId] = useState<number | ''>('');
  const [zoneName, setZoneName] = useState('');
  const [zoneId, setZoneId] = useState('');
  const [desired, setDesired] = useState<DNSRecord[]>([emptyDesired()]);
  const [replaceMX, setReplaceMX] = useState(false);
  const [allowDeletes, setAllowDeletes] = useState(false);
  const [lastChanges, setLastChanges] = useState<DNSChange[]>([]);
  const [lastSummary, setLastSummary] = useState('');
  const [applyConfirm, setApplyConfirm] = useState<DNSChangeSet | null>(null);

  const providers = useQuery({
    queryKey: ['dns-providers'],
    queryFn: () => api<DNSProvider[]>('/api/dns-providers')
  });
  const changeSets = useQuery({
    queryKey: ['dns-change-sets'],
    queryFn: () => api<DNSChangeSet[]>('/api/dns-change-sets')
  });
  const zones = useQuery({
    queryKey: ['dns-provider-zones', selectedProviderId],
    queryFn: () => api<DNSZone[]>(`/api/dns-providers/${selectedProviderId}/zones`),
    enabled: selectedProviderId !== ''
  });
  const records = useQuery({
    queryKey: ['dns-provider-records', selectedProviderId, zoneId, zoneName],
    queryFn: () => {
      const q = new URLSearchParams();
      if (zoneId) q.set('zone_id', zoneId);
      if (zoneName) q.set('zone_name', zoneName);
      return api<DNSRecord[]>(`/api/dns-providers/${selectedProviderId}/records?${q.toString()}`);
    },
    enabled: selectedProviderId !== '' && Boolean(zoneId || zoneName)
  });

  const list = Array.isArray(providers.data) ? providers.data : [];
  const sets = Array.isArray(changeSets.data) ? changeSets.data : [];
  const zoneList = Array.isArray(zones.data) ? zones.data : [];
  const currentRecords = Array.isArray(records.data) ? records.data : [];
  const selected = useMemo(() => list.find((p) => p.id === selectedProviderId), [list, selectedProviderId]);

  const activeStep = !selectedProviderId ? 1 : !(zoneId || zoneName) ? 2 : lastChanges.length || lastSummary ? 4 : 3;

  useEffect(() => {
    if (provider === 'cloudflare') {
      setAuthType((t) => (t === 'spaceship' ? 'token' : t));
      setDisplayName((c) => (c.includes('Spaceship') ? 'Cloudflare 主账号' : c));
    } else {
      setAuthType('spaceship');
      setDisplayName((c) => (c.includes('Cloudflare') ? 'Spaceship 主账号' : c));
    }
  }, [provider]);

  useEffect(() => {
    if (list.length === 0) setShowAddAccount(true);
  }, [list.length]);

  const createProvider = useMutation({
    mutationFn: () =>
      postJSON('/api/dns-providers', {
        provider,
        display_name: displayName.trim(),
        auth_type: provider === 'cloudflare' ? authType : 'spaceship',
        secret: secret.trim(),
        api_secret: provider === 'spaceship' ? apiSecret.trim() : undefined,
        email: provider === 'cloudflare' && authType === 'api_key' ? email.trim() : undefined
      }),
    onSuccess: async (created) => {
      const row = created as DNSProvider & { validation_error?: string };
      if (row.validation_error) {
        toast.message('账号已保存，但校验未通过', { description: row.validation_error });
      } else {
        toast.success('DNS 账号已添加');
      }
      setSecret('');
      setAPISecret('');
      setEmail('');
      setShowAddAccount(false);
      await queryClient.invalidateQueries({ queryKey: ['dns-providers'] });
      if (row.id) setSelectedProviderId(row.id);
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const validateProvider = useMutation({
    mutationFn: () => postJSON(`/api/dns-providers/${selectedProviderId}/validate`, {}),
    onSuccess: () => toast.success('凭据校验通过'),
    onError: (err: Error) => toast.error(err.message)
  });

  const createChangeSet = useMutation({
    mutationFn: () => {
      if (!selectedProviderId) throw new Error('请选择 DNS 账号');
      if (!zoneName.trim()) throw new Error('请选择或填写 Zone');
      const cleaned = desired
        .map((r) => ({
          type: r.type.trim().toUpperCase(),
          name: r.name.trim() || '@',
          content: r.content.trim(),
          ttl: Number(r.ttl) || 300,
          priority: Number(r.priority) || 0
        }))
        .filter((r) => r.type && r.content);
      // Empty desired falls back to jovemail_mx preset server-side.
      // replace_mx only deletes conflicting MX; allow_deletes is for custom full-set deletes.
      return postJSON(`/api/dns-providers/${selectedProviderId}/change-sets`, {
        zone_name: zoneName.trim(),
        zone_id: zoneId.trim() || undefined,
        desired: cleaned,
        replace_mx: replaceMX,
        allow_deletes: replaceMX ? false : allowDeletes,
        preset: cleaned.length === 0 ? 'jovemail_mx' : undefined
      });
    },
    onSuccess: async (data) => {
      const payload = data as { changes?: DNSChange[]; summary?: string; delete_count?: number };
      setLastChanges(Array.isArray(payload.changes) ? payload.changes : []);
      setLastSummary(payload.summary || '');
      const deletes = Number(payload.delete_count || 0);
      if (deletes > 0) {
        toast.message(payload.summary || 'Change-set 已预览', {
          description: `包含 ${deletes} 条删除，Apply 前请确认`
        });
      } else {
        toast.success(payload.summary || 'Change-set 已预览');
      }
      await queryClient.invalidateQueries({ queryKey: ['dns-change-sets'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const applyChangeSet = useMutation({
    mutationFn: (id: number) => postJSON(`/api/dns-change-sets/${id}/apply`, {}),
    onSuccess: async () => {
      toast.success('DNS 变更已应用');
      await queryClient.invalidateQueries({ queryKey: ['dns-change-sets'] });
      await queryClient.invalidateQueries({ queryKey: ['dns-provider-records', selectedProviderId] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const requestApply = (row: DNSChangeSet) => {
    const summary = row.summary || '';
    const hasDelete = /delete\s+[1-9]/i.test(summary);
    if (hasDelete) {
      setApplyConfirm(row);
      return;
    }
    applyChangeSet.mutate(row.id);
  };

  const pickZone = (value: string) => {
    if (!value) {
      setZoneId('');
      setZoneName('');
      return;
    }
    const found = zoneList.find((z) => z.id === value || z.name === value);
    if (found) {
      setZoneId(found.id);
      setZoneName(found.name);
    } else {
      setZoneName(value);
    }
  };

  const applyJoveMailPreset = () => {
    const host = zoneName ? `mail.${zoneName}` : 'mail.example.com';
    setDesired([{ type: 'MX', name: '@', content: host, ttl: 300, priority: 10 }]);
    toast.message('已填入 JoveMail MX 模板');
  };

  const canCreateAccount = Boolean(
    displayName.trim() &&
      secret.trim() &&
      (provider !== 'spaceship' || apiSecret.trim()) &&
      (provider !== 'cloudflare' || authType !== 'api_key' || email.trim())
  );

  const opTone = (op: string) => {
    if (op === 'create') return 'is-create';
    if (op === 'update') return 'is-update';
    if (op === 'delete') return 'is-delete';
    return '';
  };

  return (
    <div className="automation-page dns-page">
      <Panel className="automation-panel dns-panel">
        <PageHeader
          title={<TitleWithHelp title="DNS 管理" help={dnsHelp} />}
          description="先接账号，再选 Zone，对比现网与期望记录后 Apply。域名登记仍走「域名管理」。"
        />

        <nav className="dns-stepper" aria-label="DNS 流程">
          {[
            { n: 1, label: '账号' },
            { n: 2, label: 'Zone' },
            { n: 3, label: '记录' },
            { n: 4, label: '预览应用' }
          ].map((step) => (
            <div key={step.n} className={`dns-step ${activeStep >= step.n ? 'is-active' : ''} ${activeStep > step.n ? 'is-done' : ''}`}>
              <span className="dns-step-index">{activeStep > step.n ? <CheckCircle2 size={14} /> : step.n}</span>
              <span className="dns-step-label">{step.label}</span>
            </div>
          ))}
        </nav>

        {/* Step 1: Accounts */}
        <section className="dns-section">
          <div className="dns-section-head">
            <div>
              <h3 className="dns-section-title">账号</h3>
              <p className="dns-section-desc">Cloudflare 或 Spaceship 凭据，加密保存后不会回显。</p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              leadingIcon={<Plus size={14} />}
              onClick={() => setShowAddAccount((v) => !v)}
            >
              {showAddAccount ? '收起' : '添加账号'}
            </Button>
          </div>

          {showAddAccount ? (
            <div className="dns-card dns-add-card">
              <div className="dns-field-grid">
                <label className="dns-field">
                  <span>服务商</span>
                  <SelectDropdown
                    className="form-select-dropdown"
                    value={provider}
                    ariaLabel="DNS 服务商"
                    onChange={setProvider}
                    options={[
                      { value: 'cloudflare', label: 'Cloudflare' },
                      { value: 'spaceship', label: 'Spaceship' }
                    ]}
                  />
                </label>
                {provider === 'cloudflare' ? (
                  <label className="dns-field">
                    <span>认证方式</span>
                    <SelectDropdown
                      className="form-select-dropdown"
                      value={authType}
                      ariaLabel="Cloudflare 认证方式"
                      onChange={setAuthType}
                      options={[
                        { value: 'token', label: 'API Token' },
                        { value: 'api_key', label: 'Global API Key + Email' }
                      ]}
                    />
                  </label>
                ) : (
                  <label className="dns-field">
                    <span>认证方式</span>
                    <div className="dns-static-value">API Key + Secret</div>
                  </label>
                )}
                <label className="dns-field dns-field-wide">
                  <span>显示名称</span>
                  <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
                </label>
                <label className="dns-field dns-field-wide">
                  <span>
                    {provider === 'spaceship' ? 'API Key' : authType === 'api_key' ? 'Global API Key' : 'API Token'}
                  </span>
                  <input className="input" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" />
                </label>
                {provider === 'cloudflare' && authType === 'api_key' ? (
                  <label className="dns-field dns-field-wide">
                    <span>账号 Email</span>
                    <input className="input" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
                  </label>
                ) : null}
                {provider === 'spaceship' ? (
                  <label className="dns-field dns-field-wide">
                    <span>API Secret</span>
                    <input className="input" type="password" value={apiSecret} onChange={(e) => setAPISecret(e.target.value)} autoComplete="off" />
                  </label>
                ) : null}
              </div>
              <div className="dns-card-actions">
                <Button variant="ghost" size="sm" onClick={() => setShowAddAccount(false)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  leadingIcon={<Plus size={14} />}
                  disabled={createProvider.isPending || !canCreateAccount}
                  onClick={() => createProvider.mutate()}
                >
                  保存账号
                </Button>
              </div>
            </div>
          ) : null}

          {providers.isError ? (
            <EmptyState label={providers.error.message} />
          ) : providers.isLoading ? (
            <EmptyState label={text.common.loading} />
          ) : list.length === 0 ? (
            <div className="dns-empty-hint">还没有账号。点右上角「添加账号」开始。</div>
          ) : (
            <div className="dns-account-grid" role="listbox" aria-label="DNS 账号列表">
              {list.map((row) => {
                const active = selectedProviderId === row.id;
                return (
                  <button
                    key={row.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`dns-account-card ${active ? 'is-selected' : ''}`}
                    onClick={() => {
                      setSelectedProviderId(row.id);
                      setZoneId('');
                      setZoneName('');
                      setLastChanges([]);
                      setLastSummary('');
                    }}
                  >
                    <span className="dns-account-icon" aria-hidden>
                      <Cloud size={16} />
                    </span>
                    <span className="dns-account-body">
                      <span className="dns-account-name">{row.display_name}</span>
                      <span className="dns-account-meta">
                        {row.provider}
                        {row.auth_type ? ` · ${row.auth_type}` : ''}
                      </span>
                    </span>
                    <StatusPill ok={row.enabled}>{row.enabled ? '启用' : '停用'}</StatusPill>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Step 2-3: Zone + records workspace */}
        <section className={`dns-section ${!selectedProviderId ? 'is-disabled' : ''}`}>
          <div className="dns-section-head">
            <div>
              <h3 className="dns-section-title">Zone 与记录</h3>
              <p className="dns-section-desc">选择 Zone，对照现网记录编辑期望结果，再生成 diff。</p>
            </div>
            <div className="dns-toolbar">
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<ShieldCheck size={14} />}
                disabled={!selectedProviderId || validateProvider.isPending}
                onClick={() => validateProvider.mutate()}
              >
                校验
              </Button>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<RefreshCw size={14} />}
                disabled={!selectedProviderId || zones.isFetching}
                onClick={() => queryClient.invalidateQueries({ queryKey: ['dns-provider-zones', selectedProviderId] })}
              >
                刷新 Zone
              </Button>
            </div>
          </div>

          {!selectedProviderId ? (
            <div className="dns-empty-hint">请先在上方选择一个 DNS 账号。</div>
          ) : (
            <>
              <div className="dns-zone-bar">
                <label className="dns-field">
                  <span>Zone 列表</span>
                  <SelectDropdown
                    className="form-select-dropdown"
                    value={zoneId || zoneName}
                    ariaLabel="Zone"
                    onChange={pickZone}
                    options={[
                      {
                        value: '',
                        label: zones.isFetching ? '加载中…' : zoneList.length ? '选择 Zone' : '无 Zone / 手动填'
                      },
                      ...zoneList.map((z) => ({
                        value: z.id || z.name,
                        label: z.status ? `${z.name} (${z.status})` : z.name
                      }))
                    ]}
                  />
                </label>
                <label className="dns-field">
                  <span>Zone 域名</span>
                  <input
                    className="input"
                    value={zoneName}
                    onChange={(e) => setZoneName(e.target.value)}
                    placeholder="example.com"
                  />
                </label>
                {!selected || selected.provider === 'cloudflare' ? (
                  <label className="dns-field">
                    <span>Cloudflare Zone ID</span>
                    <input className="input mono-input" value={zoneId} onChange={(e) => setZoneId(e.target.value)} placeholder="可选，选列表会自动填" />
                  </label>
                ) : null}
              </div>
              {zones.isError ? <p className="dns-inline-error">{(zones.error as Error).message}</p> : null}

              <div className="dns-records-split">
                <div className="dns-card">
                  <div className="dns-card-head">
                    <div className="dns-card-title">
                      <Layers3 size={15} aria-hidden />
                      <span>现网记录</span>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      leadingIcon={<RefreshCw size={14} />}
                      disabled={!(zoneId || zoneName) || records.isFetching}
                      onClick={() =>
                        queryClient.invalidateQueries({ queryKey: ['dns-provider-records', selectedProviderId] })
                      }
                    >
                      刷新
                    </Button>
                  </div>
                  {!(zoneId || zoneName) ? (
                    <div className="dns-empty-hint">先选 Zone。</div>
                  ) : records.isError ? (
                    <div className="dns-empty-hint is-error">{(records.error as Error).message}</div>
                  ) : records.isLoading ? (
                    <div className="dns-empty-hint">{text.common.loading}</div>
                  ) : currentRecords.length === 0 ? (
                    <div className="dns-empty-hint">暂无记录，或 Token 权限不足。</div>
                  ) : (
                    <div className="dns-record-table-wrap">
                      <table className="dns-record-table">
                        <thead>
                          <tr>
                            <th>类型</th>
                            <th>名称</th>
                            <th>内容</th>
                            <th>TTL</th>
                            <th>优先级</th>
                          </tr>
                        </thead>
                        <tbody>
                          {currentRecords.map((r, i) => (
                            <tr key={`${r.id || r.type}-${i}`}>
                              <td>
                                <span className="dns-type-badge">{r.type}</span>
                              </td>
                              <td className="dns-mono">{r.name}</td>
                              <td className="dns-muted">{r.content}</td>
                              <td>{r.ttl || '—'}</td>
                              <td>{r.priority || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div className="dns-card">
                  <div className="dns-card-head">
                    <div className="dns-card-title">
                      <ChevronDown size={15} aria-hidden />
                      <span>期望记录</span>
                    </div>
                    <div className="dns-toolbar">
                      <Button variant="secondary" size="sm" onClick={applyJoveMailPreset}>
                        JoveMail MX
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        leadingIcon={<Plus size={14} />}
                        onClick={() => setDesired((rows) => [...rows, emptyDesired()])}
                      >
                        加行
                      </Button>
                    </div>
                  </div>
                  <div className="dns-record-table-wrap">
                    <table className="dns-record-table is-editable">
                      <thead>
                        <tr>
                          <th>类型</th>
                          <th>名称</th>
                          <th>内容</th>
                          <th>TTL</th>
                          <th>优先级</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {desired.map((row, index) => (
                          <tr key={index}>
                            <td>
                              <select
                                className="input dns-compact-input"
                                value={row.type}
                                onChange={(e) =>
                                  setDesired((rows) =>
                                    rows.map((r, i) => (i === index ? { ...r, type: e.target.value } : r))
                                  )
                                }
                              >
                                {RECORD_TYPES.map((t) => (
                                  <option key={t} value={t}>
                                    {t}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td>
                              <input
                                className="input dns-compact-input"
                                value={row.name}
                                onChange={(e) =>
                                  setDesired((rows) =>
                                    rows.map((r, i) => (i === index ? { ...r, name: e.target.value } : r))
                                  )
                                }
                              />
                            </td>
                            <td>
                              <input
                                className="input dns-compact-input"
                                value={row.content}
                                onChange={(e) =>
                                  setDesired((rows) =>
                                    rows.map((r, i) => (i === index ? { ...r, content: e.target.value } : r))
                                  )
                                }
                              />
                            </td>
                            <td>
                              <input
                                className="input dns-compact-input"
                                value={String(row.ttl ?? 300)}
                                onChange={(e) =>
                                  setDesired((rows) =>
                                    rows.map((r, i) =>
                                      i === index ? { ...r, ttl: Number(e.target.value) || 300 } : r
                                    )
                                  )
                                }
                              />
                            </td>
                            <td>
                              <input
                                className="input dns-compact-input"
                                value={String(row.priority ?? 0)}
                                onChange={(e) =>
                                  setDesired((rows) =>
                                    rows.map((r, i) =>
                                      i === index ? { ...r, priority: Number(e.target.value) || 0 } : r
                                    )
                                  )
                                }
                              />
                            </td>
                            <td>
                              <Button
                                variant="ghost"
                                size="sm"
                                leadingIcon={<Trash2 size={14} />}
                                aria-label="删除行"
                                onClick={() => setDesired((rows) => rows.filter((_, i) => i !== index))}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <label className="dns-check">
                    <input type="checkbox" checked={replaceMX} onChange={(e) => setReplaceMX(e.target.checked)} />
                    <span>替换冲突 MX（仅删除期望之外的 MX，绝不删 A/AAAA/CNAME/TXT 等）</span>
                  </label>
                  <label className="dns-check">
                    <input
                      type="checkbox"
                      checked={allowDeletes}
                      onChange={(e) => setAllowDeletes(e.target.checked)}
                    />
                    <span>自定义记录允许删除（allow_deletes；默认关闭，仅 upsert）</span>
                  </label>
                </div>
              </div>

              <div className="dns-preview-bar">
                <Button
                  variant="primary"
                  disabled={createChangeSet.isPending || !zoneName.trim()}
                  onClick={() => createChangeSet.mutate()}
                >
                  预览 Diff
                </Button>
                <span className="dns-section-desc">默认只生成 create/update；删除需显式勾选授权。</span>
              </div>

              {lastSummary ? (
                <div className="dns-diff-card">
                  <div className="dns-diff-head">
                    <strong>Diff 摘要</strong>
                    <span>{lastSummary}</span>
                  </div>
                  {lastChanges.length === 0 ? (
                    <p className="dns-section-desc">与现网一致，无变更。</p>
                  ) : (
                    <ul className="dns-diff-list">
                      {lastChanges.map((ch, i) => (
                        <li key={i} className={`dns-diff-item ${opTone(ch.operation)}`}>
                          <span className="dns-diff-op">{ch.operation}</span>
                          <span className="dns-type-badge">{ch.after?.type || ch.before?.type}</span>
                          <code>{ch.after?.name || ch.before?.name}</code>
                          {ch.after ? (
                            <span className="dns-muted">
                              → <code>{ch.after.content}</code>
                            </span>
                          ) : null}
                          {ch.before && ch.operation === 'update' ? (
                            <span className="dns-muted">（现网 {ch.before.content}）</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </>
          )}
        </section>

        {/* Step 4 history */}
        <section className="dns-section">
          <div className="dns-section-head">
            <div>
              <h3 className="dns-section-title">Change-sets</h3>
              <p className="dns-section-desc">预览入库后，在此 Apply。已应用的项不可重复执行。</p>
            </div>
          </div>
          {changeSets.isError ? (
            <EmptyState label={changeSets.error.message} />
          ) : changeSets.isLoading ? (
            <EmptyState label={text.common.loading} />
          ) : sets.length === 0 ? (
            <div className="dns-empty-hint">暂无 change-set。完成预览后会出现在这里。</div>
          ) : (
            <div className="dns-changeset-list">
              {sets.map((row) => (
                <div key={row.id} className="dns-changeset-row">
                  <div className="dns-changeset-main">
                    <span className="dns-changeset-id">#{row.id}</span>
                    <span className="dns-account-name">{row.zone_name}</span>
                    <span className="dns-muted">{row.summary || '—'}</span>
                  </div>
                  <div className="dns-changeset-actions">
                    <StatusPill ok={row.status === 'applied'}>{row.status}</StatusPill>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={applyChangeSet.isPending || row.status === 'applied'}
                      onClick={() => requestApply(row)}
                    >
                      Apply
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </Panel>
      <ConfirmModal
        open={applyConfirm != null}
        title="确认应用含删除的 DNS 变更"
        description={
          applyConfirm
            ? `Change-set #${applyConfirm.id}（${applyConfirm.zone_name}）摘要：${applyConfirm.summary || '含 delete'}。删除不可自动恢复，确认应用到现网？`
            : ''
        }
        danger
        confirmText="确认 Apply"
        cancelText="取消"
        confirmLoading={applyChangeSet.isPending}
        onConfirm={async () => {
          if (!applyConfirm) return;
          const id = applyConfirm.id;
          setApplyConfirm(null);
          await applyChangeSet.mutateAsync(id);
        }}
        onCancel={() => setApplyConfirm(null)}
      />
    </div>
  );
}
