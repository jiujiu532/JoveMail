import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, Search, ShieldCheck } from 'lucide-react';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import {
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
} from '../../../components/shared';
import type { DataTableColumn, DataTableSortState, DataWorkbenchStatItem } from '../../../components/shared';
import { Button } from '../../../components/ui';
import type { AdminQuotaAlert } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';
import { SeverityPill } from '../components/SeverityPill';
import {
  queryErrorMessage,
  quotaReasonLabel,
  quotaSummary,
} from '../utils/adminFormatting';
import {
  fetchAdminQuotaAlerts,
  type AdminQuotaAlertsResponse,
} from '../services/adminService';

type SeverityFilter = 'all' | 'critical' | 'warning';
type KindFilter = 'all' | 'user' | 'api_key';
type AlertSortKey = 'severity' | 'last-used' | 'usage' | 'target';

type QuotaAlertFilters = {
  severity: SeverityFilter;
  kind: KindFilter;
};

const DEFAULT_ALERT_FILTERS: QuotaAlertFilters = {
  severity: 'all',
  kind: 'all',
};

const ALERT_FILTER_OPTIONS = {
  severity: ['all', 'critical', 'warning'] as const,
  kind: ['all', 'user', 'api_key'] as const,
};

const ALERT_SORT_KEYS: readonly AlertSortKey[] = ['severity', 'last-used', 'usage', 'target'];

/** 额度告警各排序字段的语义默认方向（对象名称默认升序，严重度/用量/最近活跃默认降序） */
function defaultAlertSortDirection(sortKey: string): 'asc' | 'desc' {
  return sortKey === 'target' ? 'asc' : 'desc';
}

/** 计算配额占比（取日用量与总用量比例的较大值，供用量列排序） */
function quotaUsageRatio(alert: AdminQuotaAlert): number {
  const dailyRatio = alert.daily_limit > 0 ? alert.used_today / alert.daily_limit : 0;
  const totalRatio = alert.total_limit > 0 ? alert.total_used / alert.total_limit : 0;
  return Math.max(dailyRatio, totalRatio);
}

/** 严重度权重：critical 高于 warning */
function severityRank(severity: AdminQuotaAlert['severity']): number {
  return severity === 'critical' ? 2 : 1;
}

export function AdminQuotaAlertsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const user = useSessionUser();
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';
  const [resetVersion, setResetVersion] = useState(0);

  // A13 接入统一工作台与 Q7 隐私搜索：严格不提供虚构创建时间选择器
  const urlState = useTableUrlState<QuotaAlertFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageParam: 'quotaPage',
    pageSizeParam: 'quotaPageSize',
    searchParam: 'q',
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultFilters: DEFAULT_ALERT_FILTERS,
    filterOptions: ALERT_FILTER_OPTIONS,
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'severity',
    defaultDirection: 'desc',
    defaultDirectionForSort: defaultAlertSortDirection,
    sortOptions: ALERT_SORT_KEYS,
  });

  const severityFilter = urlState.filters.severity;
  const kindFilter = urlState.filters.kind;
  const sortState: DataTableSortState = useMemo(
    () => ({
      key: urlState.sort || 'severity',
      direction: urlState.direction,
    }),
    [urlState.direction, urlState.sort]
  );

  // 按账号与完整服务端查询条件隔离查询键（不使用跨页/跨账号 keepPreviousData），保留 queryKeys.admin.quotaAlertsRoot 首项兼容 T04 授权隔离
  const quotaAlerts = useQuery<AdminQuotaAlertsResponse>({
    queryKey: [
      ...queryKeys.admin.quotaAlertsRoot,
      accountScope,
      urlState.page,
      urlState.pageSize,
      urlState.search,
      severityFilter,
      kindFilter,
      sortState.key,
      sortState.direction,
    ],
    queryFn: ({ signal }) =>
      fetchAdminQuotaAlerts(urlState.page, urlState.pageSize, {
        q: urlState.search,
        severity: severityFilter,
        kind: kindFilter,
        sort: sortState.key,
        direction: sortState.direction,
        signal,
      }),
    retry: false,
    staleTime: 30_000,
  });
  const quotaPage = quotaAlerts.data;

  // 越界页码自动用 replace 纠回最后有效页（排除占位过渡态）
  useEffect(() => {
    if (quotaAlerts.isFetching || quotaAlerts.isError || quotaAlerts.isPlaceholderData || !quotaPage) {
      return;
    }
    const lastValidPage = Math.max(1, quotaPage.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [quotaAlerts.isError, quotaAlerts.isFetching, quotaAlerts.isPlaceholderData, quotaPage, urlState]);

  const rawItems = useMemo(() => quotaPage?.items ?? [], [quotaPage?.items]);
  const normalizedSearch = urlState.search.trim().toLowerCase();
  const hasQueryFilter =
    Boolean(normalizedSearch) || severityFilter !== 'all' || kindFilter !== 'all';
  const hasActiveFilter =
    hasQueryFilter || urlState.missingSearchKeyword || urlState.queryScopeDegraded;

  const statsUnavailable =
    quotaAlerts.isError || quotaAlerts.isPlaceholderData || (quotaAlerts.isLoading && !quotaPage);
  const isRefreshing = quotaAlerts.isFetching && !quotaAlerts.isLoading && Boolean(quotaPage);
  const hasServerSummary = Boolean(quotaPage?.summary);
  // 服务端返回 summary（T06 真实查询/统计）时 100% 信任服务端跨页筛选、排序与汇总；仅旧 mock 无 summary 时保留本地兜底
  const usesLocalFallback = !hasServerSummary;
  const isCompleteUnfilteredSinglePage = Boolean(
    quotaPage &&
      !statsUnavailable &&
      (quotaPage.page || urlState.page) === 1 &&
      (quotaPage.total_pages || 1) <= 1 &&
      rawItems.length === quotaPage.total &&
      !hasQueryFilter
  );
  // Q23b / T05.2：仅当服务端提供全量 summary 或已证实单页即为完整无过滤全集时展示分项数值，绝不用单页切片冒充全集
  const canShowCompleteBreakdown = !statsUnavailable && (hasServerSummary || isCompleteUnfilteredSinglePage);

  // 统计胶囊数据（严格只读展示，中英文全部明确带单位；失败/不可用或单页切片时显式标「—」，零匹配真实显示 0）
  const statItems = useMemo<DataWorkbenchStatItem[]>(() => {
    let criticalCount = 0;
    let userCount = 0;
    let apiKeyCount = 0;
    for (const item of rawItems) {
      if (item.severity === 'critical') criticalCount += 1;
      if (item.kind === 'user') userCount += 1;
      else if (item.kind === 'api_key') apiKeyCount += 1;
    }
    const quotaTotal = statsUnavailable
      ? null
      : hasServerSummary
        ? (quotaPage?.summary?.total ?? quotaPage?.total ?? null)
        : (quotaPage?.total ?? null);
    const criticalValue = !canShowCompleteBreakdown
      ? null
      : hasServerSummary
        ? (quotaPage?.summary?.critical ?? null)
        : criticalCount;
    const userValue = !canShowCompleteBreakdown
      ? null
      : hasServerSummary
        ? (quotaPage?.summary?.user ?? null)
        : userCount;
    const apiKeyValue = !canShowCompleteBreakdown
      ? null
      : hasServerSummary
        ? (quotaPage?.summary?.api_key ?? null)
        : apiKeyCount;

    return [
      {
        key: 'total',
        label: isZh ? '当前预警' : 'Alerts',
        value: quotaTotal,
        tone: quotaTotal && quotaTotal > 0 ? 'warn' : 'good',
        unit: isZh ? '项' : 'alerts',
      },
      {
        key: 'critical',
        label: isZh ? '严重超限' : 'Critical',
        value: criticalValue,
        tone: criticalValue && criticalValue > 0 ? 'bad' : 'neutral',
        unit: isZh ? '项' : 'alerts',
      },
      {
        key: 'user',
        label: isZh ? '用户对象' : 'Users',
        value: userValue,
        tone: 'primary',
        unit: isZh ? '人' : 'users',
      },
      {
        key: 'api_key',
        label: isZh ? 'API 密钥' : 'API keys',
        value: apiKeyValue,
        tone: 'neutral',
        unit: isZh ? '个' : 'keys',
      },
    ];
  }, [
    canShowCompleteBreakdown,
    hasServerSummary,
    isZh,
    quotaPage?.summary,
    quotaPage?.total,
    rawItems,
    statsUnavailable,
  ]);

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const handleSortSelect = (next: string) => {
    const nextKey: AlertSortKey = ALERT_SORT_KEYS.includes(next as AlertSortKey)
      ? (next as AlertSortKey)
      : 'severity';
    urlState.setSort(nextKey, defaultAlertSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = sortState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(sortState.key, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortState.key !== 'severity' || sortState.direction !== 'desc';

  // 服务端提供 summary 时直接使用服务端跨页筛选/排序结果，禁止前端二次过滤与重排；仅旧 mock 无 summary 时走本地兜底
  const displayedItems = useMemo(() => {
    if (!usesLocalFallback) {
      return rawItems;
    }
    const matched = rawItems.filter((alert) => {
      if (severityFilter !== 'all' && alert.severity !== severityFilter) return false;
      if (kindFilter !== 'all' && alert.kind !== kindFilter) return false;
      if (!normalizedSearch) return true;
      const reasonText = quotaReasonLabel(alert).toLowerCase();
      return (
        alert.label.toLowerCase().includes(normalizedSearch) ||
        (alert.owner || '').toLowerCase().includes(normalizedSearch) ||
        alert.reason.toLowerCase().includes(normalizedSearch) ||
        reasonText.includes(normalizedSearch)
      );
    });

    const factor = sortState.direction === 'asc' ? 1 : -1;
    return [...matched].sort((a, b) => {
      let diff = 0;
      if (sortState.key === 'severity') {
        diff = severityRank(a.severity) - severityRank(b.severity);
        if (diff === 0) diff = quotaUsageRatio(a) - quotaUsageRatio(b);
      } else if (sortState.key === 'last-used') {
        const aTime = a.last_used_at ? Date.parse(a.last_used_at) || 0 : 0;
        const bTime = b.last_used_at ? Date.parse(b.last_used_at) || 0 : 0;
        diff = aTime - bTime;
      } else if (sortState.key === 'usage') {
        diff = quotaUsageRatio(a) - quotaUsageRatio(b);
        if (diff === 0) diff = a.used_today + a.total_used - (b.used_today + b.total_used);
      } else if (sortState.key === 'target') {
        diff = a.label.localeCompare(b.label);
      }
      if (diff !== 0) return diff * factor;
      return a.label.localeCompare(b.label) || a.id - b.id;
    });
  }, [kindFilter, normalizedSearch, rawItems, severityFilter, sortState, usesLocalFallback]);

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'target',
        header: text.admin.quotaAlerts.colTarget,
        viewLabel: text.admin.quotaAlerts.colTarget,
        width: '36%',
        minWidth: '14rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      {
        key: 'severity',
        header: text.admin.quotaAlerts.colSeverity,
        viewLabel: text.admin.quotaAlerts.colSeverity,
        align: 'center',
        width: '18%',
        minWidth: '9rem',
        hideable: true,
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'usage',
        header: text.admin.quotaAlerts.colUsage,
        viewLabel: text.admin.quotaAlerts.colUsage,
        align: 'right',
        width: '28%',
        minWidth: '12rem',
        hideable: true,
        sortable: true,
        cellClassName: 'tabular-nums',
        mobilePriority: 1,
      },
      {
        key: 'last-used',
        header: text.admin.quotaAlerts.colLastUsed,
        viewLabel: text.admin.quotaAlerts.colLastUsed,
        align: 'right',
        width: '18%',
        minWidth: '8.5rem',
        hideable: true,
        sortable: true,
        cellClassName: 'tabular-nums',
        mobilePriority: 2,
      },
    ],
    [text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-quota-alerts',
    mode: 'admin',
    userId: user?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'compact',
  });

  const isFilteredEmpty = hasActiveFilter && displayedItems.length === 0;
  const isSinglePageFilteredEmpty =
    usesLocalFallback &&
    isFilteredEmpty &&
    Boolean(quotaPage) &&
    (quotaPage?.total_pages || 1) <= 1;

  const effectivePage =
    quotaAlerts.isError || isSinglePageFilteredEmpty ? 1 : (quotaPage?.page || urlState.page);
  const effectiveTotalPages =
    quotaAlerts.isError || isSinglePageFilteredEmpty
      ? 1
      : Math.max(1, quotaPage?.total_pages || 1);
  const effectiveTotalItems = quotaAlerts.isError
    ? undefined
    : isSinglePageFilteredEmpty
      ? 0
      : hasServerSummary
        ? (quotaPage?.summary?.total ?? quotaPage?.total)
        : quotaPage?.total;

  return (
    <AdminPageFrame title={text.page['admin-quota-alerts']}>
      <div className="admin-ledger-stack dwb-workspace" id="admin-quota-alerts">
        <DataWorkbenchToolbar
          ariaLabel={text.admin.quotaAlerts.title}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          search={{
            value: urlState.search,
            onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
            resetVersion,
            placeholder: isZh
              ? '搜索对象、所属用户、ID 或原因码...'
              : 'Search target, owner, ID, or reason code...',
            ariaLabel: isZh ? '搜索配额预警对象或原因' : 'Search quota alerts',
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${severityFilter !== 'all' ? ' is-active' : ''}`}
                value={severityFilter}
                ariaLabel={isZh ? '按严重级别筛选' : 'Filter by severity'}
                onChange={(next) => urlState.setFilter('severity', next as SeverityFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部级别' : 'All severities' },
                  { value: 'critical', label: isZh ? '严重超限' : 'Critical' },
                  { value: 'warning', label: isZh ? '接近上限' : 'Warning' },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${kindFilter !== 'all' ? ' is-active' : ''}`}
                value={kindFilter}
                ariaLabel={isZh ? '按对象类型筛选' : 'Filter by target kind'}
                onChange={(next) => urlState.setFilter('kind', next as KindFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部对象' : 'All targets' },
                  { value: 'user', label: isZh ? '用户账号' : 'Users' },
                  { value: 'api_key', label: isZh ? 'API 密钥' : 'API keys' },
                ]}
              />
            </>
          }
          hasActiveFilters={hasActiveFilter}
          onReset={handleResetAll}
          resetLabel={text.common.reset}
          stats={statItems}
          statsAriaLabel={isZh ? '配额预警统计摘要' : 'Quota alerts summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '预警统计不可用' : 'Alert stats unavailable'}
          statsExtra={
            <>
              {!statsUnavailable && usesLocalFallback && hasQueryFilter ? (
                <span className="text-xs text-[var(--muted)] tabular-nums">
                  {isZh
                    ? `本页匹配 ${displayedItems.length} / ${rawItems.length}`
                    : `Matched ${displayedItems.length} / ${rawItems.length}`}
                </span>
              ) : null}
              <InfoTip
                wide
                text={
                  isZh
                    ? '实时监控接近或触发配额上限的用户与密钥（当前状态无告警创建时间）。'
                    : 'Real-time monitor for users and API keys approaching or exceeding quota limits.'
                }
              />
            </>
          }
          refreshing={isRefreshing}
          sortControl={
            <div className="inline-flex items-center gap-1">
              <SelectDropdown
                size="sm"
                align="end"
                className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
                value={sortState.key}
                ariaLabel={isZh ? '预警排序方式' : 'Sort quota alerts'}
                onChange={handleSortSelect}
                options={[
                  { value: 'severity', label: isZh ? '按严重度' : 'By severity' },
                  { value: 'usage', label: isZh ? '按用量占比' : 'By usage' },
                  { value: 'last-used', label: isZh ? '按最近活跃' : 'Most recent' },
                  { value: 'target', label: isZh ? '按名称' : 'By name' },
                ]}
              />
              <button
                type="button"
                data-sort-direction-toggle="true"
                data-direction={sortState.direction}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-[0.45rem] border bg-[var(--panel)] transition-colors hover:text-[var(--foreground)] ${
                  isNonDefaultSort
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-[var(--border)] text-[var(--muted)]'
                }`}
                title={
                  sortState.direction === 'asc'
                    ? isZh
                      ? '当前升序，点击切换为降序'
                      : 'Ascending — switch to descending'
                    : isZh
                      ? '当前降序，点击切换为升序'
                      : 'Descending — switch to ascending'
                }
                aria-label={
                  sortState.direction === 'asc'
                    ? isZh
                      ? '切换为降序'
                      : 'Switch sort order to descending'
                    : isZh
                      ? '切换为升序'
                      : 'Switch sort order to ascending'
                }
                onClick={handleToggleSortDirection}
              >
                {sortState.direction === 'asc' ? (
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
            void quotaAlerts.refetch();
          }}
          refreshDisabled={quotaAlerts.isLoading}
          refreshLabel={text.admin.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.quotaAlerts.title}
            density={viewPrefs.density}
            emptyLabel={
              isFilteredEmpty
                ? isZh
                  ? '没有符合筛选条件的额度预警'
                  : 'No matching quota alerts'
                : text.admin.quotaAlerts.empty
            }
            emptyTone={isFilteredEmpty ? 'neutral' : 'ok'}
            emptyIcon={
              isFilteredEmpty ? (
                <Search size={18} strokeWidth={1.65} />
              ) : (
                <ShieldCheck size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              isFilteredEmpty
                ? isZh
                  ? '尝试调整搜索关键词、严重级别或对象类型。'
                  : 'Try adjusting the search query, severity, or target filter.'
                : isZh
                  ? '当前所有用户与密钥均在安全配额内。'
                  : 'All users and API keys are currently within safe quota limits.'
            }
            emptyAction={
              isFilteredEmpty ? (
                <Button type="button" size="sm" variant="secondary" onClick={handleResetAll}>
                  {text.common.reset}
                </Button>
              ) : undefined
            }
            loading={quotaAlerts.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={quotaAlerts.isError}
            errorLabel={queryErrorMessage(quotaAlerts.error, text.common.loadFailed)}
            retryLabel={text.common.retry}
            onRetry={() => {
              void quotaAlerts.refetch();
            }}
            retryPending={quotaAlerts.isFetching}
            columns={columns}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            sortState={sortState}
            onSortChange={(nextSort) => {
              const nextDirection =
                nextSort.key === sortState.key
                  ? nextSort.direction
                  : defaultAlertSortDirection(nextSort.key);
              urlState.setSort(nextSort.key, nextDirection, { resetPage: true });
            }}
            rows={displayedItems.map((alert) => ({
              key: `${alert.kind}-${alert.id}`,
              cells: [
                <div className="admin-domain-cell" key="target">
                  <b>{alert.label}</b>
                  <small>{quotaAlertKindLabel(alert.kind, alert.owner, text)}</small>
                </div>,
                <SeverityPill key="severity" severity={alert.severity}>
                  {quotaReasonLabel(alert)}
                </SeverityPill>,
                quotaSummary(alert),
                relativeTime(alert.last_used_at),
              ],
            }))}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={effectivePage}
            totalPages={effectiveTotalPages}
            totalItems={effectiveTotalItems}
            disabled={quotaAlerts.isError}
            onPageChange={urlState.setPage}
            rowsPerPage={urlState.pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>
    </AdminPageFrame>
  );
}

export function quotaAlertKindLabel(
  kind: string,
  owner: string | undefined,
  text: ReturnType<typeof useText>
) {
  if (kind === 'api_key') {
    return owner
      ? text.admin.quotaAlerts.kindAPIKeyWithOwner.replace('{owner}', owner)
      : text.admin.quotaAlerts.kindAPIKey;
  }
  return text.admin.quotaAlerts.kindUser;
}
