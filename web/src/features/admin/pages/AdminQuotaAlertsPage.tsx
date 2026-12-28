import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import {
  DataTable,
  DataTableViewOptions,
  IconButton,
  InfoTip,
  PaginationControls,
  SearchScopeNotice,
  SelectDropdown
} from '../../../components/shared';
import type { DataTableColumn, DataTableSortState } from '../../../components/shared';
import { Button } from '../../../components/ui';
import type { AdminQuotaAlert } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import { SeverityPill } from '../components/SeverityPill';
import {
  queryErrorMessage,
  quotaReasonLabel,
  quotaSummary
} from '../utils/adminFormatting';
import { useAdminQuotaAlertsQuery } from '../hooks/useAdminQueries';

const QUOTA_ALERT_PAGE_SIZE_OPTIONS = [8, 20, 50] as const;

type SeverityFilter = 'all' | 'critical' | 'warning';
type KindFilter = 'all' | 'user' | 'api_key';
type AlertSortOption = 'severity' | 'recent' | 'label';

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
  const queryClient = useQueryClient();
  const quotaAlertsUrlState = useTableUrlState({
    defaultPageSize: 8,
    pageParam: 'quotaPage',
    pageSizeParam: 'quotaPageSize',
    pageSizeOptions: QUOTA_ALERT_PAGE_SIZE_OPTIONS
  });
  const quotaAlerts = useAdminQuotaAlertsQuery(quotaAlertsUrlState.page, quotaAlertsUrlState.pageSize);
  const quotaPage = quotaAlerts.data;

  // 本地筛选、排序与显隐列状态
  const [search, setSearch] = useState('');
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [sortState, setSortState] = useState<DataTableSortState>({
    key: 'severity',
    direction: 'desc'
  });

  const refreshQuotaAlerts = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.quotaAlertsRoot });
  };

  const rawItems = useMemo(() => quotaPage?.items ?? [], [quotaPage?.items]);
  const quotaTotal = quotaPage?.total ?? rawItems.length;

  // 统计胶囊数据（严格只读展示）
  const stats = useMemo(() => {
    let criticalCount = 0;
    let userCount = 0;
    let apiKeyCount = 0;
    for (const item of rawItems) {
      if (item.severity === 'critical') criticalCount += 1;
      if (item.kind === 'user') userCount += 1;
      else if (item.kind === 'api_key') apiKeyCount += 1;
    }
    return { criticalCount, userCount, apiKeyCount };
  }, [rawItems]);

  const normalizedSearch = search.trim().toLowerCase();
  const hasActiveFilter =
    Boolean(normalizedSearch) || severityFilter !== 'all' || kindFilter !== 'all';

  const resetFilters = () => {
    setSearch('');
    setSeverityFilter('all');
    setKindFilter('all');
  };

  // 工具栏排序下拉值与表头排序联动
  const sortSelectValue: AlertSortOption | '' =
    sortState.key === 'severity'
      ? 'severity'
      : sortState.key === 'last-used'
        ? 'recent'
        : sortState.key === 'target'
          ? 'label'
          : '';

  const handleSortSelect = (next: string) => {
    if (next === 'recent') {
      setSortState({ key: 'last-used', direction: 'desc' });
    } else if (next === 'label') {
      setSortState({ key: 'target', direction: 'asc' });
    } else {
      setSortState({ key: 'severity', direction: 'desc' });
    }
  };

  // 客户端筛选与排序已加载预警
  const filteredItems = useMemo(() => {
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
  }, [kindFilter, normalizedSearch, rawItems, severityFilter, sortState]);

  // 均衡四列宽度与移动端卡片元信息，避免宽屏中间留白断层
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
        mobileTitle: true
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
        mobileBadge: true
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
        mobilePriority: 1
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
        mobilePriority: 2
      }
    ],
    [text]
  );

  const isFilteredEmpty = rawItems.length > 0 && filteredItems.length === 0;

  return (
    <AdminPageFrame title={text.page['admin-quota-alerts']}>
      <div className="admin-ledger-stack" id="admin-quota-alerts">
        <SearchScopeNotice
          missingSearchKeyword={quotaAlertsUrlState.missingSearchKeyword}
          queryScopeDegraded={quotaAlertsUrlState.queryScopeDegraded}
          onConfirmBroadenedScope={quotaAlertsUrlState.confirmBroadenedScope}
        />
        <div
          className="console-list-toolbar"
          role="toolbar"
          aria-label={text.admin.quotaAlerts.title}
        >
          {/* Row 1：左侧搜索与多维筛选，右侧排序 */}
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <label className="table-toolbar-search console-list-toolbar-search">
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={
                    isZh
                      ? '搜索对象、所属用户或原因...'
                      : 'Search target, owner, or reason...'
                  }
                  aria-label={
                    isZh ? '搜索配额预警对象或原因' : 'Search quota alerts'
                  }
                />
                {search ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => setSearch('')}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${severityFilter !== 'all' ? ' is-active' : ''}`}
                value={severityFilter}
                ariaLabel={isZh ? '按严重级别筛选' : 'Filter by severity'}
                onChange={(next) => setSeverityFilter(next as SeverityFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部级别' : 'All severities' },
                  { value: 'critical', label: isZh ? '严重超限' : 'Critical' },
                  { value: 'warning', label: isZh ? '接近上限' : 'Warning' }
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${kindFilter !== 'all' ? ' is-active' : ''}`}
                value={kindFilter}
                ariaLabel={isZh ? '按对象类型筛选' : 'Filter by target kind'}
                onChange={(next) => setKindFilter(next as KindFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部对象' : 'All targets' },
                  { value: 'user', label: isZh ? '用户账号' : 'Users' },
                  { value: 'api_key', label: isZh ? 'API 密钥' : 'API keys' }
                ]}
              />
              {hasActiveFilter ? (
                <button
                  type="button"
                  className="console-toolbar-reset"
                  onClick={resetFilters}
                >
                  {text.common.reset}
                </button>
              ) : null}
            </div>
            <div className="console-list-toolbar-right">
              <SelectDropdown
                size="sm"
                align="end"
                className={`console-toolbar-select${sortSelectValue !== 'severity' ? ' is-active' : ''}`}
                value={sortSelectValue}
                placeholder={isZh ? '按用量排序' : 'By usage'}
                ariaLabel={isZh ? '预警排序方式' : 'Sort quota alerts'}
                onChange={handleSortSelect}
                options={[
                  { value: 'severity', label: isZh ? '按严重度' : 'By severity' },
                  { value: 'recent', label: isZh ? '按最近活跃' : 'Most recent' },
                  { value: 'label', label: isZh ? '按名称' : 'By name' }
                ]}
              />
            </div>
          </div>

          {/* Row 2：无横向分割线，左侧彩色竖条只读统计胶囊，右侧帮助 + 视图 + 刷新 */}
          <div className="toolbar-selection-row">
            <div
              className="batch-stat-pills"
              aria-label={isZh ? '配额预警统计摘要' : 'Quota alerts summary'}
            >
              <span className={`batch-stat-pill ${quotaTotal > 0 ? 'is-warn' : 'is-good'}`}>
                <span>{isZh ? '当前预警' : 'Alerts'}</span>
                <span className="batch-stat-pill-value">{quotaTotal}</span>
              </span>
              <span className={`batch-stat-pill ${stats.criticalCount > 0 ? 'is-bad' : ''}`}>
                <span>{isZh ? '严重超限' : 'Critical'}</span>
                <span className="batch-stat-pill-value">{stats.criticalCount}</span>
              </span>
              <span className="batch-stat-pill is-primary">
                <span>{isZh ? '用户' : 'Users'}</span>
                <span className="batch-stat-pill-value">{stats.userCount}</span>
              </span>
              <span className="batch-stat-pill">
                <span>{isZh ? 'API 密钥' : 'API keys'}</span>
                <span className="batch-stat-pill-value">{stats.apiKeyCount}</span>
              </span>
              {hasActiveFilter ? (
                <span className="text-xs text-[var(--muted)] tabular-nums">
                  {isZh
                    ? `已匹配 ${filteredItems.length} / ${rawItems.length}`
                    : `Showing ${filteredItems.length} / ${rawItems.length}`}
                </span>
              ) : null}
            </div>
            <div className="console-list-toolbar-utils">
              <InfoTip
                wide
                text={
                  isZh
                    ? '监控接近或触发配额上限的用户与域名。'
                    : 'Monitor users and domains approaching or exceeding quota limits.'
                }
              />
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
                onClick={refreshQuotaAlerts}
                disabled={quotaAlerts.isFetching}
                className={quotaAlerts.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={15} />
              </IconButton>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.quotaAlerts.title}
            density="compact"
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
                  ? '当前所有用户与域名均在安全配额内。'
                  : 'All users and domains are currently within safe quota limits.'
            }
            emptyAction={
              isFilteredEmpty ? (
                <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                  {text.common.reset}
                </Button>
              ) : undefined
            }
            loading={quotaAlerts.isLoading}
            loadingLabel={text.common.loading}
            error={quotaAlerts.isError}
            errorLabel={queryErrorMessage(quotaAlerts.error, text.admin.quotaAlerts.empty)}
            retryLabel={text.common.retry}
            onRetry={() => quotaAlerts.refetch()}
            retryPending={quotaAlerts.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            sortState={sortState}
            onSortChange={(nextSort) => setSortState(nextSort)}
            rows={filteredItems.map((alert) => ({
              key: `${alert.kind}-${alert.id}`,
              cells: [
                <div className="admin-domain-cell">
                  <b>{alert.label}</b>
                  <small>{quotaAlertKindLabel(alert.kind, alert.owner, text)}</small>
                </div>,
                <SeverityPill severity={alert.severity}>{quotaReasonLabel(alert)}</SeverityPill>,
                quotaSummary(alert),
                relativeTime(alert.last_used_at)
              ]
            }))}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={quotaPage?.page || quotaAlertsUrlState.page}
            totalPages={quotaPage?.total_pages || 1}
            totalItems={quotaPage?.total}
            onPageChange={quotaAlertsUrlState.setPage}
            rowsPerPage={quotaAlertsUrlState.pageSize}
            rowsPerPageOptions={[...QUOTA_ALERT_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={quotaAlertsUrlState.setPageSize}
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
