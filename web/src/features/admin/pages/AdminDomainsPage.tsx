import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Globe2, Loader2, Lock, RefreshCw, SearchX, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  BulkActionDock,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SegmentedTabs,
  SelectDropdown,
  useWorkbenchCopy,
} from '../../../components/shared';
import type {
  DataTableColumn,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { Button } from '../../../components/ui';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableSelection } from '../../../hooks/useTableSelection';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { formatDomainExpiry } from '../../../lib/display';
import { notifySuccess, runDeleteRowsEffect } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import type { AdminDomainHealth } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { SeverityPill } from '../components/SeverityPill';
import { isSiteRoot } from '../permissions';
import {
  useAdminDomainHealthQuery,
  useDeleteAdminDomainMutation,
  useRecheckDomainMutation,
  useUpdateDomainModeMutation,
} from '../hooks/useAdminQueries';
import {
  DEFAULT_DOMAIN_HEALTH_FILTERS,
  DOMAIN_HEALTH_MODE_OPTIONS,
  DOMAIN_HEALTH_MX_OPTIONS,
  DOMAIN_HEALTH_SEVERITY_OPTIONS,
  DOMAIN_HEALTH_SORT_OPTIONS,
  DOMAIN_HEALTH_STATUS_OPTIONS,
  deleteAdminDomain as deleteAdminDomainApi,
  recheckDomain as recheckDomainApi,
  updateDomainMode as updateDomainModeApi,
  type DomainHealthFilters,
} from '../services/adminService';
import { domainIssueLabel, queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

type DomainHealthSortKey = (typeof DOMAIN_HEALTH_SORT_OPTIONS)[number];

const SORT_KEY_TO_COLUMN_KEY: Record<DomainHealthSortKey, string> = {
  severity: 'status',
  domain: 'domain',
  last_check: 'status',
  mailbox_count: 'mailboxes',
  expires_at: 'expires',
  id: 'domain',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, DomainHealthSortKey> = {
  domain: 'domain',
  status: 'severity',
  expires: 'expires_at',
  mailboxes: 'mailbox_count',
};

export function AdminDomainsPage() {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
  const navigatePath = useAppStore((state) => state.navigatePath);
  const user = useSessionUser();
  const canDeleteDomain = Boolean(user && isSiteRoot(user));
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';

  const queryClient = useQueryClient();
  const feedbackOriginRef = useRef<HTMLElement | null>(null);
  const tableBoxRef = useRef<HTMLDivElement | null>(null);
  const deleteRowRef = useRef<HTMLElement | null>(null);

  const [modeTarget, setModeTarget] = useState<{
    domain: AdminDomainHealth;
    mode: AdminDomainHealth['mode'];
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminDomainHealth | null>(null);
  const [bulkModeTarget, setBulkModeTarget] = useState<{
    mode: AdminDomainHealth['mode'];
    epoch: number;
  } | null>(null);
  const [bulkDeleteState, setBulkDeleteState] = useState<{ epoch: number } | null>(null);
  const [resetVersion, setResetVersion] = useState(0);

  const domainHealthUrlState = useTableUrlState<DomainHealthFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultSearch: '',
    defaultFilters: DEFAULT_DOMAIN_HEALTH_FILTERS,
    pageParam: 'healthPage',
    pageSizeParam: 'healthPageSize',
    searchParam: 'domainSearch',
    filterParams: {
      mode: 'domainMode',
      status: 'domainStatus',
      mx: 'domainMx',
      severity: 'domainSeverity',
    },
    filterOptions: {
      mode: DOMAIN_HEALTH_MODE_OPTIONS,
      status: DOMAIN_HEALTH_STATUS_OPTIONS,
      mx: DOMAIN_HEALTH_MX_OPTIONS,
      severity: DOMAIN_HEALTH_SEVERITY_OPTIONS,
    },
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'severity',
    defaultDirection: 'desc',
    sortOptions: DOMAIN_HEALTH_SORT_OPTIONS,
  });

  const sortKey: DomainHealthSortKey = DOMAIN_HEALTH_SORT_OPTIONS.includes(
    domainHealthUrlState.sort as DomainHealthSortKey
  )
    ? (domainHealthUrlState.sort as DomainHealthSortKey)
    : 'severity';

  const domainHealth = useAdminDomainHealthQuery(
    domainHealthUrlState.filters,
    domainHealthUrlState.search,
    domainHealthUrlState.page,
    domainHealthUrlState.pageSize,
    {
      sort: sortKey,
      direction: domainHealthUrlState.direction,
      accountScope,
    }
  );

  useEffect(() => {
    if (domainHealth.isFetching || domainHealth.isError || !domainHealth.data) return;
    const lastValidPage = Math.max(1, domainHealth.data.total_pages || 1);
    if (domainHealthUrlState.page > lastValidPage) {
      domainHealthUrlState.clampPage(lastValidPage);
    }
  }, [domainHealth.data, domainHealth.isError, domainHealth.isFetching, domainHealthUrlState]);

  const invalidateDomainAdminQueries = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    void queryClient.invalidateQueries({ queryKey: queryKeys.domains.all });
    void queryClient.invalidateQueries({ queryKey: queryKeys.domains.available });
    void queryClient.invalidateQueries({ queryKey: queryKeys.userOnboarding });
  };

  const healthPage = domainHealth.data;
  const healthItems = useMemo(() => healthPage?.items || [], [healthPage?.items]);
  const pageItemIds = useMemo(() => healthItems.map((domain) => domain.id), [healthItems]);

  const scopeKey = [
    accountScope,
    domainHealthUrlState.page,
    domainHealthUrlState.pageSize,
    domainHealthUrlState.search,
    domainHealthUrlState.filters.mode,
    domainHealthUrlState.filters.status,
    domainHealthUrlState.filters.mx,
    domainHealthUrlState.filters.severity,
    sortKey,
    domainHealthUrlState.direction,
  ].join('|');

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: healthPage?.total ?? null,
    scopeKey,
    loading: domainHealth.isLoading,
    error: domainHealth.isError,
    isPlaceholderData: domainHealth.isPlaceholderData,
    scopeActionsPaused: domainHealthUrlState.scopeActionsPaused,
    onMembersInvalidated: () => {
      setBulkModeTarget(null);
      setBulkDeleteState(null);
      toast.info(
        isZh
          ? '本页域名列表已变化，已自动清空选择以避免误操作。'
          : 'Page rows changed; selection was cleared automatically.'
      );
    },
  });

  const selectedDomains = useMemo(
    () => healthItems.filter((domain) => selection.isSelected(domain.id)),
    [healthItems, selection]
  );
  const selectedPrivateDomains = useMemo(
    () => selectedDomains.filter((domain) => domain.mode !== 'public'),
    [selectedDomains]
  );
  const selectedPublicDomains = useMemo(
    () => selectedDomains.filter((domain) => domain.mode === 'public'),
    [selectedDomains]
  );

  const recheckDomain = useRecheckDomainMutation({
    onSuccess: () => {
      invalidateDomainAdminQueries();
      notifySuccess(text.admin.domainHealth.recheckDone, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const updateDomainMode = useUpdateDomainModeMutation({
    onSuccess: (_, variables) => {
      invalidateDomainAdminQueries();
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      setModeTarget(null);
      const message =
        variables.mode === 'private'
          ? text.admin.domainHealth.makePrivateDone
          : text.admin.domainHealth.makePublicDone;
      notifySuccess(message, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const deleteDomain = useDeleteAdminDomainMutation({
    onSuccess: async (_, domain) => {
      const targetRow = deleteRowRef.current;
      deleteRowRef.current = null;
      setDeleteTarget(null);
      selection.clearSelection();
      await runDeleteRowsEffect([domain.id], {
        singleTarget: targetRow,
        scope: tableBoxRef.current,
      });
      invalidateDomainAdminQueries();
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      notifySuccess(text.admin.domainHealth.deleteDone, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const bulkRecheck = useMutation({
    mutationFn: async (targets: AdminDomainHealth[]) => {
      let succeeded = 0;
      let failed = 0;
      const batchSize = 5;
      for (let index = 0; index < targets.length; index += batchSize) {
        const batch = targets.slice(index, index + batchSize);
        const settled = await Promise.allSettled(batch.map((domain) => recheckDomainApi(domain)));
        for (const result of settled) {
          if (result.status === 'fulfilled') succeeded += 1;
          else failed += 1;
        }
      }
      return { succeeded, failed };
    },
    onSuccess: ({ succeeded, failed }) => {
      invalidateDomainAdminQueries();
      if (failed === 0) {
        notifySuccess(
          isZh ? `已复检 ${succeeded} 个域名的 MX 记录` : `Rechecked MX for ${succeeded} domain(s)`,
          { origin: feedbackOriginRef.current }
        );
      } else if (succeeded > 0) {
        toast.warning(
          isZh
            ? `已复检 ${succeeded} 个域名，${failed} 个失败`
            : `Rechecked ${succeeded} domain(s), ${failed} failed`
        );
      } else {
        toast.error(
          isZh
            ? `${failed} 个域名 MX 复检失败`
            : `Failed to recheck MX for ${failed} domain(s)`
        );
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : text.admin.domainHealth.recheck);
    },
  });

  const bulkUpdateMode = useMutation({
    mutationFn: async ({
      targets,
      mode,
    }: {
      targets: AdminDomainHealth[];
      mode: AdminDomainHealth['mode'];
    }) => {
      let updated = 0;
      let failed = 0;
      for (const domain of targets) {
        try {
          await updateDomainModeApi(domain, mode);
          updated += 1;
        } catch {
          failed += 1;
        }
      }
      return { updated, failed, mode };
    },
    onSuccess: ({ updated, failed, mode }) => {
      setBulkModeTarget(null);
      selection.clearSelection();
      invalidateDomainAdminQueries();
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      const modeLabelZh = mode === 'public' ? '公开' : '私有';
      const modeLabelEn = mode === 'public' ? 'public' : 'private';
      if (failed === 0) {
        notifySuccess(
          isZh
            ? `已将 ${updated} 个域名设为${modeLabelZh}`
            : `Set ${updated} domain(s) to ${modeLabelEn}`,
          { origin: feedbackOriginRef.current }
        );
      } else if (updated > 0) {
        toast.warning(
          isZh
            ? `已将 ${updated} 个域名设为${modeLabelZh}，${failed} 个失败`
            : `Set ${updated} domain(s) to ${modeLabelEn}, ${failed} failed`
        );
      } else {
        toast.error(
          isZh
            ? `${failed} 个域名模式更新失败`
            : `Failed to update mode for ${failed} domain(s)`
        );
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : text.domains.mode);
    },
  });

  const bulkDeleteDomains = useMutation({
    mutationFn: async (targets: AdminDomainHealth[]) => {
      const deletedIds: number[] = [];
      let failed = 0;
      for (const domain of targets) {
        try {
          await deleteAdminDomainApi(domain);
          deletedIds.push(domain.id);
        } catch {
          failed += 1;
        }
      }
      return { deletedIds, failed };
    },
    onSuccess: async ({ deletedIds, failed }) => {
      const deleted = deletedIds.length;
      setBulkDeleteState(null);
      selection.clearSelection();
      if (deletedIds.length > 0) {
        await runDeleteRowsEffect(deletedIds, { scope: tableBoxRef.current });
      }
      invalidateDomainAdminQueries();
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      if (failed === 0) {
        notifySuccess(
          isZh ? `已删除 ${deleted} 个域名` : `Deleted ${deleted} domain(s)`,
          { origin: feedbackOriginRef.current }
        );
      } else if (deleted > 0) {
        toast.warning(
          isZh
            ? `已删除 ${deleted} 个域名，${failed} 个失败`
            : `Deleted ${deleted} domain(s), ${failed} failed`
        );
      } else {
        toast.error(
          isZh ? `${failed} 个域名删除失败` : `Failed to delete ${failed} domain(s)`
        );
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : text.admin.domainHealth.delete);
    },
  });

  const isBulkBusy =
    bulkRecheck.isPending || bulkUpdateMode.isPending || bulkDeleteDomains.isPending;
  const scopeActionsPaused = domainHealthUrlState.scopeActionsPaused;
  const isBulkDisabled = isBulkBusy || scopeActionsPaused;

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'select',
        width: '2.75rem',
        align: 'center',
        hideable: false,
        header: (
          <label className="table-select">
            <input
              type="checkbox"
              checked={selection.allPageSelected}
              ref={(input) => {
                if (input) input.indeterminate = selection.somePageSelected;
              }}
              disabled={healthItems.length === 0 || isBulkDisabled}
              onChange={selection.toggleAllOnPage}
              aria-label={isZh ? '全选本页域名' : 'Select all domains on this page'}
            />
          </label>
        ),
      },
      {
        key: 'domain',
        header: text.admin.domainHealth.colDomain,
        minWidth: '11.5rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      {
        key: 'owner',
        header: text.admin.domainHealth.colOwner,
        minWidth: '9.5rem',
        mobileSubtitle: true,
      },
      {
        key: 'status',
        header: text.admin.domainHealth.colStatus,
        align: 'center',
        width: '6.5rem',
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'mode',
        header: text.admin.domainHealth.colMode,
        width: '8.2rem',
        mobilePriority: 1,
      },
      {
        key: 'expires',
        header: text.admin.domainHealth.colExpires,
        width: '6.8rem',
        sortable: true,
        mobilePriority: 3,
      },
      {
        key: 'mailboxes',
        header: text.admin.domainHealth.colMailboxes,
        align: 'right',
        width: '4.5rem',
        sortable: true,
        mobilePriority: 2,
      },
      {
        key: 'messages',
        header: text.admin.domainHealth.colMessages,
        align: 'right',
        width: '4.5rem',
        mobilePriority: 2,
      },
      {
        key: 'actions',
        role: 'actions',
        header: text.admin.domainHealth.colActions,
        align: 'right',
        minWidth: canDeleteDomain ? '11rem' : '6.5rem',
        hideable: false,
      },
    ],
    [canDeleteDomain, healthItems.length, isBulkDisabled, isZh, selection, text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-domains-health',
    mode: 'admin',
    userId: user?.id ?? null,
    columns,
    defaultDensity: 'compact',
  });

  const summary = healthPage?.summary;
  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: isZh ? '全部' : 'All', value: summary?.total ?? null, tone: 'neutral' },
      { key: 'critical', label: isZh ? '严重异常' : 'Critical', value: summary?.critical ?? null, tone: 'bad' },
      { key: 'warning', label: isZh ? '需关注' : 'Warning', value: summary?.warning ?? null, tone: 'warn' },
      { key: 'ok', label: isZh ? '正常' : 'Healthy', value: summary?.ok ?? null, tone: 'good' },
      { key: 'mx_verified', label: isZh ? 'MX 正常' : 'MX OK', value: summary?.mx_verified ?? null, tone: 'primary' },
    ],
    [isZh, summary]
  );

  const bulkModeTargets =
    bulkModeTarget?.mode === 'public' ? selectedPrivateDomains : selectedPublicDomains;
  const recheckingDomainId = recheckDomain.isPending ? recheckDomain.variables?.id : null;
  const changingModeDomainId = updateDomainMode.isPending
    ? updateDomainMode.variables?.domain.id
    : null;
  const deletingDomainId = deleteDomain.isPending ? deleteDomain.variables?.id : null;

  const hasActiveDomainFilters =
    domainHealthUrlState.filters.mode !== DEFAULT_DOMAIN_HEALTH_FILTERS.mode ||
    domainHealthUrlState.filters.status !== DEFAULT_DOMAIN_HEALTH_FILTERS.status ||
    domainHealthUrlState.filters.mx !== DEFAULT_DOMAIN_HEALTH_FILTERS.mx ||
    domainHealthUrlState.filters.severity !== DEFAULT_DOMAIN_HEALTH_FILTERS.severity;
  const hasActiveDomainQuery = Boolean(domainHealthUrlState.search.trim()) || hasActiveDomainFilters;

  const resetDomainQuery = () => {
    domainHealthUrlState.resetAll();
    setResetVersion((v) => v + 1);
  };

  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: domainHealthUrlState.direction,
    }),
    [domainHealthUrlState.direction, sortKey]
  );

  const handleSortChange = (next: DataTableSortState) => {
    const mapped = COLUMN_KEY_TO_SORT_KEY[next.key];
    if (!mapped) return;
    domainHealthUrlState.setSort(mapped, next.direction, { resetPage: true });
  };

  return (
    <AdminPageFrame title={text.page['admin-domains']}>
      <div className="admin-ledger-stack" id="admin-domain-health">
        <DataWorkbenchToolbar
          ariaLabel={text.admin.domainHealth.title}
          scopeNotice={{
            missingSearchKeyword: domainHealthUrlState.missingSearchKeyword,
            queryScopeDegraded: domainHealthUrlState.queryScopeDegraded,
            onConfirmBroadenedScope: domainHealthUrlState.confirmBroadenedScope,
          }}
          search={{
            value: domainHealthUrlState.search,
            onSubmit: (next) => domainHealthUrlState.setSearch(next, 'replace'),
            resetVersion,
            placeholder: text.admin.domainHealth.searchPlaceholder,
            ariaLabel: text.admin.domainHealth.search,
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${domainHealthUrlState.filters.mode !== DEFAULT_DOMAIN_HEALTH_FILTERS.mode ? ' is-active' : ''}`}
                value={domainHealthUrlState.filters.mode}
                ariaLabel={text.admin.domainHealth.filterMode}
                onChange={(value) => domainHealthUrlState.setFilter('mode', value)}
                options={[
                  { value: 'all', label: text.admin.domainHealth.filterModeAll },
                  { value: 'public', label: text.domains.modePublic },
                  { value: 'private', label: text.domains.modePrivate },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${domainHealthUrlState.filters.status !== DEFAULT_DOMAIN_HEALTH_FILTERS.status ? ' is-active' : ''}`}
                value={domainHealthUrlState.filters.status}
                ariaLabel={text.admin.domainHealth.filterStatus}
                onChange={(value) => domainHealthUrlState.setFilter('status', value)}
                options={[
                  { value: 'all', label: text.admin.domainHealth.filterStatusAll },
                  { value: 'active', label: text.domains.enabled },
                  { value: 'inactive', label: text.domains.inactive },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${domainHealthUrlState.filters.mx !== DEFAULT_DOMAIN_HEALTH_FILTERS.mx ? ' is-active' : ''}`}
                value={domainHealthUrlState.filters.mx}
                ariaLabel={text.admin.domainHealth.filterMx}
                onChange={(value) => domainHealthUrlState.setFilter('mx', value)}
                options={[
                  { value: 'all', label: text.admin.domainHealth.filterMxAll },
                  { value: 'verified', label: text.admin.domainHealth.mxVerified },
                  { value: 'failed', label: text.admin.domainHealth.mxFailed },
                  { value: 'wildcard_failed', label: text.admin.domainHealth.mxWildcardFailed },
                  { value: 'unchecked', label: text.admin.domainHealth.mxUnchecked },
                  { value: 'stale', label: text.admin.domainHealth.mxStale },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${domainHealthUrlState.filters.severity !== DEFAULT_DOMAIN_HEALTH_FILTERS.severity ? ' is-active' : ''}`}
                value={domainHealthUrlState.filters.severity}
                ariaLabel={text.admin.domainHealth.filterSeverity}
                onChange={(value) => domainHealthUrlState.setFilter('severity', value)}
                options={[
                  { value: 'all', label: text.admin.domainHealth.filterSeverityAll },
                  { value: 'critical', label: text.admin.domainHealth.severityCritical },
                  { value: 'warning', label: text.admin.domainHealth.severityWarning },
                  { value: 'ok', label: text.admin.domainHealth.severityOk },
                ]}
              />
            </>
          }
          hasActiveFilters={hasActiveDomainQuery}
          onReset={resetDomainQuery}
          primaryAction={
            <Button
              variant="primary"
              size="sm"
              data-domain-onboard-cta="true"
              trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
              onClick={() => navigatePath('/app/domains')}
            >
              {isZh ? '前往我的域名接入' : 'Connect in My Domains'}
            </Button>
          }
          stats={statsItems}
          statsAriaLabel={isZh ? '域名健康统计摘要' : 'Domain health summary'}
          statsUnavailable={domainHealth.isError}
          refreshing={domainHealth.isFetching && !domainHealth.isLoading}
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
          onRefresh={() => void domainHealth.refetch()}
          refreshDisabled={domainHealth.isFetching}
          refreshLabel={text.admin.refresh}
        />

        <div className="console-list-table-box" ref={tableBoxRef}>
          <DataTable
            ariaLabel={text.admin.domainHealth.title}
            density={viewPrefs.density}
            emptyLabel={text.admin.domainHealth.empty}
            emptyTone={hasActiveDomainQuery ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveDomainQuery ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Globe2 size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveDomainQuery
                ? isZh
                  ? '当前搜索或筛选条件下没有匹配的域名，可调整条件或重置。'
                  : 'No domains match the current search or filters. Adjust or reset to view all.'
                : isZh
                  ? '当前尚无已登记域名。请通过右上角入口前往「我的域名」接入。'
                  : 'No registered domains yet. Use the button above to connect one in My Domains.'
            }
            emptyAction={
              hasActiveDomainQuery ? (
                <button className="btn-ghost" type="button" onClick={resetDomainQuery}>
                  {workbenchCopy.resetAll}
                </button>
              ) : undefined
            }
            loading={domainHealth.isLoading}
            refreshing={domainHealth.isFetching && !domainHealth.isLoading}
            loadingLabel={text.common.loading}
            error={domainHealth.isError}
            errorLabel={queryErrorMessage(domainHealth.error, text.admin.domainHealth.empty)}
            retryLabel={text.common.retry}
            onRetry={() => void domainHealth.refetch()}
            retryPending={domainHealth.isFetching}
            columns={columns}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            sortState={tableSortState}
            onSortChange={handleSortChange}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={healthItems.map((domain) => {
              const rowPending =
                isBulkBusy ||
                recheckingDomainId === domain.id ||
                changingModeDomainId === domain.id ||
                deletingDomainId === domain.id;
              return {
                key: domain.id,
                selected: selection.isSelected(domain.id),
                cells: [
                  <label className="table-select">
                    <input
                      type="checkbox"
                      checked={selection.isSelected(domain.id)}
                      disabled={rowPending || scopeActionsPaused}
                      onChange={(event) =>
                        selection.toggleRow(domain.id, { shiftKey: (event.nativeEvent as MouseEvent).shiftKey })
                      }
                      aria-label={isZh ? `选择域名 ${domain.domain}` : `Select domain ${domain.domain}`}
                    />
                  </label>,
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
                    <button
                      className="btn-ghost"
                      type="button"
                      onClick={(event) => {
                        feedbackOriginRef.current = event.currentTarget;
                        recheckDomain.mutate(domain);
                      }}
                      disabled={rowPending}
                      aria-label={`${text.admin.domainHealth.recheck} ${domain.domain}`}
                    >
                      {recheckingDomainId === domain.id ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <RefreshCw size={14} aria-hidden="true" />
                      )}
                      {text.admin.domainHealth.recheck}
                    </button>
                    {canDeleteDomain ? (
                      <button
                        className="btn-ghost"
                        type="button"
                        onClick={(event) => {
                          feedbackOriginRef.current = event.currentTarget;
                          deleteRowRef.current = event.currentTarget.closest(
                            'tr, .data-table-mobile-card'
                          ) as HTMLElement | null;
                          setDeleteTarget(domain);
                        }}
                        disabled={rowPending}
                        aria-label={`${text.admin.domainHealth.delete} ${domain.domain}`}
                      >
                        {deletingDomainId === domain.id ? (
                          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Trash2 size={14} aria-hidden="true" />
                        )}
                        {text.admin.domainHealth.delete}
                      </button>
                    ) : null}
                  </div>,
                ],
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
            rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={domainHealthUrlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>

      <BulkActionDock
        count={selection.selectedCount}
        onClear={selection.clearSelection}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={isBulkDisabled}
        clearDisabled={isBulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || !selection.canRunSelectionAction}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            bulkRecheck.mutate(selectedDomains);
          }}
        >
          <RefreshCw
            size={13}
            className={bulkRecheck.isPending ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          <span>{isZh ? '复检 MX' : 'Recheck MX'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || selectedPrivateDomains.length === 0}
          title={
            selectedPrivateDomains.length === 0
              ? isZh
                ? '当前所选域名均已公开'
                : 'All selected domains are already public'
              : undefined
          }
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            setBulkModeTarget({ mode: 'public', epoch: selection.selectionEpoch });
          }}
        >
          <Globe2 size={13} aria-hidden="true" />
          <span>
            {isZh
              ? selectedPrivateDomains.length > 0 &&
                selectedPrivateDomains.length < selectedDomains.length
                ? `设为公开 (${selectedPrivateDomains.length})`
                : '设为公开'
              : selectedPrivateDomains.length > 0 &&
                  selectedPrivateDomains.length < selectedDomains.length
                ? `Make public (${selectedPrivateDomains.length})`
                : 'Make public'}
          </span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || selectedPublicDomains.length === 0}
          title={
            selectedPublicDomains.length === 0
              ? isZh
                ? '当前所选域名均已私有'
                : 'All selected domains are already private'
              : undefined
          }
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            setBulkModeTarget({ mode: 'private', epoch: selection.selectionEpoch });
          }}
        >
          <Lock size={13} aria-hidden="true" />
          <span>
            {isZh
              ? selectedPublicDomains.length > 0 &&
                selectedPublicDomains.length < selectedDomains.length
                ? `设为私有 (${selectedPublicDomains.length})`
                : '设为私有'
              : selectedPublicDomains.length > 0 &&
                  selectedPublicDomains.length < selectedDomains.length
                ? `Make private (${selectedPublicDomains.length})`
                : 'Make private'}
          </span>
        </button>
        {canDeleteDomain ? (
          <button
            type="button"
            className="bulk-dock-btn is-danger"
            disabled={isBulkDisabled || !selection.canRunSelectionAction}
            onClick={(event) => {
              feedbackOriginRef.current = event.currentTarget;
              setBulkDeleteState({ epoch: selection.selectionEpoch });
            }}
          >
            {bulkDeleteDomains.isPending ? (
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            ) : (
              <Trash2 size={13} aria-hidden="true" />
            )}
            <span>{`${text.admin.domainHealth.delete} (${selectedDomains.length})`}</span>
          </button>
        ) : null}
      </BulkActionDock>

      <ConfirmModal
        open={bulkModeTarget !== null}
        title={
          bulkModeTarget?.mode === 'public'
            ? isZh
              ? `将 ${bulkModeTargets.length} 个域名设为公开`
              : `Make ${bulkModeTargets.length} domain(s) public`
            : isZh
              ? `将 ${bulkModeTargets.length} 个域名设为私有`
              : `Make ${bulkModeTargets.length} domain(s) private`
        }
        description={
          bulkModeTarget?.mode === 'public'
            ? isZh
              ? `确认将已选中的 ${bulkModeTargets.length} 个私有域名切换为公开模式？切换后所有用户均可使用这些域名创建邮箱。`
              : `Switch ${bulkModeTargets.length} selected private domain(s) to public mode? All users will be able to create mailboxes on them.`
            : isZh
              ? `确认将已选中的 ${bulkModeTargets.length} 个公开域名切换为私有模式？切换后仅域名所有者可继续创建邮箱。`
              : `Switch ${bulkModeTargets.length} selected public domain(s) to private mode? Only domain owners will be able to create new mailboxes on them.`
        }
        confirmText={
          bulkModeTarget?.mode === 'public'
            ? isZh
              ? '设为公开'
              : 'Make public'
            : isZh
              ? '设为私有'
              : 'Make private'
        }
        cancelText={text.common.cancel}
        confirmDisabled={
          bulkModeTargets.length === 0 ||
          scopeActionsPaused ||
          (bulkModeTarget != null && !selection.isEpochCurrent(bulkModeTarget.epoch))
        }
        confirmLoading={bulkUpdateMode.isPending}
        onConfirm={() => {
          if (scopeActionsPaused || !bulkModeTarget) return;
          if (!selection.isEpochCurrent(bulkModeTarget.epoch)) {
            setBulkModeTarget(null);
            return;
          }
          if (bulkModeTargets.length > 0) {
            return bulkUpdateMode.mutateAsync({
              targets: bulkModeTargets,
              mode: bulkModeTarget.mode,
            });
          }
          return undefined;
        }}
        onCancel={() => {
          if (bulkUpdateMode.isPending) return;
          feedbackOriginRef.current = null;
          setBulkModeTarget(null);
        }}
      />

      {canDeleteDomain ? (
        <>
          <ConfirmModal
            open={bulkDeleteState !== null}
            title={
              isZh
                ? `删除 ${selectedDomains.length} 个域名`
                : `Delete ${selectedDomains.length} domain(s)`
            }
            description={
              isZh
                ? `确认永久删除已选中的 ${selectedDomains.length} 个域名及其关联配置？此操作不可撤销。`
                : `Permanently delete ${selectedDomains.length} selected domain(s) and their associated settings? This action cannot be undone.`
            }
            confirmText={text.admin.domainHealth.delete}
            cancelText={text.common.cancel}
            danger
            confirmDisabled={
              selectedDomains.length === 0 ||
              scopeActionsPaused ||
              (bulkDeleteState != null && !selection.isEpochCurrent(bulkDeleteState.epoch))
            }
            confirmLoading={bulkDeleteDomains.isPending}
            onConfirm={() => {
              if (scopeActionsPaused || !bulkDeleteState) return;
              if (!selection.isEpochCurrent(bulkDeleteState.epoch)) {
                setBulkDeleteState(null);
                return;
              }
              return selectedDomains.length > 0
                ? bulkDeleteDomains.mutateAsync(selectedDomains)
                : undefined;
            }}
            onCancel={() => {
              if (bulkDeleteDomains.isPending) return;
              feedbackOriginRef.current = null;
              setBulkDeleteState(null);
            }}
          />

          <ConfirmModal
            open={deleteTarget !== null}
            title={text.admin.domainHealth.delete}
            description={
              deleteTarget
                ? text.admin.domainHealth.deleteConfirm.replace('{domain}', deleteTarget.domain)
                : ''
            }
            confirmText={text.admin.domainHealth.delete}
            cancelText={text.common.cancel}
            danger
            confirmLoading={deleteDomain.isPending}
            onConfirm={() => (deleteTarget ? deleteDomain.mutateAsync(deleteTarget) : undefined)}
            onCancel={() => {
              if (deleteDomain.isPending) return;
              deleteRowRef.current = null;
              feedbackOriginRef.current = null;
              setDeleteTarget(null);
            }}
          />
        </>
      ) : null}

      <ConfirmModal
        open={modeTarget !== null}
        title={modeTarget?.mode === 'private' ? text.domains.modePrivate : text.domains.modePublic}
        description={
          modeTarget
            ? (modeTarget.mode === 'private'
                ? text.admin.domainHealth.privateConfirm
                : text.admin.domainHealth.publicConfirm
              ).replace('{domain}', modeTarget.domain.domain)
            : ''
        }
        confirmText={
          modeTarget?.mode === 'private' ? text.domains.modePrivate : text.domains.modePublic
        }
        cancelText={text.common.cancel}
        confirmLoading={updateDomainMode.isPending}
        onConfirm={() =>
          modeTarget
            ? updateDomainMode.mutateAsync({ domain: modeTarget.domain, mode: modeTarget.mode })
            : undefined
        }
        onCancel={() => {
          if (updateDomainMode.isPending) return;
          feedbackOriginRef.current = null;
          setModeTarget(null);
        }}
      />
    </AdminPageFrame>
  );
}

function DomainModeControl({
  domain,
  pending,
  disabled,
  onChange,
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
        { value: 'public', label: text.domains.modePublic },
      ]}
      onValueChange={(nextMode, origin) => {
        if (nextMode === domain.mode || !origin) return;
        onChange(nextMode, origin);
      }}
    />
  );
}
