import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Search } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DataTable, PaginationControls, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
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

  const columns: DataTableColumn[] = [
    { key: 'domain', header: text.domains.domain, minWidth: '13rem' },
    { key: 'origin', header: text.adminSiteDomains.originAll, width: '8rem' },
    { key: 'owner', header: text.adminSiteDomains.owner, minWidth: '12rem' },
    { key: 'mx', header: text.adminSiteDomains.mx, align: 'center', width: '6rem' },
    { key: 'health', header: text.adminSiteDomains.health, width: '8rem' },
    { key: 'wildcard', header: text.adminSiteDomains.wildcard, align: 'center', width: '6rem' },
    { key: 'mailboxes', header: text.adminSiteDomains.mailboxes, align: 'right', width: '6rem' },
    { key: 'messages', header: text.adminSiteDomains.messages, align: 'right', width: '6rem' },
    { key: 'joined', header: text.adminSiteDomains.joined, width: '8rem' },
    { key: 'stage', header: text.adminSiteDomains.stage, width: '6rem' },
    { key: 'actions', role: 'actions', header: text.domains.actions, align: 'right', width: '7rem' }
  ];

  const rows: DataTableRow[] = (list.data?.items || []).map((row) => ({
    key: row.id,
    cells: [
      <span key="domain" className="font-medium">{row.domain}</span>,
      row.origin === 'site' ? text.adminSiteDomains.originSite : text.adminSiteDomains.originUser,
      row.owner_email || (row.owner_id ? `#${row.owner_id}` : '-'),
      row.mx_verified ? text.common.yes : text.common.no,
      row.health || '-',
      row.wildcard_enabled ? text.common.yes : text.common.no,
      row.mailbox_count,
      row.message_count,
      row.donated_at ? relativeTime(row.donated_at) : '-',
      row.stage || '-',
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
        <div className="panel-header admin-panel-header">
          <div className="flex items-center gap-2">
            <Search size={14} aria-hidden="true" />
            <input
              className="input"
              value={q}
              onChange={(event) => {
                setQ(event.target.value);
                setPage(1);
              }}
              placeholder={text.adminSiteDomains.search}
            />
          </div>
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
