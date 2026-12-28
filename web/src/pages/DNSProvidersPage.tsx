import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronUp,
  Cloud,
  Layers3,
  ListChecks,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2
} from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';
import { ConsoleHubContext } from '../components/layout/ConsoleHubContext';
import { ConfirmModal, EmptyState, InfoTip, SelectDropdown, StatusPill, TitleWithHelp } from '../components/shared';
import { Button, PageHeader } from '../components/ui';
import type { HelpBlock } from '../lib/automationHelp';
import { dnsErrorMessage } from '../lib/dnsErrors';
import { useText } from '../locales';
import { useAppStore } from '../store';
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
const RECORD_TYPE_OPTIONS = RECORD_TYPES.map((t) => ({ value: t, label: t }));

function parseInitialZoneRef(ref?: string): { zoneId: string; zoneName: string; raw: string } {
  const trimmed = (ref ?? '').trim();
  if (!trimmed) return { zoneId: '', zoneName: '', raw: '' };
  if (trimmed.startsWith('id:')) {
    const value = trimmed.slice(3).trim();
    return { zoneId: value, zoneName: '', raw: value };
  }
  if (trimmed.startsWith('name:')) {
    const value = trimmed.slice(5).trim();
    return { zoneId: '', zoneName: value, raw: value };
  }
  if (trimmed.includes('.')) {
    return { zoneId: '', zoneName: trimmed, raw: trimmed };
  }
  return { zoneId: trimmed, zoneName: '', raw: trimmed };
}

export type DNSProvidersPageProps = {
  /** 由 `/admin/dns-providers/$accountId` 子页传入的初始账号 ID */
  initialAccountId?: number;
  /** 由 `/admin/dns-providers/$accountId/zones/$zoneRef/records` 子页传入的初始 Zone 标识 */
  initialZoneRef?: string;
};

export function DNSProvidersPage({ initialAccountId, initialZoneRef }: DNSProvidersPageProps = {}) {
  const text = useText();
  const inHub = useContext(ConsoleHubContext);
  const queryClient = useQueryClient();
  const help = useMemo<HelpBlock>(
    () => ({
      title: text.dns.title,
      summary: text.dns.helpSummary,
      steps: [text.dns.helpStep1, text.dns.helpStep2, text.dns.helpStep3, text.dns.helpStep4],
      tips: [text.dns.helpTip1, text.dns.helpTip2, text.dns.helpTip3]
    }),
    [text]
  );

  const [provider, setProvider] = useState('cloudflare');
  const [authType, setAuthType] = useState('token');
  const [displayName, setDisplayName] = useState('');
  const [secret, setSecret] = useState('');
  const [apiSecret, setAPISecret] = useState('');
  const [email, setEmail] = useState('');
  const [showAddAccount, setShowAddAccount] = useState(false);

  const initialZone = useMemo(() => parseInitialZoneRef(initialZoneRef), [initialZoneRef]);
  const [selectedProviderId, setSelectedProviderId] = useState<number | ''>(() =>
    initialAccountId && Number.isInteger(initialAccountId) && initialAccountId > 0
      ? initialAccountId
      : ''
  );
  const [zoneName, setZoneName] = useState(() => initialZone.zoneName);
  const [zoneId, setZoneId] = useState(() => initialZone.zoneId);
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

  const list = useMemo(
    () => (Array.isArray(providers.data) ? providers.data : []),
    [providers.data]
  );
  const sets = Array.isArray(changeSets.data) ? changeSets.data : [];
  const zoneList = useMemo(
    () => (Array.isArray(zones.data) ? zones.data : []),
    [zones.data]
  );
  const currentRecords = Array.isArray(records.data) ? records.data : [];
  const selected = useMemo(() => list.find((p) => p.id === selectedProviderId), [list, selectedProviderId]);

  const appliedInitialZoneSigRef = useRef<string | null>(null);

  // 路由参数变化时同步目标 DNS 账号与初始 Zone（D03 / D04）
  useEffect(() => {
    if (initialAccountId && Number.isInteger(initialAccountId) && initialAccountId > 0) {
      setSelectedProviderId(initialAccountId);
    }
  }, [initialAccountId]);

  useEffect(() => {
    if (!initialZone.raw) return;
    // 仅在仍处于初始路由账号下才自动套用 initialZone，避免在 D04 页内切换至其他账号时被旧路由拉回
    if (initialAccountId && selectedProviderId !== initialAccountId) return;
    const baseSig = `${initialAccountId ?? ''}:${initialZone.raw}`;
    const found = zoneList.find((z) => z.id === initialZone.raw || z.name === initialZone.raw);
    if (found) {
      const resolvedSig = `${baseSig}:matched`;
      if (appliedInitialZoneSigRef.current === resolvedSig) return;
      appliedInitialZoneSigRef.current = resolvedSig;
      setZoneId(found.id);
      setZoneName(found.name);
      return;
    }
    if (appliedInitialZoneSigRef.current === baseSig || appliedInitialZoneSigRef.current === `${baseSig}:matched`) {
      return;
    }
    appliedInitialZoneSigRef.current = baseSig;
    setZoneId(initialZone.zoneId);
    setZoneName(initialZone.zoneName);
  }, [initialAccountId, initialZone.raw, initialZone.zoneId, initialZone.zoneName, selectedProviderId, zoneList]);

  const activeStep = !selectedProviderId ? 1 : !(zoneId || zoneName) ? 2 : lastChanges.length || lastSummary ? 4 : 3;

  const dns = text.dns;
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const cloudflare = selected?.provider === 'cloudflare';
  const ttlLabel = (ttl?: number) => {
    if (ttl === 1 && cloudflare) return zh ? '自动' : 'Auto';
    return ttl ? `${ttl} s` : '—';
  };
  const invalidTTL = desired.some(({ ttl }) => ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl < 1 || (ttl === 1 && !cloudflare)));
  const defaultCloudflareName = dns.defaultCloudflareName;
  const defaultSpaceshipName = dns.defaultSpaceshipName;

  useEffect(() => {
    if (provider === 'cloudflare') {
      setAuthType((t) => (t === 'spaceship' ? 'token' : t));
      setDisplayName((c) => (!c.trim() || c === defaultSpaceshipName ? defaultCloudflareName : c));
    } else {
      setAuthType('spaceship');
      setDisplayName((c) => (!c.trim() || c === defaultCloudflareName ? defaultSpaceshipName : c));
    }
  }, [defaultCloudflareName, defaultSpaceshipName, provider]);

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
        toast.message(dns.savedUnvalidated, { description: row.validation_error });
      } else {
        toast.success(dns.accountAdded);
      }
      setSecret('');
      setAPISecret('');
      setEmail('');
      setShowAddAccount(false);
      await queryClient.invalidateQueries({ queryKey: ['dns-providers'] });
      if (row.id) setSelectedProviderId(row.id);
    },
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text))
  });

  const validateProvider = useMutation({
    mutationFn: () => postJSON(`/api/dns-providers/${selectedProviderId}/validate`, {}),
    onSuccess: () => toast.success(dns.validated),
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text))
  });

  const createChangeSet = useMutation({
    mutationFn: () => {
      if (!selectedProviderId) throw new Error(dns.pickAccount);
      if (!zoneName.trim()) throw new Error(dns.pickOrFillZone);
      const cleaned = desired
        .map((r) => ({
          type: r.type.trim().toUpperCase(),
          name: r.name.trim() || '@',
          content: r.content.trim(),
          ttl: r.ttl,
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
        toast.message(payload.summary || dns.previewed, {
          description: dns.previewDeletes.replace('{count}', String(deletes))
        });
      } else {
        toast.success(payload.summary || dns.previewed);
      }
      await queryClient.invalidateQueries({ queryKey: ['dns-change-sets'] });
    },
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text))
  });

  const applyChangeSet = useMutation({
    mutationFn: (id: number) => postJSON(`/api/dns-change-sets/${id}/apply`, {}),
    onSuccess: async () => {
      toast.success(dns.applied);
      await queryClient.invalidateQueries({ queryKey: ['dns-change-sets'] });
      await queryClient.invalidateQueries({ queryKey: ['dns-provider-records', selectedProviderId] });
    },
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text))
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
    toast.message(dns.mxPresetFilled);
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

  // 将变更操作和变更集状态映射为本地化文案，避免中文界面裸露英文枚举
  const opLabel = (op: string) => {
    if (op === 'create') return zh ? '新增' : 'Create';
    if (op === 'update') return zh ? '更新' : 'Update';
    if (op === 'delete') return zh ? '删除' : 'Delete';
    return op;
  };

  const changeSetStatusLabel = (status: string) => {
    if (status === 'applied') return zh ? '已应用' : 'Applied';
    if (status === 'pending' || status === 'draft') return zh ? '待应用' : 'Pending';
    if (status === 'preview' || status === 'previewed') return zh ? '已预览' : 'Previewed';
    if (status === 'failed') return zh ? '失败' : 'Failed';
    return status;
  };

  return (
    <div className="automation-page dns-page">
      <div className="dns-workbench-stack">
        {!inHub ? (
          <PageHeader title={<TitleWithHelp title={dns.title} help={help} />} />
        ) : null}

        <div className="dns-stepper-bar">
          <nav className="dns-stepper" aria-label={dns.stepperAria}>
            {[
              { n: 1, label: dns.stepAccount },
              { n: 2, label: dns.stepZone },
              { n: 3, label: dns.stepRecords },
              { n: 4, label: dns.stepPreview }
            ].map((step) => (
              <div key={step.n} className={`dns-step ${activeStep >= step.n ? 'is-active' : ''} ${activeStep > step.n ? 'is-done' : ''}`}>
                <span className="dns-step-index">{activeStep > step.n ? <CheckCircle2 size={14} /> : step.n}</span>
                <span className="dns-step-label">{step.label}</span>
              </div>
            ))}
          </nav>
          {inHub ? (
            <div className="dns-stepper-help title-with-help">
              <InfoTip wide text={`${help.summary} ${help.steps.join(' · ')}`} label={dns.title} />
            </div>
          ) : null}
        </div>

        {/* Step 1: Accounts */}
        <section className="dns-section">
          <div className="dns-section-head">
            <div>
              <h3 className="dns-section-title page-title-with-tip">
                <span>{list.length === 0 && showAddAccount ? dns.addAccount : dns.stepAccount}</span>
                <InfoTip wide text={dns.accountDesc} />
              </h3>
            </div>
            <Button
              variant={showAddAccount ? 'ghost' : 'secondary'}
              size="sm"
              leadingIcon={showAddAccount ? <ChevronUp size={14} /> : <Plus size={14} />}
              onClick={() => setShowAddAccount((v) => !v)}
            >
              {showAddAccount ? dns.collapse : dns.addAccount}
            </Button>
          </div>

          {showAddAccount ? (
            <div className={`dns-add-form ${list.length > 0 ? 'dns-card dns-add-card' : 'is-inline'}`}>
              <div className="dns-field-grid">
                <label className="dns-field">
                  <span>{dns.fieldProvider}</span>
                  <SelectDropdown
                    className="form-select-dropdown"
                    value={provider}
                    ariaLabel={dns.providerAria}
                    onChange={setProvider}
                    options={[
                      { value: 'cloudflare', label: 'Cloudflare' },
                      { value: 'spaceship', label: 'Spaceship' }
                    ]}
                  />
                </label>
                {provider === 'cloudflare' ? (
                  <label className="dns-field">
                    <span>{dns.fieldAuth}</span>
                    <SelectDropdown
                      className="form-select-dropdown"
                      value={authType}
                      ariaLabel={dns.cloudflareAuthAria}
                      onChange={setAuthType}
                      options={[
                        { value: 'token', label: 'API Token' },
                        { value: 'api_key', label: zh ? 'Global API Key + 邮箱' : 'Global API Key + Email' }
                      ]}
                    />
                  </label>
                ) : (
                  <label className="dns-field">
                    <span>{dns.fieldAuth}</span>
                    <div className="dns-static-value">{zh ? 'API Key + 密钥' : 'API Key + Secret'}</div>
                  </label>
                )}
                <label className="dns-field">
                  <span>{dns.fieldDisplayName}</span>
                  <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
                </label>
                <label className="dns-field">
                  <span>
                    {provider === 'spaceship' ? 'API Key' : authType === 'api_key' ? 'Global API Key' : 'API Token'}
                  </span>
                  <input className="input" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" />
                </label>
                {provider === 'cloudflare' && authType === 'api_key' ? (
                  <label className="dns-field dns-field-wide">
                    <span>{dns.fieldAccountEmail}</span>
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
                <Button
                  variant="primary"
                  size="sm"
                  leadingIcon={<Plus size={14} />}
                  disabled={createProvider.isPending || !canCreateAccount}
                  onClick={() => createProvider.mutate()}
                >
                  {dns.saveAccount}
                </Button>
                {list.length > 0 ? (
                  <Button variant="ghost" size="sm" onClick={() => setShowAddAccount(false)}>
                    {text.common.cancel}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {providers.isError ? (
            <EmptyState compact tone="error" label={dnsErrorMessage(providers.error, text)} />
          ) : providers.isLoading ? (
            <EmptyState compact tone="neutral" icon={<Loader2 size={16} className="animate-spin" />} label={text.common.loading} />
          ) : list.length === 0 ? (
            !showAddAccount ? <div className="dns-empty-hint">{dns.emptyAccounts}</div> : null
          ) : (
            <div className="dns-account-grid" role="listbox" aria-label={dns.accountListAria}>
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
                    <StatusPill ok={row.enabled}>{row.enabled ? dns.enabled : dns.disabled}</StatusPill>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Step 2-3: Zone + records workspace */}
        <section className={`dns-section ${!selectedProviderId ? 'is-collapsed-lock' : ''}`}>
          <div className="dns-section-head">
            <div className="dns-section-head-inline">
              <h3 className="dns-section-title page-title-with-tip">
                <span>{dns.zoneAndRecords}</span>
                <InfoTip wide text={dns.zoneAndRecordsDesc} />
              </h3>
              {!selectedProviderId ? (
                <span className="dns-lock-hint">{dns.pickAccountFirst}</span>
              ) : null}
            </div>
            {selectedProviderId ? (
              <div className="dns-toolbar">
                <Button
                  variant="secondary"
                  size="sm"
                  leadingIcon={<ShieldCheck size={14} />}
                  disabled={validateProvider.isPending}
                  onClick={() => validateProvider.mutate()}
                >
                  {dns.validate}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  leadingIcon={<RefreshCw size={14} />}
                  disabled={zones.isFetching}
                  onClick={() => queryClient.invalidateQueries({ queryKey: ['dns-provider-zones', selectedProviderId] })}
                >
                  {dns.refreshZones}
                </Button>
              </div>
            ) : null}
          </div>

          {!selectedProviderId ? null : (
            <>
              <div className="dns-zone-bar">
                <label className="dns-field">
                  <span>{dns.zoneList}</span>
                  <SelectDropdown
                    className="form-select-dropdown"
                    value={zoneId || zoneName}
                    ariaLabel={zh ? '域名区域' : 'Zone'}
                    onChange={pickZone}
                    options={[
                      {
                        value: '',
                        label: zones.isFetching ? dns.loadingZones : zoneList.length ? dns.selectZone : dns.noZoneManual
                      },
                      ...zoneList.map((z) => ({
                        value: z.id || z.name,
                        label: z.status ? `${z.name} (${z.status})` : z.name
                      }))
                    ]}
                  />
                </label>
                <label className="dns-field">
                  <span>{dns.zoneDomain}</span>
                  <input
                    className="input"
                    value={zoneName}
                    onChange={(e) => setZoneName(e.target.value)}
                    placeholder="example.com"
                  />
                </label>
                {!selected || selected.provider === 'cloudflare' ? (
                  <label className="dns-field">
                    <span>{dns.zoneIdLabel}</span>
                    <input className="input mono-input" value={zoneId} onChange={(e) => setZoneId(e.target.value)} placeholder={dns.zoneIdOptional} />
                  </label>
                ) : null}
              </div>
              {zones.isError ? <p className="dns-inline-error">{dnsErrorMessage(zones.error, text)}</p> : null}

              <div className="dns-records-split">
                <div className="dns-card">
                  <div className="dns-card-head">
                    <div className="dns-card-title">
                      <Layers3 size={15} aria-hidden />
                      <span>{dns.liveRecords}</span>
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
                      {text.common.refresh}
                    </Button>
                  </div>
                  {!(zoneId || zoneName) ? (
                    <div className="dns-empty-hint">{dns.pickZoneFirst}</div>
                  ) : records.isError ? (
                    <div className="dns-empty-hint is-error">{dnsErrorMessage(records.error, text)}</div>
                  ) : records.isLoading ? (
                    <div className="dns-empty-hint">{text.common.loading}</div>
                  ) : currentRecords.length === 0 ? (
                    <div className="dns-empty-hint">{dns.noRecords}</div>
                  ) : (
                    <div className="dns-record-table-wrap">
                      <table className="dns-record-table">
                        <thead>
                          <tr>
                            <th>{dns.colType}</th>
                            <th>{dns.colName}</th>
                            <th>{dns.colContent}</th>
                            <th>TTL</th>
                            <th>{dns.colPriority}</th>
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
                              <td>{ttlLabel(r.ttl)}</td>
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
                      <ListChecks size={15} aria-hidden />
                      <span>{dns.desiredRecords}</span>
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
                        {dns.addRow}
                      </Button>
                    </div>
                  </div>
                  <div className="dns-record-table-wrap">
                    <table className="dns-record-table is-editable">
                      <thead>
                        <tr>
                          <th>{dns.colType}</th>
                          <th>{dns.colName}</th>
                          <th>{dns.colContent}</th>
                          <th>TTL</th>
                          <th>{dns.colPriority}</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {desired.map((row, index) => (
                          <tr key={index}>
                            <td>
                              <SelectDropdown
                                size="sm"
                                className="dns-compact-select"
                                value={row.type}
                                ariaLabel={dns.colType}
                                options={RECORD_TYPE_OPTIONS}
                                onChange={(nextType) =>
                                  setDesired((rows) =>
                                    rows.map((r, i) => (i === index ? { ...r, type: nextType } : r))
                                  )
                                }
                              />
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
                                type="number"
                                min={cloudflare ? 1 : 2}
                                aria-label={`TTL ${index + 1}`}
                                placeholder={zh ? '保留' : 'Keep'}
                                value={row.ttl ?? ''}
                                onChange={(event) => {
                                  const ttl = event.currentTarget.value === '' ? undefined : event.currentTarget.valueAsNumber;
                                  setDesired((rows) => rows.map((r, i) => i === index ? { ...r, ttl } : r));
                                }}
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
                                aria-label={dns.deleteRow}
                                onClick={() => setDesired((rows) => rows.filter((_, i) => i !== index))}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className={invalidTTL ? 'dns-inline-error' : 'dns-section-desc'} role={invalidTTL ? 'alert' : undefined}>
                    {cloudflare
                      ? (zh ? 'TTL 填整数秒，1 表示自动。代理记录只支持自动。' : 'Enter TTL in whole seconds. Use 1 for Auto. Proxied records require Auto.')
                      : (zh ? 'TTL 填整数秒，此服务商不支持自动 TTL（1）。' : 'Enter TTL in whole seconds. This provider does not support Auto (1).')}
                    {' '}{zh ? '留空保留现有值，新记录默认 300 秒。' : 'Leave blank to keep the current value. New records default to 300 seconds.'}
                  </p>
                  <label className="dns-check">
                    <input type="checkbox" checked={replaceMX} onChange={(e) => setReplaceMX(e.target.checked)} />
                    <span>{dns.replaceMx}</span>
                  </label>
                  <label className="dns-check">
                    <input
                      type="checkbox"
                      checked={allowDeletes}
                      onChange={(e) => setAllowDeletes(e.target.checked)}
                    />
                    <span>{dns.allowDeletes}</span>
                  </label>
                </div>
              </div>

              <div className="dns-preview-bar">
                <Button
                  variant="primary"
                  disabled={createChangeSet.isPending || !zoneName.trim() || invalidTTL}
                  onClick={() => createChangeSet.mutate()}
                >
                  {dns.previewDiff}
                </Button>
                <span className="dns-section-desc">{dns.previewHint}</span>
              </div>

              {lastSummary ? (
                <div className="dns-diff-card">
                  <div className="dns-diff-head">
                    <strong>{dns.diffSummary}</strong>
                    <span>{lastSummary}</span>
                  </div>
                  {lastChanges.length === 0 ? (
                    <p className="dns-section-desc">{dns.noChanges}</p>
                  ) : (
                    <ul className="dns-diff-list">
                      {lastChanges.map((ch, i) => (
                        <li key={i} className={`dns-diff-item ${opTone(ch.operation)}`}>
                          <span className="dns-diff-op">{opLabel(ch.operation)}</span>
                          <span className="dns-type-badge">{ch.after?.type || ch.before?.type}</span>
                          <code>{ch.after?.name || ch.before?.name}</code>
                          {ch.after ? (
                            <span className="dns-muted">
                              → <code>{ch.after.content}</code>
                            </span>
                          ) : null}
                          {ch.before && ch.operation === 'update' && ch.before.content !== ch.after?.content ? (
                            <span className="dns-muted">{dns.liveBefore.replace('{content}', ch.before.content)}</span>
                          ) : null}
                          {ch.after && ch.after.ttl !== ch.before?.ttl && (
                            <span className="tabular-nums">
                              TTL {ch.before ? `${ttlLabel(ch.before.ttl)} → ` : ''}{ttlLabel(ch.after.ttl)}
                            </span>
                          )}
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
        <section className={`dns-section ${!changeSets.isLoading && !changeSets.isError && sets.length === 0 ? 'is-collapsed-lock' : ''}`}>
          <div className="dns-section-head">
            <div className="dns-section-head-inline">
              <h3 className="dns-section-title page-title-with-tip">
                <span>{dns.changeSetsTitle}</span>
                <InfoTip wide text={dns.changeSetsDesc} />
              </h3>
              {!changeSets.isLoading && !changeSets.isError && sets.length === 0 ? (
                <span className="dns-lock-hint">{dns.emptyChangeSets}</span>
              ) : null}
            </div>
          </div>
          {changeSets.isError ? (
            <EmptyState compact tone="error" label={dnsErrorMessage(changeSets.error, text)} />
          ) : changeSets.isLoading ? (
            <EmptyState compact tone="neutral" icon={<Loader2 size={16} className="animate-spin" />} label={text.common.loading} />
          ) : sets.length === 0 ? null : (
            <div className="dns-changeset-list">
              {sets.map((row) => (
                <div key={row.id} className="dns-changeset-row">
                  <div className="dns-changeset-main">
                    <span className="dns-changeset-id">#{row.id}</span>
                    <span className="dns-account-name">{row.zone_name}</span>
                    <span className="dns-muted">{row.summary || '—'}</span>
                  </div>
                  <div className="dns-changeset-actions">
                    <StatusPill ok={row.status === 'applied'}>{changeSetStatusLabel(row.status)}</StatusPill>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={applyChangeSet.isPending || row.status === 'applied'}
                      onClick={() => requestApply(row)}
                    >
                      {zh ? '应用变更' : 'Apply'}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
      <ConfirmModal
        open={applyConfirm != null}
        title={dns.confirmApplyTitle}
        description={
          applyConfirm
            ? dns.confirmApplyDesc
                .replace('{id}', String(applyConfirm.id))
                .replace('{zone}', applyConfirm.zone_name)
                .replace('{summary}', applyConfirm.summary || dns.confirmApplyFallback)
            : ''
        }
        danger
        confirmText={dns.confirmApply}
        cancelText={text.common.cancel}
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
