import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Globe2, Loader2, Lock, RefreshCw, Search, SearchX, ShieldAlert, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useText } from '../../../locales';
import { formatDomainExpiry } from '../../../lib/display';
import { notifySuccess, runDeleteRowsEffect } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { BulkActionDock, ConfirmModal, DataTable, DataTableViewOptions, IconButton, InfoTip, PaginationControls, SearchScopeNotice, SegmentedTabs, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn } from '../../../components/shared';
import { Button } from '../../../components/ui';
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
  deleteAdminDomain as deleteAdminDomainApi,
  recheckDomain as recheckDomainApi,
  updateDomainMode as updateDomainModeApi,
  type DomainHealthFilters
} from '../services/adminService';

export function AdminDomainsPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const navigatePage = useAppStore((state) => state.setPage);
  const queryClient = useQueryClient();
  const feedbackOriginRef = useRef<HTMLElement | null>(null);
  const tableBoxRef = useRef<HTMLDivElement | null>(null);
  const deleteRowRef = useRef<HTMLElement | null>(null);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [modeTarget, setModeTarget] = useState<{ domain: AdminDomainHealth; mode: AdminDomainHealth['mode'] } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminDomainHealth | null>(null);
  const [bulkModeTarget, setBulkModeTarget] = useState<AdminDomainHealth['mode'] | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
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
    onSuccess: async (_, domain) => {
      const targetRow = deleteRowRef.current;
      deleteRowRef.current = null;
      setDeleteTarget(null);
      setSelectedIds((prev) => prev.filter((id) => id !== domain.id));
      await runDeleteRowsEffect([domain.id], {
        singleTarget: targetRow,
        scope: tableBoxRef.current
      });
      invalidateDomainAdminQueries();
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      notifySuccess(text.admin.domainHealth.deleteDone, { origin: feedbackOriginRef.current });
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });

  const healthPage = domainHealth.data;
  const healthItems = useMemo(() => healthPage?.items || [], [healthPage?.items]);
  const isZh = language === 'zh-CN';

  // 当前页数据变化时自动清理已不存在于本页的勾选 ID
  useEffect(() => {
    const validIds = new Set(healthItems.map((domain) => domain.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [healthItems]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedDomains = useMemo(
    () => healthItems.filter((domain) => selectedIdSet.has(domain.id)),
    [healthItems, selectedIdSet]
  );
  const selectedPrivateDomains = useMemo(
    () => selectedDomains.filter((domain) => domain.mode !== 'public'),
    [selectedDomains]
  );
  const selectedPublicDomains = useMemo(
    () => selectedDomains.filter((domain) => domain.mode === 'public'),
    [selectedDomains]
  );
  const allVisibleSelected = healthItems.length > 0 && selectedDomains.length === healthItems.length;
  const someVisibleSelected = selectedDomains.length > 0 && !allVisibleSelected;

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
          isZh ? `已复检 ${succeeded} 个域名，${failed} 个失败` : `Rechecked ${succeeded} domain(s), ${failed} failed`
        );
      } else {
        toast.error(
          isZh ? `${failed} 个域名 MX 复检失败` : `Failed to recheck MX for ${failed} domain(s)`
        );
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : text.admin.domainHealth.recheck);
    }
  });

  const bulkUpdateMode = useMutation({
    mutationFn: async ({ targets, mode }: { targets: AdminDomainHealth[]; mode: AdminDomainHealth['mode'] }) => {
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
      setSelectedIds([]);
      invalidateDomainAdminQueries();
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      const modeLabelZh = mode === 'public' ? '公开' : '私有';
      const modeLabelEn = mode === 'public' ? 'public' : 'private';
      if (failed === 0) {
        notifySuccess(
          isZh ? `已将 ${updated} 个域名设为${modeLabelZh}` : `Set ${updated} domain(s) to ${modeLabelEn}`,
          { origin: feedbackOriginRef.current }
        );
      } else if (updated > 0) {
        toast.warning(
          isZh ? `已将 ${updated} 个域名设为${modeLabelZh}，${failed} 个失败` : `Set ${updated} domain(s) to ${modeLabelEn}, ${failed} failed`
        );
      } else {
        toast.error(
          isZh ? `${failed} 个域名模式更新失败` : `Failed to update mode for ${failed} domain(s)`
        );
      }
      feedbackOriginRef.current = null;
    },
    onError: (error) => {
      feedbackOriginRef.current = null;
      toast.error(error instanceof Error ? error.message : text.domains.mode);
    }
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
      setBulkDeleteOpen(false);
      setSelectedIds([]);
      if (deletedIds.length > 0) {
        await runDeleteRowsEffect(deletedIds, { scope: tableBoxRef.current });
      }
      invalidateDomainAdminQueries();
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      if (failed === 0) {
        notifySuccess(
          isZh ? `已删除 ${deleted} 个域名` : `Deleted ${deleted} domain(s)`,
          { origin: feedbackOriginRef.current }
        );
      } else if (deleted > 0) {
        toast.warning(
          isZh ? `已删除 ${deleted} 个域名，${failed} 个失败` : `Deleted ${deleted} domain(s), ${failed} failed`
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
    }
  });

  const isBulkBusy = bulkRecheck.isPending || bulkUpdateMode.isPending || bulkDeleteDomains.isPending;
  const scopeActionsPaused = domainHealthUrlState.scopeActionsPaused;
  const isBulkDisabled = isBulkBusy || scopeActionsPaused;

  const toggleSelectAll = useCallback(() => {
    if (scopeActionsPaused) return;
    if (allVisibleSelected) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds(healthItems.map((domain) => domain.id));
  }, [allVisibleSelected, healthItems, scopeActionsPaused]);

  const toggleSelectRow = (id: number) => {
    if (scopeActionsPaused) return;
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const columns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      width: '2.75rem',
      align: 'center',
      hideable: false,
      header: (
        <label className="table-select">
          <input
            type="checkbox"
            checked={allVisibleSelected}
            ref={(input) => {
              if (input) input.indeterminate = someVisibleSelected;
            }}
            disabled={healthItems.length === 0 || isBulkDisabled}
            onChange={toggleSelectAll}
            aria-label={isZh ? '全选本页域名' : 'Select all domains on this page'}
          />
        </label>
      )
    },
    { key: 'domain', header: text.admin.domainHealth.colDomain, minWidth: '11.5rem', hideable: false, mobileTitle: true },
    { key: 'owner', header: text.admin.domainHealth.colOwner, minWidth: '9.5rem', mobileSubtitle: true },
    { key: 'status', header: text.admin.domainHealth.colStatus, align: 'center', width: '6rem', mobileBadge: true },
    { key: 'mode', header: text.admin.domainHealth.colMode, width: '8.2rem', mobilePriority: 1 },
    { key: 'expires', header: text.admin.domainHealth.colExpires, width: '6.8rem', mobilePriority: 3 },
    { key: 'mailboxes', header: text.admin.domainHealth.colMailboxes, align: 'right', width: '4.5rem', mobilePriority: 2 },
    { key: 'messages', header: text.admin.domainHealth.colMessages, align: 'right', width: '4.5rem', mobilePriority: 2 },
    { key: 'actions', role: 'actions', header: text.admin.domainHealth.colActions, align: 'right', minWidth: '11rem', hideable: false }
  ], [allVisibleSelected, healthItems.length, isBulkDisabled, isZh, someVisibleSelected, text, toggleSelectAll]);

  const totalDomainsCount = stats.data?.total_domains ?? healthPage?.total ?? healthItems.length;
  const healthyDomainsCount = stats.data?.verified_domains ?? healthItems.filter((domain) => domain.severity === 'ok').length;
  const failedDomainsCount = stats.data?.failed_domains ?? 0;
  const staleDomainsCount = stats.data?.stale_domains ?? 0;
  const healthDesc = text.admin.domainHealth.desc
    .replace('{failed}', String(failedDomainsCount))
    .replace('{stale}', String(staleDomainsCount));
  const bulkModeTargets = bulkModeTarget === 'public' ? selectedPrivateDomains : selectedPublicDomains;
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
        <SearchScopeNotice
          missingSearchKeyword={domainHealthUrlState.missingSearchKeyword}
          queryScopeDegraded={domainHealthUrlState.queryScopeDegraded}
          onConfirmBroadenedScope={domainHealthUrlState.confirmBroadenedScope}
        />
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.admin.domainHealth.title}>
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
                  className={`console-toolbar-select${domainHealthUrlState.filters.mode !== DEFAULT_DOMAIN_HEALTH_FILTERS.mode ? ' is-active' : ''}`}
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
                  className={`console-toolbar-select${domainHealthUrlState.filters.status !== DEFAULT_DOMAIN_HEALTH_FILTERS.status ? ' is-active' : ''}`}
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
                    { value: 'stale', label: text.admin.domainHealth.mxStale }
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
                    { value: 'ok', label: text.admin.domainHealth.severityOk }
                  ]}
                />
                {hasActiveDomainQuery ? (
                  <button
                    type="button"
                    className="console-toolbar-reset"
                    onClick={resetDomainQuery}
                  >
                    {text.common.reset}
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          {/* Row 2：左只读彩色竖条统计胶囊 + 说明 | 右 28px 紧凑表格维护控件 */}
          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isZh ? '域名健康统计摘要' : 'Domain health summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '全部' : 'All'}</span>
                <strong className="external-stat-value">{totalDomainsCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '正常' : 'Healthy'}</span>
                <strong className="external-stat-value">{healthyDomainsCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-bad" aria-hidden="true" />
                <span>{isZh ? 'MX 异常' : 'MX Failed'}</span>
                <strong className="external-stat-value">{failedDomainsCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{isZh ? '待复检' : 'Stale'}</span>
                <strong className="external-stat-value">{staleDomainsCount}</strong>
              </span>
              {hasActiveDomainQuery ? (
                <span className="external-toolbar-match-meta">
                  {isZh
                    ? `已匹配 ${healthPage?.total ?? healthItems.length}`
                    : `Matched ${healthPage?.total ?? healthItems.length}`}
                </span>
              ) : null}
              <InfoTip wide text={healthDesc} />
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
                title={text.admin.refresh}
                ariaLabel={text.admin.refresh}
                onClick={refreshDomains}
                disabled={isRefreshing}
                className={isRefreshing ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>

        {stats.isError && (
          <div className="admin-risk admin-risk-warning" role="alert">
            <ShieldAlert size={16} />
            <span><small>{queryErrorMessage(stats.error, text.admin.dashboard.statsError)}</small></span>
          </div>
        )}

        <div className="console-list-table-box" ref={tableBoxRef}>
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
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
                  onClick={() => navigatePage('domain-management')}
                >
                  {isZh ? '前往「我的域名」接入域名' : 'Add domain in My Domains'}
                </Button>
              )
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
              const rowPending = isBulkBusy || recheckingDomainId === domain.id || changingModeDomainId === domain.id || deletingDomainId === domain.id;
              return {
                key: domain.id,
                selected: selectedIdSet.has(domain.id),
                cells: [
                  <label className="table-select">
                    <input
                      type="checkbox"
                      checked={selectedIdSet.has(domain.id)}
                      disabled={rowPending || scopeActionsPaused}
                      onChange={() => toggleSelectRow(domain.id)}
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
                    <button className="btn-ghost" type="button" onClick={(event) => {
                      feedbackOriginRef.current = event.currentTarget;
                      recheckDomain.mutate(domain);
                    }} disabled={rowPending} aria-label={`${text.admin.domainHealth.recheck} ${domain.domain}`}>
                      {recheckingDomainId === domain.id ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
                      {text.admin.domainHealth.recheck}
                    </button>
                    <button className="btn-ghost" type="button" onClick={(event) => {
                      feedbackOriginRef.current = event.currentTarget;
                      deleteRowRef.current = event.currentTarget.closest('tr, .data-table-mobile-card') as HTMLElement | null;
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

      <BulkActionDock
        count={selectedDomains.length}
        onClear={() => setSelectedIds([])}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={isBulkDisabled}
        clearDisabled={isBulkBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            bulkRecheck.mutate(selectedDomains);
          }}
        >
          <RefreshCw size={13} className={bulkRecheck.isPending ? 'animate-spin' : undefined} aria-hidden="true" />
          <span>{isZh ? '复检 MX' : 'Recheck MX'}</span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || selectedPrivateDomains.length === 0}
          title={selectedPrivateDomains.length === 0 ? (isZh ? '当前所选域名均已公开' : 'All selected domains are already public') : undefined}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            setBulkModeTarget('public');
          }}
        >
          <Globe2 size={13} aria-hidden="true" />
          <span>
            {isZh
              ? (selectedPrivateDomains.length > 0 && selectedPrivateDomains.length < selectedDomains.length
                ? `设为公开 (${selectedPrivateDomains.length})`
                : '设为公开')
              : (selectedPrivateDomains.length > 0 && selectedPrivateDomains.length < selectedDomains.length
                ? `Make public (${selectedPrivateDomains.length})`
                : 'Make public')}
          </span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn"
          disabled={isBulkDisabled || selectedPublicDomains.length === 0}
          title={selectedPublicDomains.length === 0 ? (isZh ? '当前所选域名均已私有' : 'All selected domains are already private') : undefined}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            setBulkModeTarget('private');
          }}
        >
          <Lock size={13} aria-hidden="true" />
          <span>
            {isZh
              ? (selectedPublicDomains.length > 0 && selectedPublicDomains.length < selectedDomains.length
                ? `设为私有 (${selectedPublicDomains.length})`
                : '设为私有')
              : (selectedPublicDomains.length > 0 && selectedPublicDomains.length < selectedDomains.length
                ? `Make private (${selectedPublicDomains.length})`
                : 'Make private')}
          </span>
        </button>
        <button
          type="button"
          className="bulk-dock-btn is-danger"
          disabled={isBulkDisabled}
          onClick={(event) => {
            feedbackOriginRef.current = event.currentTarget;
            setBulkDeleteOpen(true);
          }}
        >
          {bulkDeleteDomains.isPending
            ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            : <Trash2 size={13} aria-hidden="true" />}
          <span>{`${text.admin.domainHealth.delete} (${selectedDomains.length})`}</span>
        </button>
      </BulkActionDock>

      <ConfirmModal
        open={bulkModeTarget !== null}
        title={
          bulkModeTarget === 'public'
            ? (isZh ? `将 ${bulkModeTargets.length} 个域名设为公开` : `Make ${bulkModeTargets.length} domain(s) public`)
            : (isZh ? `将 ${bulkModeTargets.length} 个域名设为私有` : `Make ${bulkModeTargets.length} domain(s) private`)
        }
        description={
          bulkModeTarget === 'public'
            ? (isZh
              ? `确认将已选中的 ${bulkModeTargets.length} 个私有域名切换为公开模式？切换后所有用户均可使用这些域名创建邮箱。`
              : `Switch ${bulkModeTargets.length} selected private domain(s) to public mode? All users will be able to create mailboxes on them.`)
            : (isZh
              ? `确认将已选中的 ${bulkModeTargets.length} 个公开域名切换为私有模式？切换后仅域名所有者可继续创建邮箱。`
              : `Switch ${bulkModeTargets.length} selected public domain(s) to private mode? Only domain owners will be able to create new mailboxes on them.`)
        }
        confirmText={bulkModeTarget === 'public' ? (isZh ? '设为公开' : 'Make public') : (isZh ? '设为私有' : 'Make private')}
        cancelText={text.common.cancel}
        confirmDisabled={bulkModeTargets.length === 0 || scopeActionsPaused}
        confirmLoading={bulkUpdateMode.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          return bulkModeTarget && bulkModeTargets.length > 0
            ? bulkUpdateMode.mutateAsync({ targets: bulkModeTargets, mode: bulkModeTarget })
            : undefined;
        }}
        onCancel={() => {
          if (bulkUpdateMode.isPending) return;
          feedbackOriginRef.current = null;
          setBulkModeTarget(null);
        }}
      />
      <ConfirmModal
        open={bulkDeleteOpen}
        title={isZh ? `删除 ${selectedDomains.length} 个域名` : `Delete ${selectedDomains.length} domain(s)`}
        description={
          isZh
            ? `确认永久删除已选中的 ${selectedDomains.length} 个域名及其关联配置？此操作不可撤销。`
            : `Permanently delete ${selectedDomains.length} selected domain(s) and their associated settings? This action cannot be undone.`
        }
        confirmText={text.admin.domainHealth.delete}
        cancelText={text.common.cancel}
        danger
        confirmDisabled={selectedDomains.length === 0 || scopeActionsPaused}
        confirmLoading={bulkDeleteDomains.isPending}
        onConfirm={() => {
          if (scopeActionsPaused) return;
          return selectedDomains.length > 0 ? bulkDeleteDomains.mutateAsync(selectedDomains) : undefined;
        }}
        onCancel={() => {
          if (bulkDeleteDomains.isPending) return;
          feedbackOriginRef.current = null;
          setBulkDeleteOpen(false);
        }}
      />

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
          deleteRowRef.current = null;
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
