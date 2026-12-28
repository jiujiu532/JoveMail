import { useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Globe2, RefreshCw, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DataTable, DataTableViewOptions, IconButton, InfoTip, PaginationControls, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { Button } from '../../../components/ui';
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
  const navigatePage = useAppStore((s) => s.setPage);
  const supplyHint = zh
    ? '移出仅停止公共建箱，保留登记和已有邮箱、邮件及已获奖励，不记违规。'
    : 'Removal stops new public allocations. It preserves registration, existing mailboxes, mail and earned rewards without a violation.';
  const queryClient = useQueryClient();
  const [origin, setOrigin] = useState<OriginFilter>('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [kicking, setKicking] = useState<AdminSiteDomainItem | null>(null);
  // 控制 11 列公共域池宽表的显隐列
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);

  const list = useQuery({
    queryKey: queryKeys.admin.siteDomains(origin, q, page, PAGE_SIZE),
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE) });
      if (origin !== 'all') params.set('origin', origin);
      if (q.trim()) params.set('q', q.trim());
      return listAdminSiteDomains(params);
    },
    placeholderData: keepPreviousData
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

  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'domain', header: text.domains.domain, minWidth: '10rem', hideable: false },
    { key: 'origin', header: text.adminSiteDomains.colOrigin, width: '6rem' },
    { key: 'owner', header: text.adminSiteDomains.owner, minWidth: '9.5rem' },
    { key: 'mx', header: text.adminSiteDomains.mx, align: 'center', width: '4.2rem' },
    { key: 'health', header: text.adminSiteDomains.health, width: '5.5rem' },
    { key: 'wildcard', header: text.adminSiteDomains.wildcard, align: 'center', width: '4.8rem' },
    { key: 'mailboxes', header: text.adminSiteDomains.mailboxes, align: 'right', width: '4.2rem' },
    { key: 'messages', header: text.adminSiteDomains.messages, align: 'right', width: '4.2rem' },
    { key: 'joined', header: text.adminSiteDomains.joined, width: '6.2rem' },
    { key: 'stage', header: text.adminSiteDomains.stage, width: '5rem' },
    { key: 'actions', role: 'actions', header: text.domains.actions, align: 'right', width: '5.5rem', hideable: false }
  ], [text]);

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

  const items = list.data?.items || [];
  const totalCount = list.data?.total ?? items.length;
  const siteCount = items.filter((row) => row.origin === 'site').length;
  const userCount = items.filter((row) => row.origin !== 'site').length;
  const mxOkCount = items.filter((row) => row.mx_verified).length;
  const abnormalCount = items.filter(
    (row) => row.pool_membership === 'suspended' || row.health === 'failed' || row.health === 'error' || row.health === 'unhealthy'
  ).length;

  const hasActiveFilter = Boolean(q.trim()) || origin !== 'all';
  const resetFilter = () => {
    setQ('');
    setOrigin('all');
    setPage(1);
  };

  return (
    <AdminPageFrame title={text.page['admin-site-domains']}>
      <div className="admin-ledger-stack">
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.page['admin-site-domains']}>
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
              <SelectDropdown
                size="sm"
                className="console-toolbar-select"
                value={origin}
                options={[
                  { value: 'all', label: text.adminSiteDomains.originAll },
                  { value: 'site', label: text.adminSiteDomains.originSite },
                  { value: 'user', label: text.adminSiteDomains.originUser }
                ]}
                onChange={(value) => {
                  setOrigin(value as OriginFilter);
                  setPage(1);
                }}
                ariaLabel={text.adminSiteDomains.colOrigin}
              />
              {hasActiveFilter ? (
                <Button type="button" variant="ghost" size="sm" onClick={resetFilter}>
                  {text.common.reset}
                </Button>
              ) : null}
            </div>
          </div>

          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={zh ? '公开域池统计摘要' : 'Public domain pool summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{zh ? '总计' : 'Total'}</span>
                <strong className="external-stat-value">{totalCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{text.adminSiteDomains.originSite}</span>
                <strong className="external-stat-value">{siteCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{text.adminSiteDomains.originUser}</span>
                <strong className="external-stat-value">{userCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{zh ? 'MX 正常' : 'MX OK'}</span>
                <strong className="external-stat-value">{mxOkCount}</strong>
              </span>
              {abnormalCount > 0 ? (
                <span className="external-stat-pill">
                  <span className="external-stat-bar is-bad" aria-hidden="true" />
                  <span>{zh ? '异常 / 暂停' : 'Abnormal'}</span>
                  <strong className="external-stat-value">{abnormalCount}</strong>
                </span>
              ) : null}
              <InfoTip wide text={supplyHint} />
            </div>
            <div className="external-toolbar-maint">
              <DataTableViewOptions
                columns={columns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
                emptyLabel={text.common.noToggleColumns}
              />
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                onClick={() => list.refetch()}
                disabled={list.isFetching}
                className={list.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.page['admin-site-domains']}
            density="compact"
            emptyLabel={text.adminSiteDomains.empty}
            emptyIcon={<Globe2 size={18} strokeWidth={1.65} />}
            emptyDescription={supplyHint}
            emptyAction={
              hasActiveFilter ? (
                <button
                  className="btn-ghost"
                  type="button"
                  onClick={resetFilter}
                >
                  {text.common.reset}
                </button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
                  onClick={() => navigatePage('domain-management')}
                >
                  {zh ? '前往「我的域名」接入域名' : 'Add domain in My Domains'}
                </Button>
              )
            }
            loading={list.isLoading}
            loadingLabel={text.common.loading}
            error={list.isError}
            errorLabel={text.adminSiteDomains.empty}
            retryLabel={text.common.retry}
            onRetry={() => list.refetch()}
            retryPending={list.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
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
