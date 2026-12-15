import { useQuery } from '@tanstack/react-query';
import { useContext, useEffect, useMemo, useState } from 'react';
import { RefreshCw, ScrollText, Search, SearchX } from 'lucide-react';
import { api } from '../../../api';
import { ConsoleHubContext } from '../../../components/layout/ConsoleHubContext';
import type { AuditLog, AuditLogPage } from '../../../types';
import { relativeTime } from '../../../lib/display';
import { currentText, useText } from '../../../locales';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { DataTable, DataTableToolbar, DataTableViewOptions, PaginationControls, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { SeverityPill } from '../components/SeverityPill';
import { queryErrorMessage } from '../utils/adminFormatting';

type AuditLogFilters = {
  category: string;
  severity: string;
  action: string;
  targetType: string;
};

const auditActionOptions = [
  'api_key.reveal',
  'api_key.delete',
  'api_key.create',
  'api_key.patch',
  'user.delete',
  'user.patch',
  'user.create',
  'user.plan_assign',
  'user.profile.patch',
  'user.onboarding.patch',
  'domain.delete',
  'domain.patch',
  'domain.request',
  'domain.donate',
  'domain.kick',
  'domain.leave_pool',
  'oauth_provider.patch',
  'login_settings.patch',
  'login_settings.test_email',
  'quota_settings.patch',
  'mail_planes.patch',
  'billing_settings.patch',
  'billing.checkout',
  'billing.checkout_superseded',
  'billing.manual_claim',
  'billing.order_approve',
  'billing.order_paid',
  'billing.plan_create',
  'billing.plan_patch',
  'cdk.create',
  'cdk.redeem',
  'cdk.void',
  'feedback.create',
  'feedback.reply',
  'feedback.close',
  'announcement.create',
  'announcement.delete',
  'passkey.register',
  'passkey.login',
  'passkey.delete',
  'remote.export',
  'remote.auto_auth',
  'remote_inventory.import',
  'remote_inventory.assign',
  'remote_inventory.release',
  'remote_inventory.return',
  'remote_inventory.revoke',
  'remote_pool.create',
  'share_link.delete',
  'share_link.revoke',
  'mailbox.create',
  'mailbox.reuse',
  'mailbox.delete',
  'mailbox.batch_create',
  'oauth.login',
  'oauth.bind',
  'oauth.unbind',
  'domain_check_settings.patch',
  'api_interface_settings.patch',
  'domain_check_run.create'
] as const;

const AUDIT_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const AUDIT_CATEGORY_OPTIONS = ['security', 'activity', 'system', 'all'] as const;
const AUDIT_SEVERITY_OPTIONS = ['all', 'critical', 'warning', 'info'] as const;
const AUDIT_TARGET_OPTIONS = ['all', 'user', 'domain', 'api_key', 'mailbox', 'oauth_provider'] as const;

export function AdminAuditPage() {
  const text = useText();
  return (
    <AdminPageFrame title={text.page['admin-audit']}>
      <AdminAuditLog />
    </AdminPageFrame>
  );
}

export function AdminAuditLog() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const inHub = useContext(ConsoleHubContext);
  const {
    page: auditPage,
    setPage: setAuditPage,
    pageSize: auditPerPage,
    setPageSize: setAuditPerPage,
    search: auditSearch,
    setSearch: setAuditSearch,
    filters: auditFilters,
    setFilters: setAuditFilters,
    setFilter: setAuditFilter
  } = useTableUrlState<AuditLogFilters>({
    defaultPageSize: 20,
    defaultSearch: '',
    defaultFilters: defaultAuditFilters(),
    filterOptions: {
      category: AUDIT_CATEGORY_OPTIONS,
      severity: AUDIT_SEVERITY_OPTIONS,
      action: ['all', ...auditActionOptions],
      targetType: AUDIT_TARGET_OPTIONS
    },
    filterParams: {
      targetType: 'target_type'
    },
    pageSizeOptions: AUDIT_PAGE_SIZE_OPTIONS
  });
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const auditDefaults = defaultAuditFilters();
  const hasActiveAuditFilters =
    auditFilters.category !== auditDefaults.category ||
    auditFilters.severity !== auditDefaults.severity ||
    auditFilters.action !== auditDefaults.action ||
    auditFilters.targetType !== auditDefaults.targetType;
  const hasActiveAuditQuery = Boolean(auditSearch.trim()) || hasActiveAuditFilters;
  const [pendingFilterReset, setPendingFilterReset] = useState(false);

  // useTableUrlState 的 setSearch / setFilters 各自基于当前渲染闭包写回全量状态，双条件同时清空需分步提交
  useEffect(() => {
    if (!pendingFilterReset) return;
    setPendingFilterReset(false);
    setAuditFilters(defaultAuditFilters(), 'replace');
  }, [pendingFilterReset, setAuditFilters]);

  const resetAuditQuery = () => {
    const hasSearch = Boolean(auditSearch.trim());
    if (hasSearch && hasActiveAuditFilters) {
      setAuditSearch('', 'replace');
      setPendingFilterReset(true);
    } else if (hasSearch) {
      setAuditSearch('', 'replace');
    } else if (hasActiveAuditFilters) {
      setAuditFilters(defaultAuditFilters(), 'replace');
    }
  };

  const auditLogs = useQuery({
    queryKey: queryKeys.admin.auditLogs(auditFilters, auditSearch, auditPage, auditPerPage),
    queryFn: () => api<AuditLogPage>(`/api/admin/audit-logs?${buildAuditLogQuery(auditFilters, auditSearch, auditPage, auditPerPage)}`),
    retry: false,
    staleTime: 30_000
  });
  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'created-at', header: text.admin.auditLogs.colTime, width: '8rem', mobileSubtitle: true },
    { key: 'event', header: text.admin.auditLogs.colEvent, minWidth: '18rem', hideable: false, mobileTitle: true },
    { key: 'severity', header: text.admin.auditLogs.colSeverity, align: 'center', width: '8rem', mobileBadge: true },
    { key: 'actor', header: text.admin.auditLogs.colActor, minWidth: '9rem', mobilePriority: 1 },
    { key: 'target', header: text.admin.auditLogs.colTarget, minWidth: '12rem', mobilePriority: 2 }
  ], [text]);

  const refreshButton = (
    <button
      className="btn-secondary"
      type="button"
      onClick={() => auditLogs.refetch()}
      disabled={auditLogs.isFetching}
    >
      <RefreshCw size={14} className={auditLogs.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
      {text.common.refresh}
    </button>
  );
  const viewOptions = (
    <DataTableViewOptions
      columns={columns}
      hiddenColumnKeys={hiddenColumnKeys}
      onHiddenColumnKeysChange={setHiddenColumnKeys}
      label={text.common.view}
      menuLabel={text.common.toggleColumns}
      resetLabel={text.common.reset}
      emptyLabel={text.common.noToggleColumns}
    />
  );

  return (
    <section className="panel admin-table-panel" id="admin-audit-logs">
      {/* Hub 模式下页签与 AdminPageFrame 已呈现标题和说明，改为单层工具栏并入视图与刷新操作。 */}
      {inHub ? (
        <DataTableToolbar
          className="admin-domain-health-toolbar"
          search={(
            <label className="admin-domain-health-search" aria-label={text.admin.auditLogs.search}>
              <Search size={15} aria-hidden="true" />
              <input
                value={auditSearch}
                onChange={(event) => setAuditSearch(event.target.value, 'replace')}
                placeholder={text.admin.auditLogs.searchPlaceholder}
              />
            </label>
          )}
          filters={(
            <div className="admin-domain-health-filters">
              <SelectDropdown
                size="sm"
                value={auditFilters.category}
                ariaLabel={text.admin.auditLogs.filterCategory}
                onChange={(value) => setAuditFilter('category', value)}
                options={[
                  { value: 'security', label: text.admin.auditLogs.categorySecurity },
                  { value: 'activity', label: text.admin.auditLogs.categoryActivity },
                  { value: 'system', label: text.admin.auditLogs.categorySystem },
                  { value: 'all', label: `${text.admin.auditLogs.filterCategory}: ${text.admin.auditLogs.all}` }
                ]}
              />
              <SelectDropdown
                size="sm"
                value={auditFilters.severity}
                ariaLabel={text.admin.auditLogs.filterSeverity}
                onChange={(value) => setAuditFilter('severity', value)}
                options={[
                  { value: 'all', label: `${text.admin.auditLogs.filterSeverity}: ${text.admin.auditLogs.all}` },
                  { value: 'critical', label: text.admin.auditLogs.severityCritical },
                  { value: 'warning', label: text.admin.auditLogs.severityWarning },
                  { value: 'info', label: text.admin.auditLogs.severityInfo }
                ]}
              />
              <SelectDropdown
                size="sm"
                value={auditFilters.action}
                ariaLabel={text.admin.auditLogs.filterAction}
                onChange={(value) => setAuditFilter('action', value)}
                options={[
                  { value: 'all', label: `${text.admin.auditLogs.filterAction}: ${text.admin.auditLogs.all}` },
                  ...auditActionOptions.map((action) => ({ value: action, label: auditActionLabel(action) }))
                ]}
              />
              <SelectDropdown
                size="sm"
                value={auditFilters.targetType}
                ariaLabel={text.admin.auditLogs.filterTarget}
                onChange={(value) => setAuditFilter('targetType', value)}
                options={[
                  { value: 'all', label: `${text.admin.auditLogs.filterTarget}: ${text.admin.auditLogs.all}` },
                  { value: 'user', label: text.admin.auditLogs.targetUser },
                  { value: 'domain', label: text.admin.auditLogs.targetDomain },
                  { value: 'api_key', label: text.admin.auditLogs.targetAPIKey },
                  { value: 'mailbox', label: text.admin.auditLogs.targetMailbox },
                  { value: 'oauth_provider', label: text.admin.auditLogs.targetOAuth }
                ]}
              />
            </div>
          )}
          viewOptions={viewOptions}
          actions={refreshButton}
        />
      ) : (
        <>
          <div className="panel-header admin-panel-header">
            <div>
              <h2>{text.admin.auditLogs.title}</h2>
            </div>
            <div className="table-actions">
              {refreshButton}
              {viewOptions}
            </div>
          </div>
          <div className="admin-audit-filters">
            <label className="admin-audit-search">
              <span>{text.admin.auditLogs.search}</span>
              <div className="admin-audit-search-box">
                <Search size={15} aria-hidden="true" />
                <input
                  value={auditSearch}
                  onChange={(event) => setAuditSearch(event.target.value, 'replace')}
                  placeholder={text.admin.auditLogs.searchPlaceholder}
                />
              </div>
            </label>
            <label>
              <span>{text.admin.auditLogs.filterCategory}</span>
              <SelectDropdown
                className="form-select-dropdown"
                size="sm"
                value={auditFilters.category}
                ariaLabel={text.admin.auditLogs.filterCategory}
                onChange={(value) => setAuditFilter('category', value)}
                options={[
                  { value: 'security', label: text.admin.auditLogs.categorySecurity },
                  { value: 'activity', label: text.admin.auditLogs.categoryActivity },
                  { value: 'system', label: text.admin.auditLogs.categorySystem },
                  { value: 'all', label: text.admin.auditLogs.all }
                ]}
              />
            </label>
            <label>
              <span>{text.admin.auditLogs.filterSeverity}</span>
              <SelectDropdown
                className="form-select-dropdown"
                size="sm"
                value={auditFilters.severity}
                ariaLabel={text.admin.auditLogs.filterSeverity}
                onChange={(value) => setAuditFilter('severity', value)}
                options={[
                  { value: 'all', label: text.admin.auditLogs.all },
                  { value: 'critical', label: text.admin.auditLogs.severityCritical },
                  { value: 'warning', label: text.admin.auditLogs.severityWarning },
                  { value: 'info', label: text.admin.auditLogs.severityInfo }
                ]}
              />
            </label>
            <label>
              <span>{text.admin.auditLogs.filterAction}</span>
              <SelectDropdown
                className="form-select-dropdown"
                size="sm"
                value={auditFilters.action}
                ariaLabel={text.admin.auditLogs.filterAction}
                onChange={(value) => setAuditFilter('action', value)}
                options={[
                  { value: 'all', label: text.admin.auditLogs.all },
                  ...auditActionOptions.map((action) => ({ value: action, label: auditActionLabel(action) }))
                ]}
              />
            </label>
            <label>
              <span>{text.admin.auditLogs.filterTarget}</span>
              <SelectDropdown
                className="form-select-dropdown"
                size="sm"
                value={auditFilters.targetType}
                ariaLabel={text.admin.auditLogs.filterTarget}
                onChange={(value) => setAuditFilter('targetType', value)}
                options={[
                  { value: 'all', label: text.admin.auditLogs.all },
                  { value: 'user', label: text.admin.auditLogs.targetUser },
                  { value: 'domain', label: text.admin.auditLogs.targetDomain },
                  { value: 'api_key', label: text.admin.auditLogs.targetAPIKey },
                  { value: 'mailbox', label: text.admin.auditLogs.targetMailbox },
                  { value: 'oauth_provider', label: text.admin.auditLogs.targetOAuth }
                ]}
              />
            </label>
          </div>
        </>
      )}
      <DataTable
        ariaLabel={text.admin.auditLogs.title}
        emptyLabel={text.admin.auditLogs.empty}
        emptyTone={hasActiveAuditQuery ? 'neutral' : 'accent'}
        emptyIcon={hasActiveAuditQuery ? <SearchX size={18} strokeWidth={1.65} /> : <ScrollText size={18} strokeWidth={1.65} />}
        emptyDescription={
          hasActiveAuditQuery
            ? (isZh ? '当前搜索或筛选条件下没有匹配的审计日志。' : 'No audit logs match the current search or filters.')
            : text.admin.auditLogs.desc
        }
        emptyAction={
          hasActiveAuditQuery ? (
            <button className="btn-ghost" type="button" onClick={resetAuditQuery}>
              {text.common.reset}
            </button>
          ) : undefined
        }
        loading={auditLogs.isLoading}
        loadingLabel={text.common.loading}
        error={auditLogs.isError}
        errorLabel={queryErrorMessage(auditLogs.error, text.admin.auditLogs.empty)}
        retryLabel={text.common.retry}
        onRetry={() => auditLogs.refetch()}
        retryPending={auditLogs.isFetching}
        columns={columns}
        hiddenColumnKeys={hiddenColumnKeys}
        onHiddenColumnKeysChange={setHiddenColumnKeys}
        hiddenLabel={text.common.noColumnsSelected}
        showAllColumnsLabel={text.common.showAllColumns}
        rows={(auditLogs.data?.items || []).map((log) => ({
          key: log.id,
          cells: [
            relativeTime(log.created_at),
            <div className="admin-audit-event">
              <b>{auditActionLabel(log.action)}</b>
              <small>
                {auditCategoryLabel(log.category)}
                {auditMetadataLabel(log.action, log.metadata) ? ` / ${auditMetadataLabel(log.action, log.metadata)}` : ''}
              </small>
            </div>,
            <SeverityPill severity={auditSeverityLevel(log.severity)}>{auditSeverityLabel(log.severity)}</SeverityPill>,
            log.actor || '-',
            <span className="admin-log-target" title={log.target || undefined}>{log.target || '-'}</span>
          ]
        }))}
      />
      <div className="admin-audit-pagination">
        <PaginationControls
          page={auditLogs.data?.page || auditPage}
          totalPages={auditLogs.data?.total_pages || 1}
          totalItems={auditLogs.data?.total}
          onPageChange={setAuditPage}
          rowsPerPage={auditPerPage}
          rowsPerPageOptions={[...AUDIT_PAGE_SIZE_OPTIONS]}
          onRowsPerPageChange={setAuditPerPage}
          rowsPerPageLabel={text.common.rowsPerPage}
        />
      </div>
    </section>
  );
}

function defaultAuditFilters(): AuditLogFilters {
  return {
    category: 'security',
    severity: 'all',
    action: 'all',
    targetType: 'all'
  };
}

function buildAuditLogQuery(filters: AuditLogFilters, search: string, page: number, perPage: number) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage)
  });
  if (filters.category !== 'all') params.set('category', filters.category);
  if (filters.severity !== 'all') params.set('severity', filters.severity);
  if (filters.action !== 'all') params.set('action', filters.action);
  if (filters.targetType !== 'all') params.set('target_type', filters.targetType);
  if (search.trim()) params.set('q', search.trim());
  return params.toString();
}

export function auditActionLabel(action: string) {
  const text = currentText().admin.auditLogs;
  return text.actions[action] || text.unknownAction;
}

export function auditMetadataLabel(action: string, metadata?: string) {
  const raw = metadata?.trim();
  if (!raw) return '';
  if (action.startsWith('billing.') || action.startsWith('cdk.') || action === 'user.plan_assign') {
    return currentText().admin.auditLogs.metadataHidden;
  }
  return '';
}

function auditCategoryLabel(category: AuditLog['category']) {
  const text = currentText().admin.auditLogs;
  const labels: Record<string, string> = {
    security: text.categorySecurity,
    activity: text.categoryActivity,
    system: text.categorySystem
  };
  return labels[category] || category;
}

function auditSeverityLabel(severity: AuditLog['severity']) {
  const text = currentText().admin.auditLogs;
  const labels: Record<string, string> = {
    critical: text.severityCritical,
    warning: text.severityWarning,
    info: text.severityInfo
  };
  return labels[severity] || severity;
}

function auditSeverityLevel(severity: AuditLog['severity']): 'ok' | 'warning' | 'critical' {
  if (severity === 'critical') return 'critical';
  if (severity === 'warning') return 'warning';
  return 'ok';
}
