import { useQueryClient } from '@tanstack/react-query';
import { Globe2, Loader2, RefreshCw, Search, SearchX, ShieldAlert, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useText } from '../../../locales';
import { formatDomainExpiry } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { ConfirmModal, DataTable, DataTableViewOptions, IconButton, InfoTip, PaginationControls, SegmentedTabs, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn } from '../../../components/shared';
import type { AdminDomainHealth } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import { SeverityPill } from '../components/SeverityPill';
import {
  domainIssueLabel,
  queryErrorMessage
} from '../utils/adminFormatting';
import {
  useAdminDomainHealthQuery,
  useAdminStatsQuery,
  useDeleteAdminDomainMutation,
  useRecheckDomainMutation,
  useUpdateDomainModeMutation
} from '../hooks/useAdminQueries';
import {
  DEFAULT_DOMAIN_HEALTH_FILTERS,
  DOMAIN_HEALTH_MODE_OPTIONS,
  DOMAIN_HEALTH_MX_OPTIONS,
  DOMAIN_HEALTH_PAGE_SIZE_OPTIONS,
  DOMAIN_HEALTH_SEVERITY_OPTIONS,
  DOMAIN_HEALTH_STATUS_OPTIONS,
  type DomainHealthFilters
} from '../services/adminService';

export function AdminDomainsPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const queryClient = useQueryClient();
  const feedbackOriginRef = useRef<HTMLElement | null>(null);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [modeTarget, setModeTarget] = useState<{ domain: AdminDomainHealth; mode: AdminDomainHealth['mode'] } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminDomainHealth | null>(null);
  const domainHealthUrlState = useTableUrlState<DomainHealthFilters>({
    defaultPageSize: 20,
    defaultSearch: '',
    defaultFilters: DEFAULT_DOMAIN_HEALTH_FILTERS,
    pageParam: 'healthPage',
    pageSizeParam: 'healthPageSize',
    searchParam: 'domainSearch',
    filterParams: {
      mode: 'domainMode',
      status: 'domainStatus',
      mx: 'domainMx',
      severity: 'domainSeverity'
    },
    filterOptions: {
      mode: DOMAIN_HEALTH_MODE_OPTIONS,
      status: DOMAIN_HEALTH_STATUS_OPTIONS,
      mx: DOMAIN_HEALTH_MX_OPTIONS,
      severity: DOMAIN_HEALTH_SEVERITY_OPTIONS
    },
    pageSizeOptions: DOMAIN_HEALTH_PAGE_SIZE_OPTIONS
  });
  const stats = useAdminStatsQuery();
  const domainHealth = useAdminDomainHealthQuery(
    domainHealthUrlState.filters,
    domainHealthUrlState.search,
    domainHealthUrlState.page,
    domainHealthUrlState.pageSize
  );

  const invalidateDomainAdminQueries = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    queryClient.invalidateQueries({ queryKey: queryKeys.domains.all });
    queryClient.invalidateQueries({ queryKey: queryKeys.domains.available });
    queryClient.invalidateQueries({ queryKey: queryKeys.userOnboarding });
  };

  const recheckDomain = useRecheckDomainMutation({
    onSuccess: () => {
      invalidateDomainAdminQueries();
      notifySuccess(text.admin.domainHealth.recheckDone, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });

  const updateDomainMode = useUpdateDomainModeMutation({
    onSuccess: (_, variables) => {
      invalidateDomainAdminQueries();
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      setModeTarget(null);
      const message = variables.mode === 'private'
        ? text.admin.domainHealth.makePrivateDone
        : text.admin.domainHealth.makePublicDone;
      notifySuccess(message, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });

  const deleteDomain = useDeleteAdminDomainMutation({
    onSuccess: () => {
      invalidateDomainAdminQueries();
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      setDeleteTarget(null);
      notifySuccess(text.admin.domainHealth.deleteDone, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });

  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'domain', header: text.admin.domainHealth.colDomain, minWidth: '11.5rem', hideable: false, mobileTitle: true },
    { key: 'owner', header: text.admin.domainHealth.colOwner, minWidth: '9.5rem', mobileSubtitle: true },
    { key: 'status', header: text.admin.domainHealth.colStatus, align: 'center', width: '6rem', mobileBadge: true },
    { key: 'mode', header: text.admin.domainHealth.colMode, width: '8.2rem', mobilePriority: 1 },
    { key: 'expires', header: text.admin.domainHealth.colExpires, width: '6.8rem', mobilePriority: 3 },
    { key: 'mailboxes', header: text.admin.domainHealth.colMailboxes, align: 'right', width: '4.5rem', mobilePriority: 2 },
    { key: 'messages', header: text.admin.domainHealth.colMessages, align: 'right', width: '4.5rem', mobilePriority: 2 },
    { key: 'actions', role: 'actions', header: text.admin.domainHealth.colActions, align: 'right', minWidth: '11rem', hideable: false }
  ], [text]);

  const healthPage = domainHealth.data;
  const healthItems = healthPage?.items || [];
  const resultCount = text.admin.domainHealth.resultCount
    .replace('{shown}', String(healthItems.length))
    .replace('{total}', String(healthPage?.total ?? 0));
  const failedDomainsCount = stats.data?.failed_domains ?? 0;
  const staleDomainsCount = stats.data?.stale_domains ?? 0;
  const healthDesc = text.admin.domainHealth.desc
    .replace('{failed}', String(failedDomainsCount))
    .replace('{stale}', String(staleDomainsCount));
  const isZh = language === 'zh-CN';
  const recheckingDomainId = recheckDomain.isPending ? recheckDomain.variables?.id : null;
  const changingModeDomainId = updateDomainMode.isPending ? updateDomainMode.variables?.domain.id : null;
  const deletingDomainId = deleteDomain.isPending ? deleteDomain.variables?.id : null;
  const isRefreshing = stats.isFetching || domainHealth.isFetching;
  const { setFilters: setDomainFilters } = domainHealthUrlState;
  const hasActiveDomainFilters =
    domainHealthUrlState.filters.mode !== DEFAULT_DOMAIN_HEALTH_FILTERS.mode ||
    domainHealthUrlState.filters.status !== DEFAULT_DOMAIN_HEALTH_FILTERS.status ||
    domainHealthUrlState.filters.mx !== DEFAULT_DOMAIN_HEALTH_FILTERS.mx ||
    domainHealthUrlState.filters.severity !== DEFAULT_DOMAIN_HEALTH_FILTERS.severity;
  const hasActiveDomainQuery = Boolean(domainHealthUrlState.search.trim()) || hasActiveDomainFilters;
  const [pendingFilterReset, setPendingFilterReset] = useState(false);

  // useTableUrlState 的 setSearch / setFilters 各自基于当前渲染闭包写回全量状态，双条件同时清空需分步提交
  useEffect(() => {
    if (!pendingFilterReset) return;
    setPendingFilterReset(false);
    setDomainFilters(DEFAULT_DOMAIN_HEALTH_FILTERS, 'replace');
  }, [pendingFilterReset, setDomainFilters]);

  const resetDomainQuery = () => {
    const hasSearch = Boolean(domainHealthUrlState.search.trim());
    if (hasSearch && hasActiveDomainFilters) {
      domainHealthUrlState.setSearch('', 'replace');
      setPendingFilterReset(true);
    } else if (hasSearch) {
      domainHealthUrlState.setSearch('', 'replace');
    } else if (hasActiveDomainFilters) {
      setDomainFilters(DEFAULT_DOMAIN_HEALTH_FILTERS, 'replace');
    }
  };

  const refreshDomains = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
  };

  return (
    <AdminPageFrame title={text.page['admin-domains']}>
      <div className="admin-ledger-stack" id="admin-domain-health">
        <div className="console-list-toolbar" role="toolbar" aria-label={text.admin.domainHealth.title}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <label className="table-toolbar-search console-list-toolbar-search" aria-label={text.admin.domainHealth.search}>
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={domainHealthUrlState.search}
                  onChange={(event) => domainHealthUrlState.setSearch(event.target.value, 'replace')}
                  placeholder={text.admin.domainHealth.searchPlaceholder}
                />
                {domainHealthUrlState.search ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => domainHealthUrlState.setSearch('', 'replace')}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <div className="admin-domain-health-filters">
                <SelectDropdown
                  size="sm"
                  value={domainHealthUrlState.filters.mode}
                  ariaLabel={text.admin.domainHealth.filterMode}
                  onChange={(value) => domainHealthUrlState.setFilter('mode', value)}
                  options={[
                    { value: 'all', label: text.admin.domainHealth.filterModeAll },
                    { value: 'public', label: text.domains.modePublic },
                    { value: 'private', label: text.domains.modePrivate }
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  value={domainHealthUrlState.filters.status}
                  ariaLabel={text.admin.domainHealth.filterStatus}
                  onChange={(value) => domainHealthUrlState.setFilter('status', value)}
                  options={[
                    { value: 'all', label: text.admin.domainHealth.filterStatusAll },
                    { value: 'active', label: text.domains.enabled },
                    { value: 'inactive', label: text.domains.inactive }
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  value={domainHealthUrlState.filters.mx}
                  ariaLabel={text.admin.domainHealth.filterMx}
                  onChange={(value) => domainHealthUrlState.setFilter('mx', value)}
                  options={[
                    { value: 'all', label: text.admin.domainHealth.filterMxAll },
                    { value: 'verified', label: text.admin.domainHealth.mxVerified },
                    { value: 'failed', label: text.admin.domainHealth.mxFailed },
                    { value: 'wildcard_failed', label: text.admin.domainHealth.mxWildcardFailed },
                    { value: 'unchecked', label: text.admin.domainHealth.mxUnchecked },
                    { value: 'stale', label: text.admin.domainHealth.mxStale }
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  value={domainHealthUrlState.filters.severity}
                  ariaLabel={text.admin.domainHealth.filterSeverity}
                  onChange={(value) => domainHealthUrlState.setFilter('severity', value)}
                  options={[
                    { value: 'all', label: text.admin.domainHealth.filterSeverityAll },
                    { value: 'critical', label: text.admin.domainHealth.severityCritical },
                    { value: 'warning', label: text.admin.domainHealth.severityWarning },
                    { value: 'ok', label: text.admin.domainHealth.severityOk }
                  ]}
                />
              </div>
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-utils">
                <span className="admin-toolbar-stat-chip" title={healthDesc}>
                  <span
                    className={`admin-toolbar-stat-dot ${failedDomainsCount > 0 || staleDomainsCount > 0 ? 'is-warn' : 'is-ok'}`}
                    aria-hidden="true"
                  />
                  <span>{resultCount}</span>
                </span>
                <InfoTip wide text={healthDesc} />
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
                  title={text.admin.refresh}
                  onClick={refreshDomains}
                  disabled={isRefreshing}
                  className={isRefreshing ? 'is-pending' : ''}
                >
                  <RefreshCw size={15} />
                </IconButton>
              </div>
            </div>
          </div>
        </div>

        {stats.isError && (
          <div className="admin-risk admin-risk-warning" role="alert">
            <ShieldAlert size={16} />
            <span><small>{queryErrorMessage(stats.error, text.admin.dashboard.statsError)}</small></span>
          </div>
        )}

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.domainHealth.title}
            emptyLabel={text.admin.domainHealth.empty}
            emptyTone={hasActiveDomainQuery ? 'neutral' : 'accent'}
            emptyIcon={hasActiveDomainQuery ? <SearchX size={18} strokeWidth={1.65} /> : <Globe2 size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveDomainQuery
                ? (isZh ? '当前搜索或筛选条件下没有匹配的域名，可调整条件或重置。' : 'No domains match the current search or filters. Adjust or reset to view all.')
                : healthDesc
            }
            emptyAction={
              hasActiveDomainQuery ? (
                <button className="btn-ghost" type="button" onClick={resetDomainQuery}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={domainHealth.isLoading}
            loadingLabel={text.common.loading}
            error={domainHealth.isError}
            errorLabel={queryErrorMessage(domainHealth.error, text.admin.domainHealth.empty)}
            retryLabel={text.common.retry}
            onRetry={() => domainHealth.refetch()}
            retryPending={domainHealth.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={healthItems.map((domain) => {
              const rowPending = recheckingDomainId === domain.id || changingModeDomainId === domain.id || deletingDomainId === domain.id;
              return {
                key: domain.id,
                cells: [
                  <div className="admin-domain-cell">
                    <b>{domain.domain}</b>
                    <small>{domain.last_check_message || domain.last_mx_records || '-'}</small>
                  </div>,
                  domain.owner_email || text.admin.domainHealth.ownerUnknown,
                  <SeverityPill severity={domain.severity}>{domainIssueLabel(domain.issue)}</SeverityPill>,
                  <DomainModeControl
                    domain={domain}
                    pending={changingModeDomainId === domain.id}
                    disabled={rowPending}
                    onChange={(mode, origin) => {
                      feedbackOriginRef.current = origin;
                      setModeTarget({ domain, mode });
                    }}
                  />,
                  formatDomainExpiry(domain.domain_expires_at, language),
                  String(domain.mailbox_count ?? domain.mailbox_created_count ?? 0),
                  String(domain.message_count ?? 0),
                  <div className="table-actions">
                    <button className="btn-ghost" type="button" onClick={(event) => {
                      feedbackOriginRef.current = event.currentTarget;
                      recheckDomain.mutate(domain);
                    }} disabled={rowPending} aria-label={`${text.admin.domainHealth.recheck} ${domain.domain}`}>
                      {recheckingDomainId === domain.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
                      {text.admin.domainHealth.recheck}
                    </button>
                    <button className="btn-ghost" type="button" onClick={(event) => {
                      feedbackOriginRef.current = event.currentTarget;
                      setDeleteTarget(domain);
                    }} disabled={rowPending} aria-label={`${text.admin.domainHealth.delete} ${domain.domain}`}>
                      {deletingDomainId === domain.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
                      {text.admin.domainHealth.delete}
                    </button>
                  </div>
                ]
              };
            })}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={healthPage?.page || domainHealthUrlState.page}
            totalPages={healthPage?.total_pages || 1}
            totalItems={healthPage?.total}
            onPageChange={domainHealthUrlState.setPage}
            rowsPerPage={domainHealthUrlState.pageSize}
            rowsPerPageOptions={[...DOMAIN_HEALTH_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={domainHealthUrlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>

      <ConfirmModal
        open={modeTarget !== null}
        title={modeTarget?.mode === 'private' ? text.domains.modePrivate : text.domains.modePublic}
        description={modeTarget
          ? (modeTarget.mode === 'private' ? text.admin.domainHealth.privateConfirm : text.admin.domainHealth.publicConfirm).replace('{domain}', modeTarget.domain.domain)
          : ''}
        confirmText={modeTarget?.mode === 'private' ? text.domains.modePrivate : text.domains.modePublic}
        cancelText={text.common.cancel}
        confirmLoading={updateDomainMode.isPending}
        onConfirm={() => modeTarget ? updateDomainMode.mutateAsync({ domain: modeTarget.domain, mode: modeTarget.mode }) : undefined}
        onCancel={() => {
          if (updateDomainMode.isPending) return;
          feedbackOriginRef.current = null;
          setModeTarget(null);
        }}
      />
      <ConfirmModal
        open={deleteTarget !== null}
        title={text.admin.domainHealth.delete}
        description={deleteTarget ? text.admin.domainHealth.deleteConfirm.replace('{domain}', deleteTarget.domain) : ''}
        confirmText={text.admin.domainHealth.delete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={deleteDomain.isPending}
        onConfirm={() => deleteTarget ? deleteDomain.mutateAsync(deleteTarget) : undefined}
        onCancel={() => {
          if (deleteDomain.isPending) return;
          feedbackOriginRef.current = null;
          setDeleteTarget(null);
        }}
      />
    </AdminPageFrame>
  );
}

function DomainModeControl({
  domain,
  pending,
  disabled,
  onChange
}: {
  domain: AdminDomainHealth;
  pending: boolean;
  disabled: boolean;
  onChange: (mode: AdminDomainHealth['mode'], origin: HTMLElement) => void;
}) {
  const text = useText();
  return (
    <SegmentedTabs
      variant="solid"
      size="xs"
      className="admin-domain-mode-control"
      value={domain.mode === 'public' ? 'public' : 'private'}
      ariaLabel={text.domains.mode}
      disabled={disabled}
      busy={pending}
      items={[
        { value: 'private', label: text.domains.modePrivate },
        { value: 'public', label: text.domains.modePublic }
      ]}
      onValueChange={(nextMode, origin) => {
        if (nextMode === domain.mode || !origin) return;
        onChange(nextMode, origin);
      }}
    />
  );
}
