import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, ScrollText, SearchX } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../../api';
import type { AuditLog, AuditLogPage } from '../../../types';
import { relativeTime } from '../../../lib/display';
import { currentText, useText } from '../../../locales';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableSelection } from '../../../hooks/useTableSelection';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import {
  BulkActionDock,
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
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { ExportHistoryDrawer, ExportSplitButton, useTableExport } from '../../exports';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';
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
  'user.authorization',
  'user.delete',
  'user.patch',
  'user.create',
  'user.plan_assign',
  'user.entitlement_grant',
  'user.entitlement_revoke',
  'user.profile.patch',
  'user.onboarding.patch',
  'domain.delete',
  'domain.patch',
  'domain.request',
  'domain.donate',
  'domain.kick',
  'domain.leave_pool',
  'donate.settings',
  'donate.unblock',
  'site_calendar.confirm',
  'oauth_provider.patch',
  'registration_settings.patch',
  'registration_settings.test_email',
  'login_security.patch',
  'login_settings.patch',
  'login_settings.test_email',
  'quota_settings.patch',
  'mail_planes.patch',
  'billing_rules.patch',
  'payment_settings.patch',
  'billing_settings.patch',
  'billing.checkout',
  'billing.checkout_superseded',
  'billing.manual_claim',
  'billing.order_approve',
  'billing.order_reject',
  'billing.order_compensate',
  'billing.delivery_settle',
  'billing.order_paid',
  'billing.plan_create',
  'billing.plan_patch',
  'cdk.create',
  'cdk.redeem',
  'cdk.void',
  'batch.key.create',
  'feedback.create',
  'feedback.reply',
  'feedback.close',
  'announcement.create',
  'announcement.delete',
  'passkey.register',
  'passkey.login',
  'passkey.delete',
  'remote.export',
  'remote_inventory.import',
  'remote_inventory.assign',
  'remote_inventory.release',
  'remote_inventory.return',
  'remote_inventory.revoke',
  'remote_inventory.recover_read',
  'remote_pool.create',
  'share_link.bulk_create',
  'share_link.bulk_delete',
  'share_link.reveal',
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
  'domain_check_run.create',
] as const;

const AUDIT_CATEGORY_OPTIONS = ['security', 'activity', 'system', 'all'] as const;
const AUDIT_SEVERITY_OPTIONS = ['all', 'critical', 'warning', 'info'] as const;
const AUDIT_TARGET_OPTIONS = [
  'all',
  'user',
  'domain',
  'api_key',
  'mailbox',
  'oauth_provider',
] as const;
const AUDIT_SORT_KEYS = ['created_at', 'severity', 'category', 'action', 'id'] as const;

type AuditSortKey = (typeof AUDIT_SORT_KEYS)[number];

const SORT_KEY_TO_COLUMN_KEY: Record<AuditSortKey, string> = {
  created_at: 'created-at',
  severity: 'severity',
  category: 'event',
  action: 'event',
  id: 'created-at',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, AuditSortKey> = {
  'created-at': 'created_at',
  severity: 'severity',
  event: 'action',
};

/** A24 审计日志统一导出白名单映射：metadata 载荷列与详情展开列一律映射为 null，绝不可进入导出列请求。 */
const AUDIT_EXPORT_COLUMN_MAP: Readonly<Record<string, string | null>> = {
  select: null,
  'created-at': 'created_at',
  event: 'action',
  severity: 'severity',
  actor: 'actor',
  target: 'target',
  metadata: null,
  actions: null,
};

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
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const sessionUser = useSessionUser();
  const accountScope = sessionUser?.id != null ? `u${sessionUser.id}` : 'anon';
  const [resetVersion, setResetVersion] = useState(0);

  const urlState = useTableUrlState<AuditLogFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultSearch: '',
    searchParam: 'q',
    defaultFilters: defaultAuditFilters(),
    filterOptions: {
      category: AUDIT_CATEGORY_OPTIONS,
      severity: AUDIT_SEVERITY_OPTIONS,
      action: ['all', ...auditActionOptions],
      targetType: AUDIT_TARGET_OPTIONS,
    },
    filterParams: {
      targetType: 'target_type',
    },
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: AUDIT_SORT_KEYS,
  });

  const {
    page: auditPage,
    setPage: setAuditPage,
    pageSize: auditPerPage,
    setPageSize: setAuditPerPage,
    search: auditSearch,
    setSearch: setAuditSearch,
    filters: auditFilters,
    setFilter: setAuditFilter,
    missingSearchKeyword: auditMissingSearchKeyword,
    queryScopeDegraded: auditQueryScopeDegraded,
    scopeActionsPaused: auditScopeActionsPaused,
    confirmBroadenedScope: confirmAuditBroadenedScope,
  } = urlState;

  const sortKey: AuditSortKey = AUDIT_SORT_KEYS.includes(urlState.sort as AuditSortKey)
    ? (urlState.sort as AuditSortKey)
    : 'created_at';
  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const auditDefaults = defaultAuditFilters();
  const hasActiveAuditFilters =
    auditFilters.category !== auditDefaults.category ||
    auditFilters.severity !== auditDefaults.severity ||
    auditFilters.action !== auditDefaults.action ||
    auditFilters.targetType !== auditDefaults.targetType ||
    Boolean(urlState.timeRange);
  const hasActiveAuditQuery =
    Boolean(auditSearch.trim()) ||
    hasActiveAuditFilters ||
    auditMissingSearchKeyword ||
    auditQueryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const auditLogs = useQuery({
    queryKey: [
      ...queryKeys.admin.auditLogsRoot,
      accountScope,
      auditFilters.category,
      auditFilters.severity,
      auditFilters.action,
      auditFilters.targetType,
      auditSearch.trim(),
      auditPage,
      auditPerPage,
      urlState.createdFrom,
      urlState.createdBefore,
      sortKey,
      urlState.direction,
    ],
    queryFn: ({ signal }) =>
      api<AuditLogPage>(
        `/api/admin/audit-logs?${buildAuditLogQuery(
          auditFilters,
          auditSearch,
          auditPage,
          auditPerPage,
          urlState.createdFrom,
          urlState.createdBefore,
          sortKey,
          urlState.direction
        )}`,
        { signal }
      ),
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (auditLogs.isFetching || auditLogs.isError || !auditLogs.data) return;
    const lastValidPage = Math.max(1, auditLogs.data.total_pages || 1);
    if (auditPage > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [auditLogs.data, auditLogs.isError, auditLogs.isFetching, auditPage, urlState]);

  const auditItems = useMemo(() => auditLogs.data?.items ?? [], [auditLogs.data?.items]);
  const pageItemIds = useMemo(() => auditItems.map((item) => item.id), [auditItems]);
  const selectionScopeKey = [
    accountScope,
    auditFilters.category,
    auditFilters.severity,
    auditFilters.action,
    auditFilters.targetType,
    auditSearch.trim(),
    auditPage,
    auditPerPage,
    urlState.createdFrom,
    urlState.createdBefore,
    sortKey,
    urlState.direction,
  ].join('|');

  const resolvedMatchingCount = useMemo(() => {
    if (auditLogs.isError || auditLogs.isPlaceholderData || !auditLogs.data) return null;
    return auditLogs.data.total ?? auditLogs.data.summary?.total ?? null;
  }, [auditLogs.data, auditLogs.isError, auditLogs.isPlaceholderData]);

  const handleMembersInvalidated = useCallback(
    (clearedCount: number) => {
      toast.info(
        isZh
          ? `当前页审计日志已变化，已清空 ${clearedCount} 条勾选`
          : `Current page audit logs changed — cleared ${clearedCount} selected items`
      );
    },
    [isZh]
  );

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: resolvedMatchingCount,
    scopeKey: selectionScopeKey,
    loading: auditLogs.isLoading || auditLogs.isFetching,
    error: auditLogs.isError,
    isPlaceholderData: auditLogs.isPlaceholderData,
    scopeActionsPaused: auditScopeActionsPaused,
    onMembersInvalidated: handleMembersInvalidated,
  });

  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selection.somePageSelected;
    }
  }, [selection.somePageSelected]);

  const selectionInputsDisabled =
    auditItems.length === 0 ||
    auditLogs.isLoading ||
    auditLogs.isFetching ||
    auditLogs.isPlaceholderData ||
    auditLogs.isError ||
    auditScopeActionsPaused;

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'select',
        header: (
          <input
            ref={selectAllRef}
            type="checkbox"
            checked={selection.allPageSelected}
            disabled={selectionInputsDisabled}
            aria-label={
              selection.allPageSelected
                ? workbenchCopy.deselectCurrentPage
                : workbenchCopy.selectCurrentPage
            }
            onChange={() => selection.toggleAllOnPage()}
          />
        ),
        align: 'center',
        width: '2.5rem',
        hideable: false,
        lockedOrder: true,
        mobileHidden: true,
      },
      {
        key: 'created-at',
        header: text.admin.auditLogs.colTime,
        width: '8.5rem',
        sortable: true,
        mobileSubtitle: true,
      },
      {
        key: 'event',
        header: text.admin.auditLogs.colEvent,
        minWidth: '18rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      {
        key: 'severity',
        header: text.admin.auditLogs.colSeverity,
        align: 'center',
        width: '8rem',
        sortable: true,
        mobileBadge: true,
      },
      { key: 'actor', header: text.admin.auditLogs.colActor, minWidth: '9rem', mobilePriority: 1 },
      {
        key: 'target',
        header: text.admin.auditLogs.colTarget,
        minWidth: '12rem',
        mobilePriority: 2,
      },
    ],
    [
      selection,
      selectionInputsDisabled,
      text,
      workbenchCopy.deselectCurrentPage,
      workbenchCopy.selectCurrentPage,
    ]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-audit-logs',
    mode: 'admin',
    userId: sessionUser?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'default',
  });

  const getExportFilters = useCallback(() => {
    const next: Record<string, unknown> = {};
    if (auditFilters.category !== 'all') next.category = auditFilters.category;
    if (auditFilters.severity !== 'all') next.severity = auditFilters.severity;
    if (auditFilters.action !== 'all') next.action = auditFilters.action;
    if (auditFilters.targetType !== 'all') next.target_type = auditFilters.targetType;
    if (auditSearch.trim()) next.q = auditSearch.trim();
    if (urlState.createdFrom) next.created_from = urlState.createdFrom;
    if (urlState.createdBefore) next.created_before = urlState.createdBefore;
    return next;
  }, [
    auditFilters.action,
    auditFilters.category,
    auditFilters.severity,
    auditFilters.targetType,
    auditSearch,
    urlState.createdBefore,
    urlState.createdFrom,
  ]);

  const effectivePage = auditLogs.isError ? 1 : auditLogs.data?.page || auditPage;

  const getExportQueryMeta = useCallback(
    () => ({
      page: effectivePage,
      perPage: auditPerPage,
      sort: sortKey,
      direction: urlState.direction,
    }),
    [auditPerPage, effectivePage, sortKey, urlState.direction]
  );

  const exportModel = useTableExport({
    resource: 'admin_audit_logs',
    columnOrder: viewPrefs.columnOrder,
    hiddenColumnKeys: viewPrefs.hiddenColumnKeys,
    columnKeyMap: AUDIT_EXPORT_COLUMN_MAP,
    getFilters: getExportFilters,
    getQueryMeta: getExportQueryMeta,
    selectedIds: selection.selectedIds,
    matchingCount: selection.matchingCount,
    scopeActionsPaused: auditScopeActionsPaused,
  });

  const summary = auditLogs.data?.summary;
  const statsUnavailable = auditLogs.isError || (auditLogs.isLoading && !auditLogs.data);
  const isRefreshing = auditLogs.isFetching && !auditLogs.isLoading && Boolean(auditLogs.data);

  // T05 / T13：审计统计仅消费服务端跨页 summary，不再拿本页行数冒充
  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '总记录' : 'Total',
        value: statsUnavailable ? null : (summary?.total ?? auditLogs.data?.total ?? null),
        tone: 'neutral',
      },
      {
        key: 'critical',
        label: text.admin.auditLogs.severityCritical,
        value: statsUnavailable || !summary ? null : summary.critical,
        tone: 'bad',
      },
      {
        key: 'warning',
        label: text.admin.auditLogs.severityWarning,
        value: statsUnavailable || !summary ? null : summary.warning,
        tone: 'warn',
      },
      {
        key: 'info',
        label: text.admin.auditLogs.severityInfo,
        value: statsUnavailable || !summary ? null : summary.info,
        tone: 'good',
      },
    ],
    [
      auditLogs.data?.total,
      isZh,
      statsUnavailable,
      summary,
      text.admin.auditLogs.severityCritical,
      text.admin.auditLogs.severityInfo,
      text.admin.auditLogs.severityWarning,
    ]
  );

  const handleSortSelect = (next: string) => {
    const nextKey: AuditSortKey = AUDIT_SORT_KEYS.includes(next as AuditSortKey)
      ? (next as AuditSortKey)
      : 'created_at';
    urlState.setSort(nextKey, 'desc', { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(sortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortKey !== 'created_at' || urlState.direction !== 'desc';
  const effectiveTotalPages = auditLogs.isError ? 1 : Math.max(1, auditLogs.data?.total_pages || 1);
  const effectiveTotalItems = auditLogs.isError ? undefined : summary?.total ?? auditLogs.data?.total;

  return (
    <div className="admin-ledger-stack dwb-workspace" id="admin-audit-logs">
      <DataWorkbenchToolbar
        ariaLabel={text.admin.auditLogs.title}
        scopeNotice={{
          missingSearchKeyword: auditMissingSearchKeyword,
          queryScopeDegraded: auditQueryScopeDegraded,
          onConfirmBroadenedScope: confirmAuditBroadenedScope,
        }}
        timeRange={
          <DateTimeRangePicker
            value={urlState.timeRange}
            onChange={(nextRange) => urlState.setTimeRange(nextRange)}
            ariaLabel={isZh ? '按审计发生时间筛选' : 'Filter by audit log time'}
          />
        }
        search={{
          value: auditSearch,
          onSubmit: (nextKeyword) => setAuditSearch(nextKeyword),
          resetVersion,
          placeholder: isZh
            ? '搜索操作者、事件动作、目标或日志 ID（不含敏感载荷）...'
            : 'Search actor, action, target, or log ID (metadata excluded)...',
          ariaLabel: text.admin.auditLogs.search,
        }}
        filters={
          <div className="admin-domain-health-filters">
            <SelectDropdown
              size="sm"
              className={
                auditFilters.category !== auditDefaults.category
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={auditFilters.category}
              ariaLabel={text.admin.auditLogs.filterCategory}
              onChange={(value) => setAuditFilter('category', value)}
              options={[
                { value: 'security', label: text.admin.auditLogs.categorySecurity },
                { value: 'activity', label: text.admin.auditLogs.categoryActivity },
                { value: 'system', label: text.admin.auditLogs.categorySystem },
                {
                  value: 'all',
                  label: `${text.admin.auditLogs.filterCategory}: ${text.admin.auditLogs.all}`,
                },
              ]}
            />
            <SelectDropdown
              size="sm"
              className={
                auditFilters.severity !== auditDefaults.severity
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={auditFilters.severity}
              ariaLabel={text.admin.auditLogs.filterSeverity}
              onChange={(value) => setAuditFilter('severity', value)}
              options={[
                {
                  value: 'all',
                  label: `${text.admin.auditLogs.filterSeverity}: ${text.admin.auditLogs.all}`,
                },
                { value: 'critical', label: text.admin.auditLogs.severityCritical },
                { value: 'warning', label: text.admin.auditLogs.severityWarning },
                { value: 'info', label: text.admin.auditLogs.severityInfo },
              ]}
            />
            <SelectDropdown
              size="sm"
              className={
                auditFilters.action !== auditDefaults.action
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={auditFilters.action}
              ariaLabel={text.admin.auditLogs.filterAction}
              onChange={(value) => setAuditFilter('action', value)}
              options={[
                {
                  value: 'all',
                  label: `${text.admin.auditLogs.filterAction}: ${text.admin.auditLogs.all}`,
                },
                ...auditActionOptions.map((action) => ({
                  value: action,
                  label: auditActionLabel(action),
                })),
              ]}
            />
            <SelectDropdown
              size="sm"
              className={
                auditFilters.targetType !== auditDefaults.targetType
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={auditFilters.targetType}
              ariaLabel={text.admin.auditLogs.filterTarget}
              onChange={(value) => setAuditFilter('targetType', value)}
              options={[
                {
                  value: 'all',
                  label: `${text.admin.auditLogs.filterTarget}: ${text.admin.auditLogs.all}`,
                },
                { value: 'user', label: text.admin.auditLogs.targetUser },
                { value: 'domain', label: text.admin.auditLogs.targetDomain },
                { value: 'api_key', label: text.admin.auditLogs.targetAPIKey },
                { value: 'mailbox', label: text.admin.auditLogs.targetMailbox },
                { value: 'oauth_provider', label: text.admin.auditLogs.targetOAuth },
              ]}
            />
          </div>
        }
        hasActiveFilters={hasActiveAuditQuery}
        onReset={handleResetAll}
        resetLabel={text.common.reset}
        actions={<ExportSplitButton {...exportModel.toolbarButtonProps} />}
        stats={statItems}
        statsAriaLabel={isZh ? '审计日志统计摘要' : 'Audit log summary'}
        statsUnavailable={statsUnavailable}
        statsUnavailableLabel={isZh ? '审计统计不可用' : 'Audit stats unavailable'}
        statsExtra={<InfoTip wide text={text.admin.auditLogs.desc} />}
        refreshing={isRefreshing}
        sortControl={
          <div className="inline-flex items-center gap-1">
            <SelectDropdown
              size="sm"
              align="end"
              className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
              value={sortKey}
              ariaLabel={isZh ? '审计日志排序方式' : 'Sort audit logs'}
              onChange={handleSortSelect}
              options={[
                { value: 'created_at', label: isZh ? '按时间' : 'By time' },
                { value: 'severity', label: isZh ? '按严重度' : 'By severity' },
                { value: 'category', label: isZh ? '按分类' : 'By category' },
                { value: 'action', label: isZh ? '按动作' : 'By action' },
                { value: 'id', label: isZh ? '按日志 ID' : 'By ID' },
              ]}
            />
            <button
              type="button"
              data-sort-direction-toggle="true"
              data-direction={urlState.direction}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-[0.45rem] border bg-[var(--panel)] transition-colors hover:text-[var(--foreground)] ${
                isNonDefaultSort
                  ? 'border-[var(--accent)] text-[var(--accent)]'
                  : 'border-[var(--border)] text-[var(--muted)]'
              }`}
              title={
                urlState.direction === 'asc'
                  ? isZh
                    ? '当前升序，点击切换为降序'
                    : 'Ascending — switch to descending'
                  : isZh
                    ? '当前降序，点击切换为升序'
                    : 'Descending — switch to ascending'
              }
              aria-label={
                urlState.direction === 'asc'
                  ? isZh
                    ? '切换为降序'
                    : 'Switch sort order to descending'
                  : isZh
                    ? '切换为升序'
                    : 'Switch sort order to ascending'
              }
              onClick={handleToggleSortDirection}
            >
              {urlState.direction === 'asc' ? (
                <ArrowUpNarrowWide size={14} aria-hidden="true" />
              ) : (
                <ArrowDownWideNarrow size={14} aria-hidden="true" />
              )}
            </button>
          </div>
        }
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
            emptyLabel={text.common.noToggleColumns}
          />
        }
        onRefresh={() => {
          void auditLogs.refetch();
        }}
        refreshDisabled={auditLogs.isLoading}
        refreshLabel={text.common.refresh}
      />

      <div className="console-list-table-box">
        <DataTable
          ariaLabel={text.admin.auditLogs.title}
          density={viewPrefs.density}
          columnOrder={viewPrefs.columnOrder}
          columnWidths={viewPrefs.columnWidths}
          hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
          onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
          hiddenLabel={text.common.noColumnsSelected}
          showAllColumnsLabel={text.common.showAllColumns}
          sortState={tableSortState}
          onSortChange={(nextSort) => {
            const mapped = COLUMN_KEY_TO_SORT_KEY[nextSort.key];
            if (!mapped) return;
            const nextDirection = mapped === sortKey ? nextSort.direction : 'desc';
            urlState.setSort(mapped, nextDirection, { resetPage: true });
          }}
          emptyLabel={text.admin.auditLogs.empty}
          emptyTone={hasActiveAuditQuery ? 'neutral' : 'accent'}
          emptyIcon={
            hasActiveAuditQuery ? (
              <SearchX size={18} strokeWidth={1.65} />
            ) : (
              <ScrollText size={18} strokeWidth={1.65} />
            )
          }
          emptyDescription={
            hasActiveAuditQuery
              ? isZh
                ? '当前搜索、筛选或时间条件下没有匹配的审计日志。'
                : 'No audit logs match the current search, filters, or time range.'
              : text.admin.auditLogs.desc
          }
          emptyAction={
            hasActiveAuditQuery ? (
              <button className="btn-ghost" type="button" onClick={handleResetAll}>
                {text.common.reset}
              </button>
            ) : undefined
          }
          loading={auditLogs.isLoading}
          refreshing={isRefreshing}
          loadingLabel={text.common.loading}
          error={auditLogs.isError}
          errorLabel={queryErrorMessage(auditLogs.error, text.admin.auditLogs.empty)}
          retryLabel={text.common.retry}
          onRetry={() => {
            void auditLogs.refetch();
          }}
          retryPending={auditLogs.isFetching}
          columns={columns}
          rows={auditItems.map((log) => {
            const rowSelected = selection.isSelected(log.id);
            return {
              key: log.id,
              selected: rowSelected,
              cells: [
                <input
                  key="select"
                  type="checkbox"
                  checked={rowSelected}
                  disabled={selectionInputsDisabled}
                  aria-label={workbenchCopy.selectRow(`#${log.id}`)}
                  onChange={(event) => {
                    const native = event.nativeEvent as MouseEvent;
                    selection.toggleRow(log.id, { shiftKey: Boolean(native.shiftKey) });
                  }}
                />,
                relativeTime(log.created_at),
                <div className="admin-audit-event">
                  <b>{auditActionLabel(log.action)}</b>
                  <small>
                    {auditCategoryLabel(log.category)}
                    {auditMetadataLabel(log.action, log.metadata)
                      ? ` / ${auditMetadataLabel(log.action, log.metadata)}`
                      : ''}
                  </small>
                </div>,
                <SeverityPill severity={auditSeverityLevel(log.severity)}>
                  {auditSeverityLabel(log.severity)}
                </SeverityPill>,
                log.actor || '-',
                <span className="admin-log-target" title={log.target || undefined}>
                  {log.target || '-'}
                </span>,
              ],
            };
          })}
        />
      </div>
      <div className="console-list-pager-bar">
        <PaginationControls
          page={effectivePage}
          totalPages={effectiveTotalPages}
          totalItems={effectiveTotalItems}
          onPageChange={setAuditPage}
          rowsPerPage={auditPerPage}
          rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
          onRowsPerPageChange={setAuditPerPage}
          rowsPerPageLabel={text.common.rowsPerPage}
          disabled={auditLogs.isError}
        />
      </div>

      <BulkActionDock
        count={auditLogs.isError || auditLogs.isPlaceholderData ? 0 : selection.selectedCount}
        onClear={selection.clearSelection}
        disabled={!selection.canRunSelectionAction}
        clearDisabled={false}
      >
        {exportModel.canExport ? (
          <ExportSplitButton
            {...exportModel.dockButtonProps}
            disabled={exportModel.dockButtonProps.disabled || !selection.canRunSelectionAction}
          />
        ) : (
          <span className="text-xs text-[var(--muted)] tabular-nums">
            {selection.matchingCount !== null
              ? workbenchCopy.matchingSummary(selection.matchingCount)
              : isZh
                ? '仅针对当前页已勾选记录'
                : 'Current-page selection only'}
          </span>
        )}
      </BulkActionDock>

      <ExportHistoryDrawer {...exportModel.historyDrawerProps} />
    </div>
  );
}

function defaultAuditFilters(): AuditLogFilters {
  return {
    category: 'security',
    severity: 'all',
    action: 'all',
    targetType: 'all',
  };
}

function buildAuditLogQuery(
  filters: AuditLogFilters,
  search: string,
  page: number,
  perPage: number,
  createdFrom: string,
  createdBefore: string,
  sort: AuditSortKey,
  direction: 'asc' | 'desc'
) {
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(perPage),
    sort,
    direction,
  });
  if (filters.category !== 'all') params.set('category', filters.category);
  if (filters.severity !== 'all') params.set('severity', filters.severity);
  if (filters.action !== 'all') params.set('action', filters.action);
  if (filters.targetType !== 'all') params.set('target_type', filters.targetType);
  if (search.trim()) params.set('q', search.trim());
  if (createdFrom) params.set('created_from', createdFrom);
  if (createdBefore) params.set('created_before', createdBefore);
  return params.toString();
}

export function auditActionLabel(action: string) {
  const text = currentText().admin.auditLogs;
  return text.actions[action] || text.unknownAction;
}

export function auditMetadataLabel(action: string, metadata?: string) {
  const raw = metadata?.trim();
  if (!raw) return '';
  if (
    action.startsWith('billing.') ||
    action.startsWith('cdk.') ||
    action === 'user.plan_assign'
  ) {
    return currentText().admin.auditLogs.metadataHidden;
  }
  return '';
}

function auditCategoryLabel(category: AuditLog['category']) {
  const text = currentText().admin.auditLogs;
  const labels: Record<string, string> = {
    security: text.categorySecurity,
    activity: text.categoryActivity,
    system: text.categorySystem,
  };
  return labels[category] || category;
}

function auditSeverityLabel(severity: AuditLog['severity']) {
  const text = currentText().admin.auditLogs;
  const labels: Record<string, string> = {
    critical: text.severityCritical,
    warning: text.severityWarning,
    info: text.severityInfo,
  };
  return labels[severity] || severity;
}

function auditSeverityLevel(severity: AuditLog['severity']): 'ok' | 'warning' | 'critical' {
  if (severity === 'critical') return 'critical';
  if (severity === 'warning') return 'warning';
  return 'ok';
}
