import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Cloud,
  ExternalLink,
  History,
  Layers3,
  ListChecks,
  Loader2,
  Plus,
  RefreshCw,
  SearchX,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';
import { ConsoleHubContext } from '../components/layout/ConsoleHubContext';
import {
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  DialogShell,
  EmptyState,
  IconButton,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  StatusPill,
  TitleWithHelp,
  useWorkbenchCopy,
} from '../components/shared';
import type { DataTableColumn, DataWorkbenchStatItem } from '../components/shared';
import { Button, PageHeader } from '../components/ui';
import { useSessionUser } from '../hooks/useSessionUser';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { useTableViewPreferences } from '../hooks/useTableViewPreferences';
import type { HelpBlock } from '../lib/automationHelp';
import { relativeTime } from '../lib/display';
import { dnsErrorMessage } from '../lib/dnsErrors';
import { encodeDnsZoneRef, resolveDnsZoneRef } from '../lib/dnsZoneRef';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/automation.css';
import '../styles/data-workspace.css';

type DNSProvider = {
  id: number;
  provider: string;
  display_name: string;
  enabled: boolean;
  auth_type?: string;
  created_at?: string;
  updated_at?: string;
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
  provider?: string;
  provider_display_name?: string;
  zone_id?: string;
  zone_name: string;
  status: string;
  summary?: string;
  error_message?: string;
  preview_expires_at?: string;
  applied_at?: string;
  created_at?: string;
};

type DNSChangeSetSummary = {
  total: number;
  previewed: number;
  applying: number;
  applied: number;
  failed: number;
  superseded: number;
};

type DNSChangeSetListResponse = {
  items?: DNSChangeSet[];
  change_sets?: DNSChangeSet[];
  page?: number;
  per_page?: number;
  total?: number;
  total_pages?: number;
  summary?: DNSChangeSetSummary;
};

type ActiveDnsPreview = {
  changeSet: DNSChangeSet;
  confirmToken: string;
  previewExpiresAt?: string;
  changes: DNSChange[];
  summary: string;
  deleteCount: number;
  providerAccountId: number;
  zoneId: string;
  zoneName: string;
};

type ChangeSetStatusFilter =
  | 'all'
  | 'previewed'
  | 'applying'
  | 'applied'
  | 'failed'
  | 'superseded';

const emptyDesired = (): DNSRecord => ({
  type: 'MX',
  name: '@',
  content: '',
  ttl: 300,
  priority: 10,
});

const RECORD_TYPES = ['MX', 'A', 'AAAA', 'CNAME', 'TXT', 'NS', 'SRV'] as const;
const RECORD_TYPE_OPTIONS = RECORD_TYPES.map((t) => ({ value: t, label: t }));
const CHANGE_SET_STATUS_OPTIONS = [
  'all',
  'previewed',
  'applying',
  'applied',
  'failed',
  'superseded',
] as const;

export type DNSProvidersViewMode = 'accounts' | 'account' | 'zone-records';

export type DNSProvidersPageProps = {
  /** A09 账号列表 / D03 账号区域 / D04 区域记录 */
  viewMode?: DNSProvidersViewMode;
  /** 由 `/admin/dns-providers/$accountId` 子页传入的账号 ID */
  initialAccountId?: number;
  /** 由 `/admin/dns-providers/$accountId/zones/$zoneRef/records` 子页传入的 Zone 标识 */
  initialZoneRef?: string;
};

function normalizeChangeSetResponse(raw: DNSChangeSetListResponse | DNSChangeSet[] | undefined): {
  items: DNSChangeSet[];
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  summary: DNSChangeSetSummary | undefined;
} {
  if (Array.isArray(raw)) {
    return {
      items: raw,
      page: 1,
      perPage: DEFAULT_STANDARD_PAGE_SIZE,
      total: raw.length,
      totalPages: 1,
      summary: {
        total: raw.length,
        previewed: raw.filter((item) => item.status === 'previewed').length,
        applying: raw.filter((item) => item.status === 'applying').length,
        applied: raw.filter((item) => item.status === 'applied').length,
        failed: raw.filter((item) => item.status === 'failed').length,
        superseded: raw.filter((item) => item.status === 'superseded').length,
      },
    };
  }
  const items = raw?.items ?? raw?.change_sets ?? [];
  return {
    items,
    page: raw?.page ?? 1,
    perPage: raw?.per_page ?? DEFAULT_STANDARD_PAGE_SIZE,
    total: raw?.total ?? items.length,
    totalPages: raw?.total_pages ?? 1,
    summary: raw?.summary,
  };
}

function changeSetStatusLabel(status: string, zh: boolean): string {
  switch (status) {
    case 'applied':
      return zh ? '已应用' : 'Applied';
    case 'applying':
      return zh ? '执行中' : 'Applying';
    case 'previewed':
    case 'preview':
      return zh ? '已预览' : 'Previewed';
    case 'superseded':
      return zh ? '已被替代' : 'Superseded';
    case 'failed':
      return zh ? '失败' : 'Failed';
    case 'draft':
    case 'pending':
      return zh ? '草稿' : 'Draft';
    default:
      return status;
  }
}

function changeSetStatusClass(status: string): string {
  if (status === 'applied') return 'status-ok';
  if (status === 'failed') return 'status-bad';
  if (status === 'applying' || status === 'previewed') return 'status-warn';
  return '';
}

export function DNSProvidersPage({
  viewMode,
  initialAccountId,
  initialZoneRef,
}: DNSProvidersPageProps = {}) {
  const effectiveMode: DNSProvidersViewMode =
    viewMode ??
    (initialAccountId && initialZoneRef
      ? 'zone-records'
      : initialAccountId
        ? 'account'
        : 'accounts');

  if (effectiveMode === 'zone-records' && initialAccountId) {
    return (
      <DnsZoneRecordsView
        key={`${initialAccountId}:${initialZoneRef ?? ''}`}
        accountId={initialAccountId}
        zoneRef={initialZoneRef ?? ''}
      />
    );
  }
  if (effectiveMode === 'account' && initialAccountId) {
    return <DnsAccountZonesView key={initialAccountId} accountId={initialAccountId} />;
  }
  return <DnsAccountsHomeView />;
}

/** A09 `/admin/dns-providers`：本人 DNS 账号列表首页 + 抽屉添加账号 + 只读历史。 */
function DnsAccountsHomeView() {
  const text = useText();
  const dns = text.dns;
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const navigatePath = useAppStore((s) => s.navigatePath);
  const inHub = useContext(ConsoleHubContext);
  const queryClient = useQueryClient();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchDraft, setSearchDraft] = useState('');
  const [validatingId, setValidatingId] = useState<number | null>(null);

  const help = useMemo<HelpBlock>(
    () => ({
      title: dns.title,
      summary: dns.helpSummary,
      steps: [dns.helpStep1, dns.helpStep2, dns.helpStep3, dns.helpStep4],
      tips: [dns.helpTip1, dns.helpTip2, dns.helpTip3],
    }),
    [dns]
  );

  const providers = useQuery({
    queryKey: queryKeys.admin.dnsProviders,
    queryFn: ({ signal }) => api<DNSProvider[]>('/api/dns-providers', { signal }),
  });

  const validateProvider = useMutation({
    mutationFn: (id: number) => postJSON(`/api/dns-providers/${id}/validate`, {}),
    onMutate: (id) => setValidatingId(id),
    onSuccess: () => toast.success(dns.validated),
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text)),
    onSettled: () => setValidatingId(null),
  });

  const allAccounts = useMemo(
    () => (Array.isArray(providers.data) ? providers.data : []),
    [providers.data]
  );
  const filteredAccounts = useMemo(() => {
    const q = searchDraft.trim().toLowerCase();
    if (!q) return allAccounts;
    return allAccounts.filter(
      (item) =>
        item.display_name.toLowerCase().includes(q) ||
        item.provider.toLowerCase().includes(q) ||
        String(item.id) === q
    );
  }, [allAccounts, searchDraft]);

  const statsItems = useMemo<DataWorkbenchStatItem[]>(() => {
    if (!providers.isSuccess) {
      return [
        { key: 'total', label: zh ? '已接入账号' : 'Accounts', value: null, tone: 'neutral' },
        { key: 'cf', label: 'Cloudflare', value: null, tone: 'primary' },
        { key: 'ss', label: 'Spaceship', value: null, tone: 'good' },
      ];
    }
    return [
      { key: 'total', label: zh ? '已接入账号' : 'Accounts', value: filteredAccounts.length, tone: 'neutral' },
      {
        key: 'cf',
        label: 'Cloudflare',
        value: filteredAccounts.filter((item) => item.provider === 'cloudflare').length,
        tone: 'primary',
      },
      {
        key: 'ss',
        label: 'Spaceship',
        value: filteredAccounts.filter((item) => item.provider === 'spaceship').length,
        tone: 'good',
      },
    ];
  }, [filteredAccounts, providers.isSuccess, zh]);

  return (
    <div className="automation-page dns-page">
      <div className="dns-workbench-stack">
        {!inHub ? <PageHeader title={<TitleWithHelp title={dns.title} help={help} />} /> : null}

        <DataWorkbenchToolbar
          ariaLabel={dns.title}
          search={{
            value: searchDraft,
            onSubmit: (next) => setSearchDraft(next),
            placeholder: zh ? '搜索账号名称、服务商或 ID…' : 'Search account name, provider, or ID…',
            ariaLabel: zh ? '搜索 DNS 账号' : 'Search DNS accounts',
          }}
          hasActiveFilters={Boolean(searchDraft.trim())}
          onReset={() => setSearchDraft('')}
          primaryAction={
            <Button
              variant="primary"
              size="sm"
              data-dns-add-account-cta="true"
              leadingIcon={<Plus size={14} aria-hidden="true" />}
              onClick={() => setDrawerOpen(true)}
            >
              {dns.addAccount}
            </Button>
          }
          stats={statsItems}
          statsAriaLabel={zh ? 'DNS 账号统计' : 'DNS account summary'}
          statsUnavailable={providers.isError}
          statsExtra={inHub ? <TitleWithHelp title={zh ? '使用说明' : 'Guide'} help={help} /> : undefined}
          refreshing={providers.isFetching && !providers.isLoading}
          onRefresh={() => void queryClient.invalidateQueries({ queryKey: queryKeys.admin.dnsProviders })}
          refreshDisabled={providers.isFetching}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box">
          {providers.isError ? (
            <EmptyState compact tone="error" label={dnsErrorMessage(providers.error, text)} />
          ) : providers.isLoading ? (
            <EmptyState
              compact
              tone="neutral"
              icon={<Loader2 size={16} className="animate-spin" />}
              label={text.common.loading}
            />
          ) : filteredAccounts.length === 0 ? (
            <EmptyState
              compact
              tone={searchDraft.trim() ? 'neutral' : 'accent'}
              icon={searchDraft.trim() ? <SearchX size={18} /> : <Cloud size={18} />}
              label={
                searchDraft.trim()
                  ? zh
                    ? '没有匹配的 DNS 服务商账号'
                    : 'No matching DNS accounts'
                  : dns.emptyAccounts
              }
              description={
                searchDraft.trim()
                  ? zh
                    ? '可修改关键词或清空筛选。'
                    : 'Adjust your search keyword or reset.'
                  : zh
                    ? '通过右上角「添加账号」接入 Cloudflare 或 Spaceship 凭据，凭据仅按当前管理员隔离。'
                    : 'Use "Add account" above to connect Cloudflare or Spaceship credentials isolated to your admin account.'
              }
              action={
                searchDraft.trim() ? (
                  <Button variant="ghost" size="sm" onClick={() => setSearchDraft('')}>
                    {text.common.reset}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3" role="list" aria-label={dns.accountListAria}>
              {filteredAccounts.map((row) => (
                <article
                  key={row.id}
                  role="listitem"
                  className="panel flex flex-col justify-between gap-3 p-4"
                  data-dns-account-card={row.id}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="dns-account-icon" aria-hidden="true">
                        <Cloud size={16} />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-[var(--foreground)]">
                          {row.display_name}
                        </div>
                        <div className="text-xs text-[var(--muted)]">
                          {row.provider}
                          {row.auth_type ? ` · ${row.auth_type}` : ''} · #{row.id}
                        </div>
                      </div>
                    </div>
                    <StatusPill ok={row.enabled}>{row.enabled ? dns.enabled : dns.disabled}</StatusPill>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] pt-3">
                    <Button
                      variant="ghost"
                      size="sm"
                      leadingIcon={
                        validatingId === row.id ? (
                          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <ShieldCheck size={13} aria-hidden="true" />
                        )
                      }
                      disabled={validateProvider.isPending}
                      onClick={() => validateProvider.mutate(row.id)}
                    >
                      {dns.validate}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      trailingIcon={<ArrowRight size={13} aria-hidden="true" />}
                      onClick={() => navigatePath(`/admin/dns-providers/${row.id}`)}
                    >
                      {zh ? '管理 DNS' : 'Manage DNS'}
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>

        <DnsChangeHistorySection />
      </div>

      <AddDnsAccountDialog
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onCreated={(createdAccount) => {
          setDrawerOpen(false);
          void queryClient.invalidateQueries({ queryKey: queryKeys.admin.dnsProviders });
          if (createdAccount.id) {
            navigatePath(`/admin/dns-providers/${createdAccount.id}`);
          }
        }}
      />
    </div>
  );
}

/** D03 `/admin/dns-providers/:accountId`：单个 DNS 账号归属校验 + 托管区域列表 + 该账号只读历史。 */
function DnsAccountZonesView({ accountId }: { accountId: number }) {
  const text = useText();
  const dns = text.dns;
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const navigatePath = useAppStore((s) => s.navigatePath);
  const queryClient = useQueryClient();
  const [zoneQuery, setZoneQuery] = useState('');

  const accountDetail = useQuery({
    queryKey: queryKeys.admin.dnsProviderDetail(accountId),
    queryFn: ({ signal }) => api<DNSProvider>(`/api/dns-providers/${accountId}`, { signal }),
    retry: false,
  });

  const zones = useQuery({
    queryKey: queryKeys.admin.dnsProviderZones(accountId),
    queryFn: ({ signal }) => api<DNSZone[]>(`/api/dns-providers/${accountId}/zones`, { signal }),
    enabled: accountDetail.isSuccess,
  });

  const validateProvider = useMutation({
    mutationFn: () => postJSON(`/api/dns-providers/${accountId}/validate`, {}),
    onSuccess: () => toast.success(dns.validated),
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text)),
  });

  const zoneList = useMemo(() => (Array.isArray(zones.data) ? zones.data : []), [zones.data]);
  const filteredZones = useMemo(() => {
    const q = zoneQuery.trim().toLowerCase();
    if (!q) return zoneList;
    return zoneList.filter(
      (z) => z.name.toLowerCase().includes(q) || z.id.toLowerCase().includes(q)
    );
  }, [zoneList, zoneQuery]);

  if (accountDetail.isError) {
    return (
      <div className="automation-page dns-page">
        <div className="panel grid gap-4 p-6">
          <EmptyState
            compact
            tone="error"
            label={zh ? '未找到该 DNS 服务商账号或无权访问' : 'DNS account not found or inaccessible'}
            description={dnsErrorMessage(accountDetail.error, text)}
            action={
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<ArrowLeft size={14} aria-hidden="true" />}
                onClick={() => navigatePath('/admin/dns-providers')}
              >
                {zh ? '返回 DNS 账号列表' : 'Back to DNS accounts'}
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  const account = accountDetail.data;

  return (
    <div className="automation-page dns-page">
      <div className="dns-workbench-stack">
        <div className="panel flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="ghost"
              size="sm"
              leadingIcon={<ArrowLeft size={14} aria-hidden="true" />}
              onClick={() => navigatePath('/admin/dns-providers')}
            >
              {zh ? '返回账号列表' : 'Back to accounts'}
            </Button>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="m-0 text-base font-semibold">
                  {account ? account.display_name : `#${accountId}`}
                </h2>
                {account ? (
                  <StatusPill ok={account.enabled}>
                    {account.enabled ? dns.enabled : dns.disabled}
                  </StatusPill>
                ) : null}
              </div>
              <div className="text-xs text-[var(--muted)]">
                {account
                  ? `${account.provider}${account.auth_type ? ` · ${account.auth_type}` : ''} · #${account.id}`
                  : text.common.loading}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              leadingIcon={<ShieldCheck size={14} aria-hidden="true" />}
              disabled={validateProvider.isPending || !account}
              onClick={() => validateProvider.mutate()}
            >
              {dns.validate}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              leadingIcon={<RefreshCw size={14} aria-hidden="true" />}
              disabled={zones.isFetching}
              onClick={() =>
                void queryClient.invalidateQueries({
                  queryKey: queryKeys.admin.dnsProviderZones(accountId),
                })
              }
            >
              {dns.refreshZones}
            </Button>
          </div>
        </div>

        <section className="panel grid gap-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="m-0 text-sm font-semibold">{dns.zoneList}</h3>
              <p className="m-0 mt-0.5 text-xs text-[var(--muted)]">
                {zh
                  ? '选择一个托管区域进入记录管理、预览差异与变更执行。'
                  : 'Select a hosted zone to inspect live records, preview diffs, and apply changes.'}
              </p>
            </div>
            <input
              type="search"
              className="input max-w-xs"
              value={zoneQuery}
              onChange={(event) => setZoneQuery(event.target.value)}
              placeholder={zh ? '筛选区域域名或 Zone ID…' : 'Filter zone domain or ID…'}
              aria-label={zh ? '筛选托管区域' : 'Filter zones'}
            />
          </div>

          {zones.isLoading || accountDetail.isLoading ? (
            <EmptyState
              compact
              tone="neutral"
              icon={<Loader2 size={16} className="animate-spin" />}
              label={dns.loadingZones}
            />
          ) : zones.isError ? (
            <EmptyState compact tone="error" label={dnsErrorMessage(zones.error, text)} />
          ) : filteredZones.length === 0 ? (
            <EmptyState
              compact
              tone="neutral"
              label={zh ? '未查询到匹配的托管区域' : 'No matching hosted zones'}
            />
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3" role="list">
              {filteredZones.map((zone) => {
                const ref = encodeDnsZoneRef(zone);
                return (
                  <button
                    key={`${zone.id}:${zone.name}`}
                    type="button"
                    className="dns-account-card text-left"
                    data-dns-zone-card={zone.name}
                    onClick={() =>
                      navigatePath(
                        `/admin/dns-providers/${accountId}/zones/${encodeURIComponent(ref)}/records`
                      )
                    }
                  >
                    <span className="dns-account-body">
                      <span className="dns-account-name">{zone.name}</span>
                      <span className="dns-account-meta">
                        {zone.id && zone.id !== zone.name ? `ID: ${zone.id}` : zone.status || 'zone'}
                      </span>
                    </span>
                    <ArrowRight size={14} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {accountDetail.isSuccess ? <DnsChangeHistorySection providerAccountId={accountId} /> : null}
      </div>
    </div>
  );
}

/** D04 `/admin/dns-providers/:accountId/zones/:zoneRef/records`：区域记录 + 当前预览确认 + 只读变更历史。 */
function DnsZoneRecordsView({ accountId, zoneRef }: { accountId: number; zoneRef: string }) {
  const text = useText();
  const dns = text.dns;
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const navigatePath = useAppStore((s) => s.navigatePath);
  const queryClient = useQueryClient();

  const [desired, setDesired] = useState<DNSRecord[]>([emptyDesired()]);
  const [replaceMX, setReplaceMX] = useState(false);
  const [allowDeletes, setAllowDeletes] = useState(false);
  const [activePreview, setActivePreview] = useState<ActiveDnsPreview | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  // 草稿变更代次：用于拦截预览请求飞行期内修改草稿或切区后迟到响应回填旧预览。
  const draftSeqRef = useRef(0);

  const invalidateActivePreview = () => {
    draftSeqRef.current += 1;
    setActivePreview(null);
  };

  const accountDetail = useQuery({
    queryKey: queryKeys.admin.dnsProviderDetail(accountId),
    queryFn: ({ signal }) => api<DNSProvider>(`/api/dns-providers/${accountId}`, { signal }),
    retry: false,
  });

  const zones = useQuery({
    queryKey: queryKeys.admin.dnsProviderZones(accountId),
    queryFn: ({ signal }) => api<DNSZone[]>(`/api/dns-providers/${accountId}/zones`, { signal }),
    enabled: accountDetail.isSuccess,
  });

  const zoneList = useMemo(() => (Array.isArray(zones.data) ? zones.data : []), [zones.data]);
  const resolvedZone = useMemo(
    () => (zones.isSuccess ? resolveDnsZoneRef(zoneRef, zoneList) : null),
    [zoneList, zoneRef, zones.isSuccess]
  );
  const matchedZone = resolvedZone?.status === 'matched' ? resolvedZone.zone : null;
  const matchedZoneId = matchedZone?.id ?? '';
  const matchedZoneName = matchedZone?.name ?? '';

  // 账号或区域变化时彻底清空本地草稿与当前预览，并递增草稿代次阻断飞行期旧预览回填。
  useEffect(() => {
    draftSeqRef.current += 1;
    setDesired([emptyDesired()]);
    setReplaceMX(false);
    setAllowDeletes(false);
    setActivePreview(null);
    setDeleteConfirmOpen(false);
  }, [accountId, matchedZoneId, matchedZoneName, zoneRef]);

  const records = useQuery({
    queryKey: queryKeys.admin.dnsProviderRecords(accountId, matchedZoneId, matchedZoneName),
    queryFn: ({ signal }) => {
      const q = new URLSearchParams();
      if (matchedZoneId) q.set('zone_id', matchedZoneId);
      if (matchedZoneName) q.set('zone_name', matchedZoneName);
      return api<DNSRecord[]>(`/api/dns-providers/${accountId}/records?${q.toString()}`, {
        signal,
      });
    },
    enabled: Boolean(matchedZone),
  });

  const account = accountDetail.data;
  const cloudflare = account?.provider === 'cloudflare';
  const currentRecords = Array.isArray(records.data) ? records.data : [];
  const ttlLabel = (ttl?: number) => {
    if (ttl === 1 && cloudflare) return zh ? '自动' : 'Auto';
    return ttl ? `${ttl} s` : '—';
  };
  const invalidTTL = desired.some(
    ({ ttl }) =>
      ttl !== undefined &&
      (!Number.isSafeInteger(ttl) || ttl < 1 || (ttl === 1 && !cloudflare))
  );

  const createChangeSet = useMutation({
    mutationFn: async (seq: number) => {
      if (!matchedZone) {
        throw new Error(zh ? '当前区域未确认，请先返回重选区域' : 'Zone is not resolved; please pick a zone again');
      }
      const cleaned = desired
        .map((r) => ({
          type: r.type.trim().toUpperCase(),
          name: r.name.trim() || '@',
          content: r.content.trim(),
          ttl: r.ttl,
          priority: Number(r.priority) || 0,
        }))
        .filter((r) => r.type && r.content);
      const payload = await postJSON<{
        change_set: DNSChangeSet;
        changes?: DNSChange[];
        summary?: string;
        delete_count?: number;
        confirm_token?: string;
        preview_expires_at?: string;
      }>(`/api/dns-providers/${accountId}/change-sets`, {
        zone_name: matchedZone.name,
        zone_id: matchedZone.id || undefined,
        desired: cleaned,
        replace_mx: replaceMX,
        allow_deletes: replaceMX ? false : allowDeletes,
        preset: cleaned.length === 0 ? 'jovemail_mx' : undefined,
      });
      return { payload, seq };
    },
    onSuccess: async ({ payload, seq }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.admin.dnsChangeSetsRoot });
      if (seq !== draftSeqRef.current) {
        return;
      }
      const changes = Array.isArray(payload.changes) ? payload.changes : [];
      const deleteCount = Number(payload.delete_count || 0);
      setActivePreview({
        changeSet: payload.change_set,
        confirmToken: payload.confirm_token ?? '',
        previewExpiresAt: payload.preview_expires_at,
        changes,
        summary: payload.summary || '',
        deleteCount,
        providerAccountId: accountId,
        zoneId: matchedZoneId,
        zoneName: matchedZoneName,
      });
      if (deleteCount > 0) {
        toast.message(payload.summary || dns.previewed, {
          description: dns.previewDeletes.replace('{count}', String(deleteCount)),
        });
      } else {
        toast.success(payload.summary || dns.previewed);
      }
    },
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text)),
  });

  const applyChangeSet = useMutation({
    mutationFn: ({ preview, confirmDeletes }: { preview: ActiveDnsPreview; confirmDeletes: boolean }) =>
      postJSON(`/api/dns-change-sets/${preview.changeSet.id}/apply`, {
        confirm_token: preview.confirmToken,
        provider_account_id: preview.providerAccountId,
        zone_id: preview.zoneId,
        zone_name: preview.zoneName,
        confirm_deletes: confirmDeletes,
      }),
    onSuccess: async () => {
      toast.success(dns.applied);
      setDeleteConfirmOpen(false);
      setActivePreview(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.admin.dnsChangeSetsRoot });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.admin.dnsProviderRecords(accountId, matchedZoneId, matchedZoneName),
      });
    },
    onError: async (err: Error) => {
      setDeleteConfirmOpen(false);
      toast.error(dnsErrorMessage(err, text));
      await queryClient.invalidateQueries({ queryKey: queryKeys.admin.dnsChangeSetsRoot });
    },
  });

  const applyJoveMailPreset = () => {
    const host = matchedZoneName ? `mail.${matchedZoneName}` : 'mail.example.com';
    setDesired([{ type: 'MX', name: '@', content: host, ttl: 300, priority: 10 }]);
    invalidateActivePreview();
    toast.message(dns.mxPresetFilled);
  };

  const opTone = (op: string) => {
    if (op === 'create') return 'is-create';
    if (op === 'update') return 'is-update';
    if (op === 'delete') return 'is-delete';
    return '';
  };

  const opLabel = (op: string) => {
    if (op === 'create') return zh ? '新增' : 'Create';
    if (op === 'update') return zh ? '更新' : 'Update';
    if (op === 'delete') return zh ? '删除' : 'Delete';
    return op;
  };

  if (accountDetail.isError) {
    return (
      <div className="automation-page dns-page">
        <div className="panel grid gap-4 p-6">
          <EmptyState
            compact
            tone="error"
            label={zh ? '未找到该 DNS 服务商账号或无权访问' : 'DNS account not found or inaccessible'}
            description={dnsErrorMessage(accountDetail.error, text)}
            action={
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<ArrowLeft size={14} aria-hidden="true" />}
                onClick={() => navigatePath('/admin/dns-providers')}
              >
                {zh ? '返回 DNS 账号列表' : 'Back to DNS accounts'}
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="automation-page dns-page">
      <div className="dns-workbench-stack">
        {/* 顶部上下文栏 */}
        <div className="panel flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="ghost"
              size="sm"
              leadingIcon={<ArrowLeft size={14} aria-hidden="true" />}
              onClick={() => navigatePath(`/admin/dns-providers/${accountId}`)}
            >
              {zh ? '返回区域列表' : 'Back to zones'}
            </Button>
            <div>
              <h2 className="m-0 text-base font-semibold">
                {matchedZone ? matchedZone.name : zoneRef}
              </h2>
              <div className="text-xs text-[var(--muted)]">
                {account ? `${account.display_name} (${account.provider})` : `#${accountId}`}
                {matchedZone?.id ? ` · Zone ID: ${matchedZone.id}` : ''}
              </div>
            </div>
          </div>

          {zoneList.length > 1 ? (
            <div className="flex items-center gap-2">
              <SelectDropdown
                size="sm"
                className="console-toolbar-select"
                value={matchedZone ? encodeDnsZoneRef(matchedZone) : ''}
                ariaLabel={zh ? '切换托管区域' : 'Switch zone'}
                options={zoneList.map((z) => ({
                  value: encodeDnsZoneRef(z),
                  label: z.name,
                }))}
                onChange={(nextRef) => {
                  if (!nextRef) return;
                  navigatePath(
                    `/admin/dns-providers/${accountId}/zones/${encodeURIComponent(nextRef)}/records`
                  );
                }}
              />
            </div>
          ) : null}
        </div>

        {/* 区域解析异常（0 匹配或同名 >1 匹配：绝不猜第一个） */}
        {zones.isLoading || accountDetail.isLoading ? (
          <div className="panel p-6">
            <EmptyState
              compact
              tone="neutral"
              icon={<Loader2 size={16} className="animate-spin" />}
              label={dns.loadingZones}
            />
          </div>
        ) : zones.isError ? (
          <div className="panel p-6">
            <EmptyState compact tone="error" label={dnsErrorMessage(zones.error, text)} />
          </div>
        ) : resolvedZone && resolvedZone.status !== 'matched' ? (
          <div className="panel grid gap-3 border border-[var(--warn)] p-5" role="alert">
            <div className="flex items-center gap-2 font-semibold text-[var(--warn)]">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>
                {resolvedZone.status === 'ambiguous'
                  ? zh
                    ? '匹配到多个同名区域，系统不会自动猜测第一个区域，请返回重新选择唯一区域。'
                    : 'Multiple zones matched this name. Refusing to guess the first match; please return and select an exact zone.'
                  : zh
                    ? '当前账号下未找到对应区域，请返回区域列表重新选择。'
                    : 'No hosted zone matched this route under the selected account. Return to pick a valid zone.'}
              </span>
            </div>
            <div>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<ArrowLeft size={14} aria-hidden="true" />}
                onClick={() => navigatePath(`/admin/dns-providers/${accountId}`)}
              >
                {zh ? '返回重新选择区域' : 'Return to pick a zone'}
              </Button>
            </div>
          </div>
        ) : matchedZone ? (
          <>
            <div className="dns-records-split">
              {/* 现网记录 */}
              <div className="dns-card">
                <div className="dns-card-head">
                  <div className="dns-card-title">
                    <Layers3 size={15} aria-hidden="true" />
                    <span>{dns.liveRecords}</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    leadingIcon={<RefreshCw size={14} aria-hidden="true" />}
                    disabled={records.isFetching}
                    onClick={() =>
                      void queryClient.invalidateQueries({
                        queryKey: queryKeys.admin.dnsProviderRecords(
                          accountId,
                          matchedZoneId,
                          matchedZoneName
                        ),
                      })
                    }
                  >
                    {text.common.refresh}
                  </Button>
                </div>
                {records.isError ? (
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

              {/* 期望记录草稿 */}
              <div className="dns-card">
                <div className="dns-card-head">
                  <div className="dns-card-title">
                    <ListChecks size={15} aria-hidden="true" />
                    <span>{dns.desiredRecords}</span>
                  </div>
                  <div className="dns-toolbar">
                    <Button variant="secondary" size="sm" onClick={applyJoveMailPreset}>
                      JoveMail MX
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      leadingIcon={<Plus size={14} aria-hidden="true" />}
                      onClick={() => {
                        setDesired((rows) => [...rows, emptyDesired()]);
                        invalidateActivePreview();
                      }}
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
                              onChange={(nextType) => {
                                setDesired((rows) =>
                                  rows.map((r, i) => (i === index ? { ...r, type: nextType } : r))
                                );
                                invalidateActivePreview();
                              }}
                            />
                          </td>
                          <td>
                            <input
                              className="input dns-compact-input"
                              value={row.name}
                              onChange={(e) => {
                                setDesired((rows) =>
                                  rows.map((r, i) =>
                                    i === index ? { ...r, name: e.target.value } : r
                                  )
                                );
                                invalidateActivePreview();
                              }}
                            />
                          </td>
                          <td>
                            <input
                              className="input dns-compact-input"
                              value={row.content}
                              onChange={(e) => {
                                setDesired((rows) =>
                                  rows.map((r, i) =>
                                    i === index ? { ...r, content: e.target.value } : r
                                  )
                                );
                                invalidateActivePreview();
                              }}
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
                                const ttl =
                                  event.currentTarget.value === ''
                                    ? undefined
                                    : event.currentTarget.valueAsNumber;
                                setDesired((rows) =>
                                  rows.map((r, i) => (i === index ? { ...r, ttl } : r))
                                );
                                invalidateActivePreview();
                              }}
                            />
                          </td>
                          <td>
                            <input
                              className="input dns-compact-input"
                              value={String(row.priority ?? 0)}
                              onChange={(e) => {
                                setDesired((rows) =>
                                  rows.map((r, i) =>
                                    i === index
                                      ? { ...r, priority: Number(e.target.value) || 0 }
                                      : r
                                  )
                                );
                                invalidateActivePreview();
                              }}
                            />
                          </td>
                          <td>
                            <Button
                              variant="ghost"
                              size="sm"
                              leadingIcon={<Trash2 size={14} aria-hidden="true" />}
                              aria-label={dns.deleteRow}
                              onClick={() => {
                                setDesired((rows) => rows.filter((_, i) => i !== index));
                                invalidateActivePreview();
                              }}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p
                  className={invalidTTL ? 'dns-inline-error' : 'dns-section-desc'}
                  role={invalidTTL ? 'alert' : undefined}
                >
                  {cloudflare
                    ? zh
                      ? 'TTL 填整数秒，1 表示自动。代理记录只支持自动。'
                      : 'Enter TTL in whole seconds. Use 1 for Auto. Proxied records require Auto.'
                    : zh
                      ? 'TTL 填整数秒，此服务商不支持自动 TTL（1）。'
                      : 'Enter TTL in whole seconds. This provider does not support Auto (1).'}
                  {' '}
                  {zh
                    ? '留空保留现有值，新记录默认 300 秒。'
                    : 'Leave blank to keep the current value. New records default to 300 seconds.'}
                </p>
                <label className="dns-check">
                  <input
                    type="checkbox"
                    checked={replaceMX}
                    onChange={(e) => {
                      setReplaceMX(e.target.checked);
                      invalidateActivePreview();
                    }}
                  />
                  <span>{dns.replaceMx}</span>
                </label>
                <label className="dns-check">
                  <input
                    type="checkbox"
                    checked={allowDeletes}
                    onChange={(e) => {
                      setAllowDeletes(e.target.checked);
                      invalidateActivePreview();
                    }}
                  />
                  <span>{dns.allowDeletes}</span>
                </label>
              </div>
            </div>

            <div className="dns-preview-bar">
              <Button
                variant="primary"
                size="sm"
                disabled={createChangeSet.isPending || invalidTTL}
                onClick={() => createChangeSet.mutate(draftSeqRef.current)}
              >
                {createChangeSet.isPending ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : null}
                <span>{dns.previewDiff}</span>
              </Button>
            </div>

            {/* 当前预览区：仅允许对当次有效预览执行确认应用 */}
            {activePreview ? (
              <section
                className="panel grid gap-3 border border-[var(--accent)] p-4"
                data-dns-active-preview={activePreview.changeSet.id}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="m-0 text-sm font-semibold">
                      {zh
                        ? `当前预览 #${activePreview.changeSet.id} · ${activePreview.summary || dns.previewed}`
                        : `Active Preview #${activePreview.changeSet.id} · ${activePreview.summary || dns.previewed}`}
                    </h3>
                    {activePreview.previewExpiresAt ? (
                      <p className="m-0 mt-0.5 text-xs text-[var(--muted)]">
                        {zh
                          ? `确认窗口截止：${new Date(activePreview.previewExpiresAt).toLocaleString()}（编辑草稿或切换区域将自动清空本预览）`
                          : `Valid until ${new Date(activePreview.previewExpiresAt).toLocaleString()} (editing draft or switching zone clears this preview)`}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={applyChangeSet.isPending}
                      onClick={() => setActivePreview(null)}
                    >
                      {zh ? '放弃预览' : 'Dismiss'}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      data-dns-apply-current-preview="true"
                      disabled={applyChangeSet.isPending || !activePreview.confirmToken}
                      onClick={() => {
                        if (activePreview.deleteCount > 0) {
                          setDeleteConfirmOpen(true);
                        } else {
                          applyChangeSet.mutate({ preview: activePreview, confirmDeletes: false });
                        }
                      }}
                    >
                      {applyChangeSet.isPending ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : null}
                      <span>{zh ? '确认应用本次预览' : 'Confirm & apply preview'}</span>
                    </Button>
                  </div>
                </div>

                {activePreview.changes.length === 0 ? (
                  <p className="m-0 text-xs text-[var(--muted)]">{dns.noChanges}</p>
                ) : (
                  <ul className="dns-diff-list m-0">
                    {activePreview.changes.map((ch, idx) => {
                      const rec = ch.after || ch.before;
                      return (
                        <li key={idx} className={`dns-diff-item ${opTone(ch.operation)}`}>
                          <span className="dns-diff-op">{opLabel(ch.operation)}</span>
                          <span className="dns-type-badge">{rec?.type}</span>
                          <span className="dns-mono">{rec?.name}</span>
                          <span className="dns-muted">{rec?.content}</span>
                          {ch.before && ch.after && ch.before.content !== ch.after.content ? (
                            <span className="dns-diff-before">
                              {dns.liveBefore.replace('{content}', ch.before.content)}
                            </span>
                          ) : null}
                          {ch.before &&
                          ch.after &&
                          ch.after.ttl !== undefined &&
                          ch.before.ttl !== ch.after.ttl ? (
                            <span className="dns-diff-before">
                              {`TTL ${ttlLabel(ch.before.ttl)} → ${ttlLabel(ch.after.ttl)}`}
                            </span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ) : null}
          </>
        ) : null}

        {accountDetail.isSuccess && matchedZone ? (
          <DnsChangeHistorySection
            providerAccountId={accountId}
            zoneId={matchedZoneId || undefined}
            zoneName={matchedZoneName || undefined}
          />
        ) : null}
      </div>

      <ConfirmModal
        open={deleteConfirmOpen && activePreview !== null}
        title={dns.confirmApplyTitle}
        description={
          activePreview
            ? dns.confirmApplyDesc
                .replace('{id}', String(activePreview.changeSet.id))
                .replace('{zone}', activePreview.zoneName)
                .replace('{summary}', activePreview.summary || dns.confirmApplyFallback)
            : ''
        }
        confirmText={dns.confirmApply}
        cancelText={text.common.cancel}
        danger
        confirmLoading={applyChangeSet.isPending}
        onConfirm={() => {
          if (activePreview) {
            applyChangeSet.mutate({ preview: activePreview, confirmDeletes: true });
          }
        }}
        onCancel={() => setDeleteConfirmOpen(false)}
      />
    </div>
  );
}

/** 只读 DNS 变更历史区块（50/200/500 分页、状态/时间/关键字筛选、严禁出现应用/重试/恢复按钮）。 */
function DnsChangeHistorySection({
  providerAccountId,
  zoneId,
  zoneName,
}: {
  providerAccountId?: number;
  zoneId?: string;
  zoneName?: string;
}) {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const navigatePath = useAppStore((s) => s.navigatePath);
  const user = useSessionUser();
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';

  const urlState = useTableUrlState<{ status: ChangeSetStatusFilter }>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    pageParam: 'csPage',
    pageSizeParam: 'csPageSize',
    searchParam: 'csQ',
    defaultFilters: { status: 'all' },
    filterParams: { status: 'csStatus' },
    filterOptions: { status: CHANGE_SET_STATUS_OPTIONS },
    createdFromParam: 'csFrom',
    createdBeforeParam: 'csBefore',
  });
  const [resetVersion, setResetVersion] = useState(0);

  const history = useQuery({
    queryKey: [
      ...queryKeys.admin.dnsChangeSetsRoot,
      accountScope,
      providerAccountId ?? 'all',
      zoneId ?? '',
      zoneName ?? '',
      urlState.filters.status,
      urlState.search,
      urlState.createdFrom,
      urlState.createdBefore,
      urlState.page,
      urlState.pageSize,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(urlState.page),
        per_page: String(urlState.pageSize),
      });
      if (providerAccountId) params.set('provider_account_id', String(providerAccountId));
      if (zoneId) params.set('zone_id', zoneId);
      if (zoneName) params.set('zone_name', zoneName);
      if (urlState.filters.status !== 'all') params.set('status', urlState.filters.status);
      if (urlState.search.trim()) params.set('q', urlState.search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return api<DNSChangeSetListResponse | DNSChangeSet[]>(
        `/api/dns-change-sets?${params.toString()}`,
        { signal }
      );
    },
  });

  const normalized = useMemo(() => normalizeChangeSetResponse(history.data), [history.data]);

  useEffect(() => {
    if (history.isFetching || history.isError || !history.data) return;
    const lastValidPage = Math.max(1, normalized.totalPages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [history.data, history.isError, history.isFetching, normalized.totalPages, urlState]);

  const columns = useMemo<DataTableColumn[]>(
    () => [
      { key: 'id', header: '#', width: '4.5rem', hideable: false },
      { key: 'zone', header: zh ? '区域' : 'Zone', minWidth: '11rem', hideable: false },
      { key: 'status', header: zh ? '状态' : 'Status', width: '6.5rem' },
      { key: 'summary', header: zh ? '变更摘要 / 失败说明' : 'Summary / Error', minWidth: '14rem' },
      { key: 'created', header: zh ? '创建时间' : 'Created', width: '7.5rem' },
      { key: 'actions', role: 'actions', header: zh ? '操作' : 'Action', align: 'right', width: '9.5rem', hideable: false },
    ],
    [zh]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'dns-change-sets-history',
    mode: 'admin',
    userId: user?.id ?? null,
    columns,
    defaultDensity: 'compact',
  });

  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: zh ? '历史总计' : 'Total', value: normalized.summary?.total ?? null, tone: 'neutral' },
      { key: 'applied', label: zh ? '已应用' : 'Applied', value: normalized.summary?.applied ?? null, tone: 'good' },
      { key: 'failed', label: zh ? '失败' : 'Failed', value: normalized.summary?.failed ?? null, tone: 'bad' },
      { key: 'superseded', label: zh ? '已替代' : 'Superseded', value: normalized.summary?.superseded ?? null, tone: 'warn' },
    ],
    [normalized.summary, zh]
  );

  const hasActiveFilters =
    urlState.filters.status !== 'all' ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange);

  return (
    <section className="grid gap-3" data-dns-readonly-history="true">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <History size={15} aria-hidden="true" />
          <h3 className="m-0 text-sm font-semibold">
            {zh ? '变更历史（只读审计）' : 'Change history (read-only)'}
          </h3>
        </div>
        <span className="text-xs text-[var(--muted)]">
          {zh
            ? '历史与失败记录仅供查阅，不可直接重试或回滚；如需再次修改请前往对应区域重读现网并生成新预览。'
            : 'Historical and failed records are read-only and cannot be retried or rolled back directly. Reopen the zone to preview fresh live records.'}
        </span>
      </div>

      <DataWorkbenchToolbar
        ariaLabel={zh ? 'DNS 变更历史筛选' : 'DNS change history filters'}
        scopeNotice={{
          missingSearchKeyword: urlState.missingSearchKeyword,
          queryScopeDegraded: urlState.queryScopeDegraded,
          onConfirmBroadenedScope: urlState.confirmBroadenedScope,
        }}
        timeRange={
          <DateTimeRangePicker
            value={urlState.timeRange}
            onChange={(range) => urlState.setTimeRange(range)}
            ariaLabel={zh ? '按变更创建时间筛选' : 'Filter by creation time'}
          />
        }
        search={{
          value: urlState.search,
          onSubmit: (next) => urlState.setSearch(next),
          resetVersion,
          placeholder: zh ? '搜索区域域名、摘要或编号…' : 'Search zone, summary, or ID…',
        }}
        filters={
          <SelectDropdown
            size="sm"
            className={`console-toolbar-select${urlState.filters.status !== 'all' ? ' is-active' : ''}`}
            value={urlState.filters.status}
            ariaLabel={zh ? '变更状态' : 'Change status'}
            onChange={(value) => urlState.setFilter('status', value as ChangeSetStatusFilter)}
            options={[
              { value: 'all', label: zh ? '全部状态' : 'All statuses' },
              { value: 'applied', label: changeSetStatusLabel('applied', zh) },
              { value: 'failed', label: changeSetStatusLabel('failed', zh) },
              { value: 'previewed', label: changeSetStatusLabel('previewed', zh) },
              { value: 'superseded', label: changeSetStatusLabel('superseded', zh) },
              { value: 'applying', label: changeSetStatusLabel('applying', zh) },
            ]}
          />
        }
        hasActiveFilters={hasActiveFilters}
        onReset={() => {
          urlState.resetAll();
          setResetVersion((v) => v + 1);
        }}
        stats={statsItems}
        statsUnavailable={history.isError}
        refreshing={history.isFetching && !history.isLoading}
        viewOptions={
          <DataTableViewOptions
            size="sm"
            columns={columns}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            columnOrder={viewPrefs.columnOrder}
            onMoveColumn={viewPrefs.moveColumn}
            columnWidths={viewPrefs.columnWidths}
            onColumnWidthChange={viewPrefs.setColumnWidth}
            density={viewPrefs.density}
            onDensityChange={viewPrefs.setDensity}
            isCustomized={viewPrefs.isCustomized}
            onResetView={viewPrefs.resetView}
            label={text.common.view}
            menuLabel={text.common.toggleColumns}
            resetLabel={text.common.reset}
            emptyLabel={text.common.noToggleColumns}
          />
        }
        onRefresh={() => void history.refetch()}
        refreshDisabled={history.isFetching}
        refreshLabel={text.common.refresh}
      />

      <div className="console-list-table-box">
        <DataTable
          ariaLabel={zh ? 'DNS 变更历史' : 'DNS change history'}
          density={viewPrefs.density}
          emptyLabel={text.dns.emptyChangeSets}
          emptyTone="neutral"
          emptyAction={
            hasActiveFilters ? (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  urlState.resetAll();
                  setResetVersion((v) => v + 1);
                }}
              >
                {workbenchCopy.resetAll}
              </button>
            ) : undefined
          }
          loading={history.isLoading}
          refreshing={history.isFetching && !history.isLoading}
          loadingLabel={text.common.loading}
          error={history.isError}
          errorLabel={dnsErrorMessage(history.error, text)}
          retryLabel={text.common.retry}
          onRetry={() => void history.refetch()}
          retryPending={history.isFetching}
          columns={columns}
          hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
          onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
          columnOrder={viewPrefs.columnOrder}
          columnWidths={viewPrefs.columnWidths}
          rows={normalized.items.map((row) => {
            const targetRef = encodeDnsZoneRef({
              id: row.zone_id || '',
              name: row.zone_name,
            });
            return {
              key: row.id,
              cells: [
                <span key="id" className="font-mono text-xs">
                  #{row.id}
                </span>,
                <div key="zone" className="grid gap-0.5">
                  <span className="font-medium">{row.zone_name}</span>
                  <span className="text-xs text-[var(--muted)]">
                    {row.provider_display_name || `#${row.provider_account_id}`}
                    {row.zone_id && row.zone_id !== row.zone_name ? ` · ${row.zone_id}` : ''}
                  </span>
                </div>,
                <span key="status" className={`status-pill ${changeSetStatusClass(row.status)}`}>
                  {changeSetStatusLabel(row.status, zh)}
                </span>,
                <div key="summary" className="grid gap-0.5 text-xs">
                  <span>{row.summary || '—'}</span>
                  {row.error_message ? (
                    <span className="text-[var(--bad)]">{row.error_message}</span>
                  ) : null}
                </div>,
                <span key="created" className="text-xs tabular-nums text-[var(--muted)]">
                  {row.created_at ? relativeTime(row.created_at) : '—'}
                </span>,
                row.provider_account_id && targetRef ? (
                  <Button
                    key="reopen"
                    variant="ghost"
                    size="sm"
                    trailingIcon={<ExternalLink size={12} aria-hidden="true" />}
                    onClick={() =>
                      navigatePath(
                        `/admin/dns-providers/${row.provider_account_id}/zones/${encodeURIComponent(targetRef)}/records`
                      )
                    }
                  >
                    {zh ? '重读现状' : 'Inspect zone'}
                  </Button>
                ) : (
                  <span key="none" className="text-xs text-[var(--muted)]">
                    —
                  </span>
                ),
              ],
            };
          })}
        />
      </div>

      <div className="console-list-pager-bar">
        <PaginationControls
          page={normalized.page}
          totalPages={normalized.totalPages}
          totalItems={normalized.total}
          onPageChange={urlState.setPage}
          rowsPerPage={urlState.pageSize}
          rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
          onRowsPerPageChange={urlState.setPageSize}
          rowsPerPageLabel={text.common.rowsPerPage}
        />
      </div>
    </section>
  );
}

function AddDnsAccountDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (account: DNSProvider) => void;
}) {
  const titleId = useId();
  const text = useText();
  const dns = text.dns;
  const zh = useAppStore((s) => s.language) === 'zh-CN';

  const [provider, setProvider] = useState('cloudflare');
  const [authType, setAuthType] = useState('token');
  const [displayName, setDisplayName] = useState(dns.defaultCloudflareName);
  const [secret, setSecret] = useState('');
  const [apiSecret, setAPISecret] = useState('');
  const [email, setEmail] = useState('');
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);

  useEffect(() => {
    if (provider === 'cloudflare') {
      setAuthType((t) => (t === 'spaceship' ? 'token' : t));
      setDisplayName((c) =>
        !c.trim() || c === dns.defaultSpaceshipName ? dns.defaultCloudflareName : c
      );
    } else {
      setAuthType('spaceship');
      setDisplayName((c) =>
        !c.trim() || c === dns.defaultCloudflareName ? dns.defaultSpaceshipName : c
      );
    }
  }, [dns.defaultCloudflareName, dns.defaultSpaceshipName, provider]);

  const defaultDisplayName =
    provider === 'spaceship' ? dns.defaultSpaceshipName : dns.defaultCloudflareName;
  const isDirty = Boolean(
    secret.trim() ||
      apiSecret.trim() ||
      email.trim() ||
      provider !== 'cloudflare' ||
      authType !== 'token' ||
      displayName.trim() !== defaultDisplayName
  );

  const resetFormFields = () => {
    setDiscardConfirmOpen(false);
    setProvider('cloudflare');
    setAuthType('token');
    setDisplayName(dns.defaultCloudflareName);
    setSecret('');
    setAPISecret('');
    setEmail('');
  };

  const resetAndClose = () => {
    resetFormFields();
    onClose();
  };

  const canCreateAccount = Boolean(
    displayName.trim() &&
      secret.trim() &&
      (provider !== 'spaceship' || apiSecret.trim()) &&
      (provider !== 'cloudflare' || authType !== 'api_key' || email.trim())
  );

  const createProvider = useMutation({
    mutationFn: () =>
      postJSON<DNSProvider & { validation_error?: string }>('/api/dns-providers', {
        provider,
        display_name: displayName.trim(),
        auth_type: provider === 'cloudflare' ? authType : 'spaceship',
        secret: secret.trim(),
        api_secret: provider === 'spaceship' ? apiSecret.trim() : undefined,
        email: provider === 'cloudflare' && authType === 'api_key' ? email.trim() : undefined,
      }),
    onSuccess: (row) => {
      if (row.validation_error) {
        toast.message(dns.savedUnvalidated, { description: row.validation_error });
      } else {
        toast.success(dns.accountAdded);
      }
      resetFormFields();
      onCreated(row);
    },
    onError: (err: Error) => toast.error(dnsErrorMessage(err, text)),
  });

  const requestClose = () => {
    if (createProvider.isPending) return;
    if (isDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    resetAndClose();
  };

  if (!open) return null;

  return (
    <>
      <DialogShell
        open={open}
        titleId={titleId}
        backdropClassName="modal-backdrop dns-account-drawer-backdrop"
        className="modal-panel dns-account-drawer"
        style={{ maxHeight: '100dvh' }}
        onClose={requestClose}
        closeOnBackdrop={!discardConfirmOpen}
        closeOnEscape={!discardConfirmOpen}
      >
        <div className="modal-header">
          <div>
            <h2 id={titleId}>{dns.addAccount}</h2>
            <p className="m-0 mt-0.5 text-xs text-[var(--muted)]">{dns.accountDesc}</p>
          </div>
          <IconButton className="modal-close-btn" title={text.common.close} onClick={requestClose}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="modal-body grid gap-4">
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
                  { value: 'spaceship', label: 'Spaceship' },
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
                    {
                      value: 'api_key',
                      label: zh ? 'Global API Key + 邮箱' : 'Global API Key + Email',
                    },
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
              <input
                className="input"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </label>
            <label className="dns-field">
              <span>
                {provider === 'spaceship'
                  ? 'API Key'
                  : authType === 'api_key'
                    ? 'Global API Key'
                    : 'API Token'}
              </span>
              <input
                className="input"
                type="password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                autoComplete="off"
              />
            </label>
            {provider === 'cloudflare' && authType === 'api_key' ? (
              <label className="dns-field dns-field-wide">
                <span>{dns.fieldAccountEmail}</span>
                <input
                  className="input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                />
              </label>
            ) : null}
            {provider === 'spaceship' ? (
              <label className="dns-field dns-field-wide">
                <span>API Secret</span>
                <input
                  className="input"
                  type="password"
                  value={apiSecret}
                  onChange={(e) => setAPISecret(e.target.value)}
                  autoComplete="off"
                />
              </label>
            ) : null}
          </div>
        </div>
        <div className="modal-footer flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={requestClose} disabled={createProvider.isPending}>
            {text.common.cancel}
          </Button>
          <Button
            variant="primary"
            size="sm"
            leadingIcon={
              createProvider.isPending ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )
            }
            disabled={createProvider.isPending || !canCreateAccount}
            onClick={() => createProvider.mutate()}
          >
            {dns.saveAccount}
          </Button>
        </div>
      </DialogShell>

      <ConfirmModal
        open={discardConfirmOpen}
        title={zh ? '放弃未保存的 DNS 凭据？' : 'Discard unsaved DNS credentials?'}
        description={
          zh
            ? '当前表单包含尚未保存的凭据或配置，确认关闭后将清空已输入的密钥内容。'
            : 'This form has unsaved credentials or settings. Confirming will discard and clear the entered secret values.'
        }
        confirmText={zh ? '放弃并关闭' : 'Discard & close'}
        cancelText={zh ? '继续编辑' : 'Keep editing'}
        danger
        onConfirm={resetAndClose}
        onCancel={() => setDiscardConfirmOpen(false)}
      />
    </>
  );
}
