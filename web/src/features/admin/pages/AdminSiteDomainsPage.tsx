import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Search } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DataTable, DataTableToolbar, PaginationControls, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { Input } from '../../../components/ui';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { kickAdminSiteDomain, listAdminSiteDomains } from '../../donate/api';
import type { AdminSiteDomainItem } from '../../donate/types';
import { AdminPageFrame } from '../components/AdminPageFrame';

const PAGE_SIZE = 20;
type OriginFilter = 'all' | 'site' | 'user';

export function AdminSiteDomainsPage() {
  const text = useText();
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
      toast.success(text.adminSiteDomains.kicked);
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
    return <span className="text-xs text-[var(--muted)]">—</span>;
  };

  const columns: DataTableColumn[] = [
    { key: 'domain', header: text.domains.domain, minWidth: '13rem' },
    { key: 'origin', header: text.adminSiteDomains.colOrigin, width: '7.5rem' },
    { key: 'owner', header: text.adminSiteDomains.owner, minWidth: '12rem' },
    { key: 'mx', header: text.adminSiteDomains.mx, align: 'center', width: '5.5rem' },
    { key: 'health', header: text.adminSiteDomains.health, width: '7rem' },
    { key: 'wildcard', header: text.adminSiteDomains.wildcard, align: 'center', width: '5.5rem' },
    { key: 'mailboxes', header: text.adminSiteDomains.mailboxes, align: 'right', width: '5.5rem' },
    { key: 'messages', header: text.adminSiteDomains.messages, align: 'right', width: '5.5rem' },
    { key: 'joined', header: text.adminSiteDomains.joined, width: '7.5rem' },
    { key: 'stage', header: text.adminSiteDomains.stage, width: '6rem' },
    { key: 'actions', role: 'actions', header: text.domains.actions, align: 'right', width: '6.5rem' }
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
      <span key="health">{healthBadge(row.health)}</span>,
      <span key="wildcard" className={`status-pill ${row.wildcard_enabled ? 'status-ok' : ''}`}>
        {row.wildcard_enabled ? text.common.yes : text.common.no}
      </span>,
      <span key="mailboxes" className="tabular-nums">{row.mailbox_count}</span>,
      <span key="messages" className="tabular-nums">{row.message_count}</span>,
      row.donated_at ? relativeTime(row.donated_at) : '—',
      <span key="stage">{stageLabel(row.stage)}</span>,
      <button key="kick" className="btn-ghost" type="button" onClick={() => setKicking(row)}>
        {text.adminSiteDomains.kick}
      </button>
    ]
  }));

  return (
    <AdminPageFrame
      title={text.page['admin-site-domains']}
      description={text.adminSiteDomains.desc}
      actions={(
        <button className="btn-secondary" onClick={() => list.refetch()} disabled={list.isFetching} aria-label={text.common.refresh}>
          <RefreshCw size={16} className={list.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
          {text.common.refresh}
        </button>
      )}
    >
      <section className="panel admin-table-panel">
        <DataTableToolbar
          actions={(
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
          )}
        >
          <div className="external-toolbar-search">
            <Search size={14} aria-hidden="true" />
            <Input
              controlSize="sm"
              value={q}
              onChange={(event) => {
                setQ(event.target.value);
                setPage(1);
              }}
              placeholder={text.adminSiteDomains.search}
            />
          </div>
        </DataTableToolbar>
        <DataTable
          ariaLabel={text.page['admin-site-domains']}
          density="compact"
          emptyLabel={text.adminSiteDomains.empty}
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
        <PaginationControls
          page={list.data?.page || page}
          totalPages={list.data?.total_pages || 1}
          totalItems={list.data?.total}
          onPageChange={setPage}
        />
      </section>
      <ConfirmModal
        open={kicking != null}
        title={text.adminSiteDomains.kickTitle}
        description={kicking ? text.adminSiteDomains.kickDesc.replace('{domain}', kicking.domain) : ''}
        confirmText={text.adminSiteDomains.kick}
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
