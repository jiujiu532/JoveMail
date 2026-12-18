import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Globe2, RefreshCw, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DataTable, IconButton, InfoTip, PaginationControls, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useText } from '../../../locales';
import { kickAdminSiteDomain, listAdminSiteDomains } from '../../donate/api';
import type { AdminSiteDomainItem } from '../../donate/types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';

const PAGE_SIZE = 20;
type OriginFilter = 'all' | 'site' | 'user';

export function AdminSiteDomainsPage() {
  const text = useText();
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const supplyHint = zh
    ? '移出仅停止公共建箱，保留登记和已有邮箱、邮件及已获奖励，不记违规。'
    : 'Removal stops new public allocations. It preserves registration, existing mailboxes, mail and earned rewards without a violation.';
  const queryClient = useQueryClient();
  const [origin, setOrigin] = useState<OriginFilter>('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [kicking, setKicking] = useState<AdminSiteDomainItem | null>(null);

  const list = useQuery({
    queryKey: queryKeys.admin.siteDomains(origin, q, page, PAGE_SIZE),
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE) });
      if (origin !== 'all') params.set('origin', origin);
      if (q.trim()) params.set('q', q.trim());
      return listAdminSiteDomains(params);
    }
  });

  const kick = useMutation({
    mutationFn: (id: number) => kickAdminSiteDomain(id),
    onSuccess: () => {
      toast.success(zh ? '已移出公共供应池' : 'Removed from public supply');
      setKicking(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.siteDomainsRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error))
  });

  const healthBadge = (health?: string) => {
    if (health === 'healthy' || health === 'ok') {
      return <span className="status-pill status-ok">{text.adminSiteDomains.healthHealthy}</span>;
    }
    if (health === 'degraded' || health === 'warning') {
      return <span className="status-pill status-warn">{text.adminSiteDomains.healthDegraded}</span>;
    }
    if (health === 'failed' || health === 'error' || health === 'unhealthy') {
      return <span className="status-pill status-bad">{text.adminSiteDomains.healthFailed}</span>;
    }
    return <span className="status-pill">{health || text.adminSiteDomains.healthUnknown}</span>;
  };

  const stageLabel = (stage?: string) => {
    if (stage === 'junior') return <span className="mail-inline-chip">{text.donate.stageJunior}</span>;
    if (stage === 'middle') return <span className="mail-inline-chip">{text.donate.stageMiddle}</span>;
    if (stage === 'senior') return <span className="mail-inline-chip">{text.donate.stageSenior}</span>;
    return <span className="text-xs text-[var(--muted)]">{stage || '—'}</span>;
  };

  const columns: DataTableColumn[] = [
    { key: 'domain', header: text.domains.domain, minWidth: '10rem' },
    { key: 'origin', header: text.adminSiteDomains.colOrigin, width: '6rem' },
    { key: 'owner', header: text.adminSiteDomains.owner, minWidth: '9.5rem' },
    { key: 'mx', header: text.adminSiteDomains.mx, align: 'center', width: '4.2rem' },
    { key: 'health', header: text.adminSiteDomains.health, width: '5.5rem' },
    { key: 'wildcard', header: text.adminSiteDomains.wildcard, align: 'center', width: '4.8rem' },
    { key: 'mailboxes', header: text.adminSiteDomains.mailboxes, align: 'right', width: '4.2rem' },
    { key: 'messages', header: text.adminSiteDomains.messages, align: 'right', width: '4.2rem' },
    { key: 'joined', header: text.adminSiteDomains.joined, width: '6.2rem' },
    { key: 'stage', header: text.adminSiteDomains.stage, width: '5rem' },
    { key: 'actions', role: 'actions', header: text.domains.actions, align: 'right', width: '5.5rem' }
  ];

  const rows: DataTableRow[] = (list.data?.items || []).map((row) => ({
    key: row.id,
    cells: [
      <span key="domain" className="font-medium">{row.domain}</span>,
      <span key="origin" className="mail-inline-chip">
        {row.origin === 'site' ? text.adminSiteDomains.originSite : text.adminSiteDomains.originUser}
      </span>,
      row.owner_email || (row.owner_id ? `#${row.owner_id}` : '—'),
      <span key="mx" className={`status-pill ${row.mx_verified ? 'status-ok' : 'status-bad'}`}>
        {row.mx_verified ? text.common.yes : text.common.no}
      </span>,
      <span key="health">{row.pool_membership === 'suspended' ? (zh ? '暂停供应' : 'Supply paused') : healthBadge(row.health)}</span>,
      <span key="wildcard" className={`status-pill ${row.wildcard_enabled ? 'status-ok' : ''}`}>
        {row.wildcard_enabled ? text.common.yes : text.common.no}
      </span>,
      <span key="mailboxes" className="tabular-nums">{row.mailbox_count}</span>,
      <span key="messages" className="tabular-nums">{row.message_count}</span>,
      row.donated_at ? relativeTime(row.donated_at) : '—',
      <span key="stage">{stageLabel(row.stage)}</span>,
      <button key="kick" className="btn-ghost" type="button" onClick={() => setKicking(row)}>
        {zh ? '移出' : 'Remove'}
      </button>
    ]
  }));

  const emptyNode = (
    <div className="external-empty-stage" role="status" aria-live="polite">
      <span className="external-empty-badge" aria-hidden="true">
        <Globe2 size={18} />
      </span>
      <p className="external-empty-title">{text.adminSiteDomains.empty}</p>
      <p className="external-empty-desc">{supplyHint}</p>
    </div>
  );

  return (
    <AdminPageFrame title={text.page['admin-site-domains']}>
      <div className="admin-ledger-stack">
        <div className="console-list-toolbar" role="toolbar" aria-label={text.page['admin-site-domains']}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <label className="table-toolbar-search console-list-toolbar-search">
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={q}
                  onChange={(event) => {
                    setQ(event.target.value);
                    setPage(1);
                  }}
                  placeholder={text.adminSiteDomains.search}
                  aria-label={text.adminSiteDomains.search}
                />
                {q ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => {
                      setQ('');
                      setPage(1);
                    }}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <SegmentedTabs
                value={origin}
                items={[
                  { value: 'all', label: text.adminSiteDomains.originAll },
                  { value: 'site', label: text.adminSiteDomains.originSite },
                  { value: 'user', label: text.adminSiteDomains.originUser }
                ]}
                onValueChange={(value) => {
                  setOrigin(value as OriginFilter);
                  setPage(1);
                }}
                ariaLabel={text.adminSiteDomains.originAll}
                size="sm"
              />
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-utils">
                <InfoTip wide text={supplyHint} />
                <IconButton
                  title={text.common.refresh}
                  onClick={() => list.refetch()}
                  disabled={list.isFetching}
                  className={list.isFetching ? 'is-pending' : ''}
                >
                  <RefreshCw size={15} />
                </IconButton>
              </div>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.page['admin-site-domains']}
            density="compact"
            emptyLabel={emptyNode}
            loading={list.isLoading}
            loadingLabel={text.common.loading}
            error={list.isError}
            errorLabel={text.adminSiteDomains.empty}
            retryLabel={text.common.retry}
            onRetry={() => list.refetch()}
            retryPending={list.isFetching}
            columns={columns}
            rows={rows}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={list.data?.page || page}
            totalPages={list.data?.total_pages || 1}
            totalItems={list.data?.total}
            onPageChange={setPage}
          />
        </div>
      </div>

      <ConfirmModal
        open={kicking != null}
        title={zh ? '从公共供应池移出域名？' : 'Remove domain from public supply?'}
        description={kicking ? `${kicking.domain} · ${supplyHint}` : ''}
        confirmText={zh ? '移出' : 'Remove'}
        cancelText={text.common.cancel}
        danger
        confirmLoading={kick.isPending}
        onConfirm={() => {
          if (kicking) kick.mutate(kicking.id);
        }}
        onCancel={() => setKicking(null)}
      />
    </AdminPageFrame>
  );
}
