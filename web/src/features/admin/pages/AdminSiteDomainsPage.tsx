import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Globe2, SearchX } from 'lucide-react';
import { toast } from 'sonner';
import {
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
} from '../../../components/shared';
import type {
  DataTableColumn,
  DataTableRow,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { Button } from '../../../components/ui';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { kickAdminSiteDomain, listAdminSiteDomains } from '../../donate/api';
import type { AdminSiteDomainItem } from '../../donate/types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

type OriginFilter = 'all' | 'site' | 'user';
type PoolStatusFilter = 'all' | 'in' | 'suspended';
type MxFilter = 'all' | 'verified' | 'missing' | 'misconfigured' | 'propagating';
type HealthFilter = 'all' | 'healthy' | 'unhealthy' | 'paused';
type SiteDomainSortKey = 'joined' | 'created_at' | 'last_check' | 'mailbox_count' | 'domain';

type SiteDomainFilters = {
  origin: OriginFilter;
  status: PoolStatusFilter;
  mx: MxFilter;
  health: HealthFilter;
};

const DEFAULT_SITE_DOMAIN_FILTERS: SiteDomainFilters = {
  origin: 'all',
  status: 'all',
  mx: 'all',
  health: 'all',
};

const SITE_DOMAIN_FILTER_OPTIONS = {
  origin: ['all', 'site', 'user'] as const,
  status: ['all', 'in', 'suspended'] as const,
  mx: ['all', 'verified', 'missing', 'misconfigured', 'propagating'] as const,
  health: ['all', 'healthy', 'unhealthy', 'paused'] as const,
};

const SITE_DOMAIN_SORT_KEYS: readonly SiteDomainSortKey[] = [
  'joined',
  'created_at',
  'last_check',
  'mailbox_count',
  'domain',
];

const SORT_KEY_TO_COLUMN_KEY: Record<SiteDomainSortKey, string> = {
  joined: 'joined',
  created_at: 'joined',
  last_check: 'health',
  mailbox_count: 'mailboxes',
  domain: 'domain',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, SiteDomainSortKey> = {
  domain: 'domain',
  mailboxes: 'mailbox_count',
  joined: 'joined',
};

export function AdminSiteDomainsPage() {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const navigatePath = useAppStore((s) => s.navigatePath);
  const user = useSessionUser();
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';
  const queryClient = useQueryClient();

  const kickHint = zh
    ? '移出仅停止公共建箱，保留登记和已有邮箱、邮件及已获奖励，不记违规。'
    : 'Removal stops new public allocations. It preserves registration, existing mailboxes, mail and earned rewards without a violation.';

  const urlState = useTableUrlState<SiteDomainFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_SITE_DOMAIN_FILTERS,
    filterOptions: SITE_DOMAIN_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'joined',
    defaultDirection: 'desc',
    sortOptions: SITE_DOMAIN_SORT_KEYS,
  });

  const [kicking, setKicking] = useState<AdminSiteDomainItem | null>(null);
  const [resetVersion, setResetVersion] = useState(0);

  const sortKey: SiteDomainSortKey = SITE_DOMAIN_SORT_KEYS.includes(urlState.sort as SiteDomainSortKey)
    ? (urlState.sort as SiteDomainSortKey)
    : 'joined';

  const list = useQuery({
    queryKey: [
      ...queryKeys.admin.siteDomainsRoot,
      accountScope,
      urlState.filters.origin,
      urlState.filters.status,
      urlState.filters.mx,
      urlState.filters.health,
      urlState.search,
      urlState.createdFrom,
      urlState.createdBefore,
      sortKey,
      urlState.direction,
      urlState.page,
      urlState.pageSize,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(urlState.page),
        per_page: String(urlState.pageSize),
        sort: sortKey,
        direction: urlState.direction,
      });
      if (urlState.filters.origin !== 'all') params.set('origin', urlState.filters.origin);
      if (urlState.filters.status !== 'all') params.set('status', urlState.filters.status);
      if (urlState.filters.mx !== 'all') params.set('mx', urlState.filters.mx);
      if (urlState.filters.health !== 'all') params.set('health', urlState.filters.health);
      if (urlState.search.trim()) params.set('q', urlState.search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return listAdminSiteDomains(params, { signal });
    },
  });

  useEffect(() => {
    if (list.isFetching || list.isError || !list.data) return;
    const lastValidPage = Math.max(1, list.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [list.data, list.isError, list.isFetching, urlState]);

  const kick = useMutation({
    mutationFn: (id: number) => kickAdminSiteDomain(id),
    onSuccess: () => {
      toast.success(zh ? '已移出公共供应池' : 'Removed from public supply');
      setKicking(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.siteDomainsRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  const columns = useMemo<DataTableColumn[]>(
    () => [
      { key: 'domain', header: text.domains.domain, minWidth: '10rem', hideable: false, sortable: true },
      { key: 'origin', header: text.adminSiteDomains.colOrigin, width: '6rem' },
      { key: 'owner', header: text.adminSiteDomains.owner, minWidth: '9.5rem' },
      { key: 'mx', header: text.adminSiteDomains.mx, align: 'center', width: '4.5rem' },
      { key: 'health', header: text.adminSiteDomains.health, width: '6rem' },
      { key: 'wildcard', header: text.adminSiteDomains.wildcard, align: 'center', width: '4.8rem' },
      { key: 'mailboxes', header: text.adminSiteDomains.mailboxes, align: 'right', width: '4.5rem', sortable: true },
      { key: 'messages', header: text.adminSiteDomains.messages, align: 'right', width: '4.5rem' },
      { key: 'joined', header: text.adminSiteDomains.joined, width: '6.5rem', sortable: true },
      { key: 'stage', header: text.adminSiteDomains.stage, width: '5.5rem' },
      { key: 'actions', role: 'actions', header: text.domains.actions, align: 'right', width: '5.5rem', hideable: false },
    ],
    [text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-site-domains',
    mode: 'admin',
    userId: user?.id ?? null,
    columns,
    defaultDensity: 'compact',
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

  const items = list.data?.items ?? [];
  const rows: DataTableRow[] = items.map((row) => ({
    key: row.id,
    cells: [
      <span key="domain" className="font-medium">
        {row.domain}
      </span>,
      <span key="origin" className="mail-inline-chip">
        {row.origin === 'site' ? text.adminSiteDomains.originSite : text.adminSiteDomains.originUser}
      </span>,
      row.owner_email || (row.owner_id ? `#${row.owner_id}` : '—'),
      <span key="mx" className={`status-pill ${row.mx_verified ? 'status-ok' : 'status-bad'}`}>
        {row.mx_verified ? text.common.yes : text.common.no}
      </span>,
      <span key="health">
        {row.pool_membership === 'suspended' ? (
          <span className="status-pill status-warn">{zh ? '暂停供应' : 'Supply paused'}</span>
        ) : (
          healthBadge(row.health)
        )}
      </span>,
      <span key="wildcard" className={`status-pill ${row.wildcard_enabled ? 'status-ok' : ''}`}>
        {row.wildcard_enabled ? text.common.yes : text.common.no}
      </span>,
      <span key="mailboxes" className="tabular-nums">
        {row.mailbox_count}
      </span>,
      <span key="messages" className="tabular-nums">
        {row.message_count}
      </span>,
      row.donated_at ? relativeTime(row.donated_at) : row.created_at ? relativeTime(row.created_at) : '—',
      <span key="stage">{stageLabel(row.stage)}</span>,
      <button key="kick" className="btn-ghost" type="button" onClick={() => setKicking(row)}>
        {zh ? '移出' : 'Remove'}
      </button>,
    ],
  }));

  const summary = list.data?.summary;
  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: zh ? '总计' : 'Total', value: summary?.total ?? null, tone: 'neutral' },
      { key: 'in_pool', label: zh ? '正常供应' : 'In pool', value: summary?.in_pool ?? null, tone: 'good' },
      { key: 'suspended', label: zh ? '暂停供应' : 'Paused', value: summary?.suspended ?? null, tone: 'warn' },
      { key: 'site_origin', label: text.adminSiteDomains.originSite, value: summary?.site_origin ?? null, tone: 'primary' },
      { key: 'user_origin', label: text.adminSiteDomains.originUser, value: summary?.user_origin ?? null, tone: 'neutral' },
      { key: 'mx_verified', label: zh ? 'MX 正常' : 'MX OK', value: summary?.mx_verified ?? null, tone: 'good' },
      { key: 'unhealthy', label: zh ? '健康异常' : 'Unhealthy', value: summary?.unhealthy ?? null, tone: 'bad' },
    ],
    [summary, text.adminSiteDomains.originSite, text.adminSiteDomains.originUser, zh]
  );

  const hasActiveFilter =
    Boolean(urlState.search.trim()) ||
    urlState.filters.origin !== 'all' ||
    urlState.filters.status !== 'all' ||
    urlState.filters.mx !== 'all' ||
    urlState.filters.health !== 'all' ||
    Boolean(urlState.timeRange);

  const handleReset = () => {
    urlState.resetAll();
    setResetVersion((v) => v + 1);
  };

  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const handleSortChange = (next: DataTableSortState) => {
    const mapped = COLUMN_KEY_TO_SORT_KEY[next.key];
    if (!mapped) return;
    urlState.setSort(mapped, next.direction, { resetPage: true });
  };

  return (
    <AdminPageFrame title={text.page['admin-site-domains']}>
      <div className="admin-ledger-stack">
        <DataWorkbenchToolbar
          ariaLabel={text.page['admin-site-domains']}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={urlState.timeRange}
              onChange={(range) => urlState.setTimeRange(range)}
              ariaLabel={zh ? '按入池/创建时间筛选' : 'Filter by join/creation time'}
            />
          }
          search={{
            value: urlState.search,
            onSubmit: (next) => urlState.setSearch(next),
            resetVersion,
            placeholder: zh ? '搜索域名、用户 ID 或邮箱…' : 'Search domain, user ID, or email…',
            ariaLabel: text.adminSiteDomains.search,
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${urlState.filters.origin !== 'all' ? ' is-active' : ''}`}
                value={urlState.filters.origin}
                options={[
                  { value: 'all', label: text.adminSiteDomains.originAll },
                  { value: 'site', label: text.adminSiteDomains.originSite },
                  { value: 'user', label: text.adminSiteDomains.originUser },
                ]}
                onChange={(value) => urlState.setFilter('origin', value as OriginFilter)}
                ariaLabel={text.adminSiteDomains.colOrigin}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${urlState.filters.status !== 'all' ? ' is-active' : ''}`}
                value={urlState.filters.status}
                options={[
                  { value: 'all', label: zh ? '全部池状态' : 'All pool states' },
                  { value: 'in', label: zh ? '正常供应' : 'In pool' },
                  { value: 'suspended', label: zh ? '暂停供应' : 'Paused' },
                ]}
                onChange={(value) => urlState.setFilter('status', value as PoolStatusFilter)}
                ariaLabel={zh ? '域池状态' : 'Pool status'}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${urlState.filters.mx !== 'all' ? ' is-active' : ''}`}
                value={urlState.filters.mx}
                options={[
                  { value: 'all', label: zh ? '全部 MX 状态' : 'All MX' },
                  { value: 'verified', label: zh ? 'MX 已验证' : 'MX verified' },
                  { value: 'propagating', label: zh ? 'MX 生效中' : 'MX propagating' },
                  { value: 'missing', label: zh ? '缺少 MX' : 'MX missing' },
                  { value: 'misconfigured', label: zh ? 'MX 指向异常' : 'MX misconfigured' },
                ]}
                onChange={(value) => urlState.setFilter('mx', value as MxFilter)}
                ariaLabel="MX"
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${urlState.filters.health !== 'all' ? ' is-active' : ''}`}
                value={urlState.filters.health}
                options={[
                  { value: 'all', label: zh ? '全部健康度' : 'All health' },
                  { value: 'healthy', label: text.adminSiteDomains.healthHealthy },
                  { value: 'unhealthy', label: text.adminSiteDomains.healthFailed },
                  { value: 'paused', label: zh ? '暂停供应' : 'Supply paused' },
                ]}
                onChange={(value) => urlState.setFilter('health', value as HealthFilter)}
                ariaLabel={text.adminSiteDomains.health}
              />
            </>
          }
          hasActiveFilters={hasActiveFilter}
          onReset={handleReset}
          primaryAction={
            <Button
              variant="primary"
              size="sm"
              data-domain-onboard-cta="true"
              trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
              onClick={() => navigatePath('/app/domains')}
            >
              {zh ? '前往我的域名接入' : 'Connect in My Domains'}
            </Button>
          }
          stats={statsItems}
          statsAriaLabel={zh ? '公开域池统计摘要' : 'Public domain pool summary'}
          statsUnavailable={list.isError}
          statsExtra={items.length > 0 ? <InfoTip wide text={kickHint} /> : null}
          refreshing={list.isFetching && !list.isLoading}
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
          onRefresh={() => void list.refetch()}
          refreshDisabled={list.isFetching}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.page['admin-site-domains']}
            density={viewPrefs.density}
            emptyLabel={hasActiveFilter ? (zh ? '没有匹配的公开域池记录' : 'No matching pool domains') : text.adminSiteDomains.empty}
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyIcon={hasActiveFilter ? <SearchX size={18} strokeWidth={1.65} /> : <Globe2 size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveFilter
                ? zh
                  ? '当前筛选条件下暂无匹配域名，可调整条件或重置查看全部。'
                  : 'No domains match the current filters. Adjust or reset to view all.'
                : zh
                  ? '当前公共供应池尚无可用域名。请先在「我的域名」完成接入并验证解析，再决定是否加入公开域池。'
                  : 'No domains are in the public supply pool yet. Connect and verify a domain in My Domains first.'
            }
            emptyAction={
              hasActiveFilter ? (
                <button className="btn-ghost" type="button" onClick={handleReset}>
                  {workbenchCopy.resetAll}
                </button>
              ) : undefined
            }
            loading={list.isLoading}
            refreshing={list.isFetching && !list.isLoading}
            loadingLabel={text.common.loading}
            error={list.isError}
            errorLabel={queryErrorMessage(list.error, text.common.loadFailed)}
            retryLabel={text.common.retry}
            onRetry={() => void list.refetch()}
            retryPending={list.isFetching}
            columns={columns}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            sortState={tableSortState}
            onSortChange={handleSortChange}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={rows}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={list.data?.page || urlState.page}
            totalPages={list.data?.total_pages || 1}
            totalItems={list.data?.total}
            onPageChange={urlState.setPage}
            rowsPerPage={urlState.pageSize}
            rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>

      <ConfirmModal
        open={kicking != null}
        title={zh ? '从公共供应池移出域名？' : 'Remove domain from public supply?'}
        description={kicking ? `${kicking.domain} · ${kickHint}` : ''}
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
