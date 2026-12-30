import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Award, Loader2, SearchX, ShieldAlert, Unlock, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  BulkActionDock,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  DialogShell,
  IconButton,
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
import { useTableSelection } from '../../../hooks/useTableSelection';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import {
  executeAdminDonateUnblock,
  listAdminDonateLedgers,
  previewAdminDonateUnblock,
  unblockDonateUser,
} from '../../donate/api';
import {
  awardText,
  type DonateLedger,
  type DonateLedgerFilterPayload,
  type DonateUnblockPreviewResponse,
} from '../../donate/types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';
import { ExportHistoryDrawer, ExportSplitButton, useTableExport } from '../../exports';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';
import '../../../styles/data-workspace.css';

type StatusFilter = 'all' | 'active' | 'exited_mx' | 'exited_admin' | 'exited_user';
type ViolationFilter = 'all' | 'none' | 'active' | 'released' | 'expired' | 'blocked';
type EventFilter = 'all' | 'cooling' | 'qualified' | 'granted' | 'paused' | 'exited';
type LedgerSortKey = 'created_at' | 'id' | 'domain' | 'user_id' | 'reward_cents';

type DonateLedgerFilters = {
  status: StatusFilter;
  violation: ViolationFilter;
  event: EventFilter;
};

const DEFAULT_LEDGER_FILTERS: DonateLedgerFilters = {
  status: 'all',
  violation: 'all',
  event: 'all',
};

const LEDGER_FILTER_OPTIONS = {
  status: ['all', 'active', 'exited_mx', 'exited_admin', 'exited_user'] as const,
  violation: ['all', 'none', 'active', 'released', 'expired', 'blocked'] as const,
  event: ['all', 'cooling', 'qualified', 'granted', 'paused', 'exited'] as const,
};

const LEDGER_SORT_KEYS: readonly LedgerSortKey[] = [
  'created_at',
  'id',
  'domain',
  'user_id',
  'reward_cents',
];

const SORT_KEY_TO_COLUMN_KEY: Record<LedgerSortKey, string> = {
  created_at: 'created',
  id: 'created',
  domain: 'domain',
  user_id: 'user',
  reward_cents: 'reward',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, LedgerSortKey> = {
  user: 'user_id',
  domain: 'domain',
  reward: 'reward_cents',
  created: 'created_at',
};

const DONATE_LEDGER_EXPORT_COLUMN_KEY_MAP: Readonly<Record<string, string | null>> = {
  select: null,
  user: 'user_email',
  domain: 'domain',
  stage: null,
  reward: 'reward_cents',
  violation: null,
  status: 'status',
  created: 'created_at',
  actions: null,
};

/**
 * A10 捐域奖励账本独立页（奖励配置已拆至 A11 AdminDomainRewardsSettingsPage）：
 * - 接入 T05 工作台（创建时间、手动提交搜索、状态/违规/事件筛选、50/200/500 分页、服务端跨页汇总）
 * - 支持行内单人解封（仅 user_blocked 可用）、勾选后底部「解封所选」与工具栏「解封匹配」三档去重解封
 * - 移除旧页内 SegmentedTabs 与右侧手动输入用户 ID 解封框，搜索框回车绝不触发解封。
 */
export function AdminDomainRewardsPage() {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const user = useSessionUser();
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';
  const queryClient = useQueryClient();

  const urlState = useTableUrlState<DonateLedgerFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_LEDGER_FILTERS,
    filterOptions: LEDGER_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: LEDGER_SORT_KEYS,
  });

  const [resetVersion, setResetVersion] = useState(0);
  const [singleTarget, setSingleTarget] = useState<DonateLedger | null>(null);
  const [bulkPreview, setBulkPreview] = useState<{
    data: DonateUnblockPreviewResponse;
    epoch: number;
  } | null>(null);

  const sortKey: LedgerSortKey = LEDGER_SORT_KEYS.includes(urlState.sort as LedgerSortKey)
    ? (urlState.sort as LedgerSortKey)
    : 'created_at';

  const ledgers = useQuery({
    queryKey: [
      ...queryKeys.admin.donateLedgersRoot,
      accountScope,
      urlState.filters.status,
      urlState.filters.violation,
      urlState.filters.event,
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
      if (urlState.filters.status !== 'all') params.set('status', urlState.filters.status);
      if (urlState.filters.violation !== 'all') params.set('violation', urlState.filters.violation);
      if (urlState.filters.event !== 'all') params.set('event', urlState.filters.event);
      if (urlState.search.trim()) params.set('q', urlState.search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return listAdminDonateLedgers(params, { signal });
    },
  });

  useEffect(() => {
    if (ledgers.isFetching || ledgers.isError || !ledgers.data) return;
    const lastValidPage = Math.max(1, ledgers.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [ledgers.data, ledgers.isError, ledgers.isFetching, urlState]);

  const ledgerItems = useMemo(() => ledgers.data?.items ?? [], [ledgers.data?.items]);
  const pageItemIds = useMemo(() => ledgerItems.map((row) => row.id), [ledgerItems]);
  const eligibleMatchingUsers =
    ledgers.data?.eligible_counts?.unblock_users ??
    ledgers.data?.summary?.eligible_unblock_users ??
    null;

  // T16 口径防混：导出计数严格采用账本总条数 summary.total / total，绝不混用批量解封去重人数 eligible_unblock_users
  const exportMatchingCount = useMemo(() => {
    if (ledgers.isError || ledgers.isPlaceholderData || !ledgers.data) {
      return null;
    }
    if (ledgers.data.summary?.total !== undefined) {
      return ledgers.data.summary.total;
    }
    return ledgers.data.total;
  }, [ledgers.data, ledgers.isError, ledgers.isPlaceholderData]);

  const scopeKey = [
    accountScope,
    urlState.page,
    urlState.pageSize,
    urlState.search,
    urlState.filters.status,
    urlState.filters.violation,
    urlState.filters.event,
    urlState.createdFrom,
    urlState.createdBefore,
    sortKey,
    urlState.direction,
  ].join('|');

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: eligibleMatchingUsers,
    scopeKey,
    loading: ledgers.isLoading || ledgers.isFetching,
    error: ledgers.isError,
    isPlaceholderData: ledgers.isPlaceholderData,
    scopeActionsPaused: urlState.scopeActionsPaused,
    onMembersInvalidated: () => {
      setBulkPreview(null);
      toast.info(
        isZh
          ? '本页账本记录已变化，已自动清空选择。'
          : 'Ledger rows changed; selection was cleared automatically.'
      );
    },
  });

  const buildFilterPayload = useCallback((): DonateLedgerFilterPayload => {
    const filters: DonateLedgerFilterPayload = {};
    if (urlState.filters.status !== 'all') filters.status = urlState.filters.status;
    if (urlState.filters.violation !== 'all') filters.violation = urlState.filters.violation;
    if (urlState.filters.event !== 'all') filters.event = urlState.filters.event;
    if (urlState.search.trim()) filters.q = urlState.search.trim();
    if (urlState.createdFrom) filters.created_from = urlState.createdFrom;
    if (urlState.createdBefore) filters.created_before = urlState.createdBefore;
    return filters;
  }, [
    urlState.createdBefore,
    urlState.createdFrom,
    urlState.filters.event,
    urlState.filters.status,
    urlState.filters.violation,
    urlState.search,
  ]);

  const singleUnblock = useMutation({
    mutationFn: (userId: number) => unblockDonateUser(userId),
    onSuccess: (res) => {
      toast.success(
        isZh
          ? `已解除用户 #${res.user_id} 全部 ${res.released_violations} 条有效违规`
          : `Released ${res.released_violations} active violation(s) for user #${res.user_id}`
      );
      setSingleTarget(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateLedgersRoot });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  const previewMutation = useMutation({
    mutationFn: async ({ mode, epoch }: { mode: 'selected' | 'matching'; epoch: number }) => {
      const data =
        mode === 'selected'
          ? await previewAdminDonateUnblock({
              scope_mode: 'selected',
              ledger_ids: selection.selectedIds,
            })
          : await previewAdminDonateUnblock({
              scope_mode: 'matching',
              filters: buildFilterPayload(),
            });
      return { data, epoch };
    },
    onSuccess: ({ data, epoch }) => {
      setBulkPreview({ data, epoch });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  const executeBulkUnblock = useMutation({
    mutationFn: (token: string) => executeAdminDonateUnblock(token),
    onSuccess: (res) => {
      setBulkPreview(null);
      selection.clearSelection();
      const summaryMsg = isZh
        ? `批量解封完成：成功 ${res.succeeded_users} 人（解除 ${res.released_violations} 条违规），跳过 ${res.skipped_users} 人，失败 ${res.failed_users} 人。`
        : `Bulk unblock finished: ${res.succeeded_users} succeeded (${res.released_violations} violations released), ${res.skipped_users} skipped, ${res.failed_users} failed.`;
      if (res.failed_users > 0) {
        toast.warning(summaryMsg);
      } else {
        toast.success(summaryMsg);
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateLedgersRoot });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  const releaseHint = isZh
    ? '按用户解除其全站全部仍有效的捐赠违规记录，保留违规历史、登录态与其他权限。'
    : 'Releases all active donation violations for the user across the site while preserving history, login session, and other permissions.';

  const statusBadge = (value: string) => {
    if (value === 'active') {
      return <span className="status-pill status-ok">{text.adminDomainRewards.statusActive}</span>;
    }
    if (value === 'exited_mx') {
      return <span className="status-pill status-bad">{text.adminDomainRewards.statusMx}</span>;
    }
    if (value === 'exited_admin') {
      return <span className="status-pill status-warn">{text.adminDomainRewards.statusAdmin}</span>;
    }
    if (value === 'exited_user') {
      return <span className="status-pill">{text.adminDomainRewards.statusUser}</span>;
    }
    return <span className="status-pill">{value}</span>;
  };

  const stageLabel = (stage?: string) => {
    if (stage === 'junior') return <span className="mail-inline-chip">{text.donate.stageJunior}</span>;
    if (stage === 'middle') return <span className="mail-inline-chip">{text.donate.stageMiddle}</span>;
    if (stage === 'senior') return <span className="mail-inline-chip">{text.donate.stageSenior}</span>;
    return <span className="text-xs text-[var(--muted)]">{stage || '—'}</span>;
  };

  const isBusy =
    singleUnblock.isPending || previewMutation.isPending || executeBulkUnblock.isPending;
  const scopeActionsPaused = urlState.scopeActionsPaused;
  const rowSelectionDisabled =
    isBusy ||
    ledgers.isLoading ||
    ledgers.isFetching ||
    ledgers.isPlaceholderData ||
    ledgers.isError ||
    scopeActionsPaused;
  const selectAllDisabled = ledgerItems.length === 0 || rowSelectionDisabled;

  const selectedEligibleUserCount = useMemo(() => {
    const eligibleUsers = new Set<number>();
    for (const row of ledgerItems) {
      if (selection.isSelected(row.id) && row.user_blocked && row.user_id) {
        eligibleUsers.add(row.user_id);
      }
    }
    return eligibleUsers.size;
  }, [ledgerItems, selection]);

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
              disabled={selectAllDisabled}
              onChange={selection.toggleAllOnPage}
              aria-label={isZh ? '全选本页账本' : 'Select all ledgers on this page'}
            />
          </label>
        ),
      },
      { key: 'user', header: text.adminDomainRewards.colUser, minWidth: '10rem', sortable: true },
      {
        key: 'domain',
        header: text.adminDomainRewards.colDomain,
        minWidth: '11rem',
        hideable: false,
        sortable: true,
      },
      { key: 'stage', header: isZh ? '入池档位' : 'Entry level', width: '6rem' },
      { key: 'reward', header: isZh ? '锁定奖励' : 'Locked reward', minWidth: '11rem', sortable: true },
      { key: 'violation', header: isZh ? '违规与封禁状态' : 'Violation / Block', minWidth: '12rem' },
      { key: 'status', header: text.adminDomainRewards.colStatus, width: '7.5rem' },
      { key: 'created', header: isZh ? '创建时间' : 'Created', width: '8.5rem', sortable: true },
      {
        key: 'actions',
        role: 'actions',
        header: text.adminDomainRewards.colAction,
        align: 'right',
        width: '7rem',
        hideable: false,
      },
    ],
    [isZh, selectAllDisabled, selection, text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-donate-ledgers',
    mode: 'admin',
    userId: user?.id ?? null,
    columns,
    defaultDensity: 'compact',
  });

  const effectivePage = ledgers.isError ? 1 : ledgers.data?.page || urlState.page;
  const getExportFilters = useCallback(
    (): Record<string, unknown> => ({ ...buildFilterPayload() }),
    [buildFilterPayload]
  );
  const getExportQueryMeta = useCallback(
    () => ({
      page: effectivePage,
      perPage: urlState.pageSize,
      sort: sortKey,
      direction: urlState.direction,
    }),
    [effectivePage, sortKey, urlState.direction, urlState.pageSize]
  );

  const exportModel = useTableExport({
    resource: 'admin_donate_ledgers',
    columnOrder: viewPrefs.columnOrder,
    hiddenColumnKeys: viewPrefs.hiddenColumnKeys,
    columnKeyMap: DONATE_LEDGER_EXPORT_COLUMN_KEY_MAP,
    getFilters: getExportFilters,
    getQueryMeta: getExportQueryMeta,
    selectedIds: selection.selectedIds,
    matchingCount: exportMatchingCount,
    scopeActionsPaused,
  });

  const rows: DataTableRow[] = ledgerItems.map((row) => {
    const activeCount = row.active_violation_count ?? 0;
    const exitLimit = row.exit_limit ?? ledgers.data?.exit_limit ?? 3;
    const canSingleUnblock = Boolean(row.user_blocked && row.user_id);
    return {
      key: row.id,
      selected: selection.isSelected(row.id),
      cells: [
        <label key="select" className="table-select">
          <input
            type="checkbox"
            checked={selection.isSelected(row.id)}
            disabled={rowSelectionDisabled}
            onChange={(event) =>
              selection.toggleRow(row.id, { shiftKey: (event.nativeEvent as MouseEvent).shiftKey })
            }
            aria-label={isZh ? `选择账本 #${row.id}` : `Select ledger #${row.id}`}
          />
        </label>,
        <div key="user" className="grid gap-0.5">
          <span className="font-mono text-xs">#{row.user_id}</span>
          {row.user_email ? (
            <span className="truncate text-xs text-[var(--muted)]">{row.user_email}</span>
          ) : null}
        </div>,
        <span key="domain" className="font-medium">
          {row.domain}
        </span>,
        <span key="stage">{stageLabel(row.stage)}</span>,
        <span key="reward" className="tabular-nums text-xs">
          {row.reward_eligible ? awardText(row, isZh) : '—'}{' '}
          {row.granted_at
            ? isZh
              ? '已发放'
              : 'Granted'
            : row.qualified_at && row.reward_eligible
              ? isZh
                ? '待发放'
                : 'Pending'
              : null}
        </span>,
        <div key="violation" className="grid gap-0.5 text-xs tabular-nums">
          <div className="flex flex-wrap items-center gap-1.5">
            {row.user_blocked ? (
              <span className="status-pill status-bad">
                {isZh ? `已封禁 (${activeCount}/${exitLimit})` : `Blocked (${activeCount}/${exitLimit})`}
              </span>
            ) : activeCount > 0 ? (
              <span className="status-pill status-warn">
                {isZh ? `未达阈值 (${activeCount}/${exitLimit})` : `Below limit (${activeCount}/${exitLimit})`}
              </span>
            ) : (
              <span className="text-[var(--muted)]">{isZh ? '正常 (0)' : 'Clear (0)'}</span>
            )}
          </div>
          {row.violation ? (
            <span className="text-[var(--muted)]">
              {row.violation.reason === 'exited_mx'
                ? isZh
                  ? 'MX 逾期'
                  : 'MX exit'
                : isZh
                  ? '提前撤回'
                  : 'Early exit'}{' '}
              ·{' '}
              {row.violation.released_at
                ? isZh
                  ? '已解除'
                  : 'Released'
                : `${isZh ? '到期 ' : 'Expires '}${new Date(row.violation.expires_at).toLocaleDateString()}`}
            </span>
          ) : null}
        </div>,
        <span key="status">
          {row.status === 'active' && row.suspended_at ? (
            <span className="status-pill status-warn">{isZh ? '暂停供应' : 'Paused'}</span>
          ) : (
            statusBadge(row.status)
          )}
        </span>,
        <span key="created" className="text-xs tabular-nums text-[var(--muted)]">
          {row.created_at ? new Date(row.created_at).toLocaleDateString() : '—'}
        </span>,
        canSingleUnblock ? (
          <Button
            key="unblock"
            type="button"
            variant="ghost"
            size="sm"
            data-ledger-single-unblock={row.id}
            leadingIcon={<Unlock size={13} aria-hidden="true" />}
            disabled={isBusy}
            onClick={() => setSingleTarget(row)}
          >
            {text.adminDomainRewards.unblock}
          </Button>
        ) : (
          <span
            key="none"
            className="text-xs text-[var(--muted)]"
            title={
              activeCount > 0
                ? isZh
                  ? `当前有效违规 ${activeCount}/${exitLimit}，未达封禁阈值不可解封`
                  : `Active violations ${activeCount}/${exitLimit}; below threshold`
                : undefined
            }
          >
            —
          </span>
        ),
      ],
    };
  });

  const summary = ledgers.data?.summary;
  const statsItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      { key: 'total', label: isZh ? '匹配账本' : 'Matched rows', value: summary?.total ?? null, tone: 'neutral' },
      { key: 'distinct_users', label: isZh ? '去重用户' : 'Distinct users', value: summary?.distinct_users ?? null, tone: 'primary' },
      { key: 'eligible_unblock_users', label: isZh ? '待解封用户' : 'Eligible unblock', value: summary?.eligible_unblock_users ?? null, tone: 'bad' },
      { key: 'in_pool', label: isZh ? '在池中' : 'In pool', value: summary?.in_pool ?? null, tone: 'good' },
      { key: 'exited', label: isZh ? '已退池' : 'Exited', value: summary?.exited ?? null, tone: 'warn' },
    ],
    [isZh, summary]
  );

  const hasActiveLedgerFilter =
    urlState.filters.status !== 'all' ||
    urlState.filters.violation !== 'all' ||
    urlState.filters.event !== 'all' ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange);

  const resetLedgerFilter = () => {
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
    <AdminPageFrame title={text.adminDomainRewards.ledgers}>
      <div className="admin-ledger-stack">
        <DataWorkbenchToolbar
          ariaLabel={text.adminDomainRewards.ledgers}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={urlState.timeRange}
              onChange={(range) => urlState.setTimeRange(range)}
              ariaLabel={isZh ? '按账本创建时间筛选' : 'Filter by ledger creation time'}
            />
          }
          search={{
            value: urlState.search,
            onSubmit: (next) => urlState.setSearch(next),
            resetVersion,
            placeholder: isZh
              ? '搜索域名、用户 ID 或邮箱（回车仅搜索）…'
              : 'Search domain, user ID, or email (Enter searches only)…',
            ariaLabel: isZh ? '搜索奖励账本' : 'Search reward ledgers',
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${urlState.filters.status !== 'all' ? ' is-active' : ''}`}
                value={urlState.filters.status}
                ariaLabel={text.adminDomainRewards.colStatus}
                onChange={(value) => urlState.setFilter('status', value as StatusFilter)}
                options={[
                  { value: 'all', label: text.adminDomainRewards.statusAll },
                  { value: 'active', label: text.adminDomainRewards.statusActive },
                  { value: 'exited_mx', label: text.adminDomainRewards.statusMx },
                  { value: 'exited_admin', label: text.adminDomainRewards.statusAdmin },
                  { value: 'exited_user', label: text.adminDomainRewards.statusUser },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${urlState.filters.violation !== 'all' ? ' is-active' : ''}`}
                value={urlState.filters.violation}
                ariaLabel={isZh ? '违规状态' : 'Violation status'}
                onChange={(value) => urlState.setFilter('violation', value as ViolationFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部违规态' : 'All violation states' },
                  { value: 'blocked', label: isZh ? '已达阈值（待解封）' : 'Blocked (eligible)' },
                  { value: 'active', label: isZh ? '有效违规' : 'Active violation' },
                  { value: 'released', label: isZh ? '已解除' : 'Released' },
                  { value: 'expired', label: isZh ? '已过期' : 'Expired' },
                  { value: 'none', label: isZh ? '无违规' : 'No violation' },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${urlState.filters.event !== 'all' ? ' is-active' : ''}`}
                value={urlState.filters.event}
                ariaLabel={isZh ? '奖励阶段' : 'Reward stage'}
                onChange={(value) => urlState.setFilter('event', value as EventFilter)}
                options={[
                  { value: 'all', label: isZh ? '全部阶段' : 'All phases' },
                  { value: 'cooling', label: isZh ? '冷静中' : 'Cooling' },
                  { value: 'qualified', label: isZh ? '待发放' : 'Qualified' },
                  { value: 'granted', label: isZh ? '已发放' : 'Granted' },
                  { value: 'paused', label: isZh ? '暂停供应' : 'Paused' },
                  { value: 'exited', label: isZh ? '已退池' : 'Exited' },
                ]}
              />
            </>
          }
          hasActiveFilters={hasActiveLedgerFilter}
          onReset={resetLedgerFilter}
          scopeAction={{
            label: isZh ? '解封匹配' : 'Unblock matching',
            matchingCount: eligibleMatchingUsers,
            countBadge: (count) => (isZh ? `${count} 人` : `${count} users`),
            disabled: !selection.canRunScopeAction || isBusy,
            disabledReason:
              eligibleMatchingUsers === 0
                ? isZh
                  ? '当前匹配结果中没有达到封禁阈值的用户'
                  : 'No matched users have reached the block threshold'
                : undefined,
            loading: previewMutation.isPending && previewMutation.variables?.mode === 'matching',
            icon: <Unlock size={13} aria-hidden="true" />,
            onClick: () =>
              previewMutation.mutate({ mode: 'matching', epoch: selection.selectionEpoch }),
          }}
          actions={
            exportModel.canExport ? (
              <ExportSplitButton {...exportModel.toolbarButtonProps} />
            ) : undefined
          }
          stats={statsItems}
          statsAriaLabel={isZh ? '账本统计摘要' : 'Ledger summary'}
          statsUnavailable={ledgers.isError}
          refreshing={ledgers.isFetching && !ledgers.isLoading}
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
          onRefresh={() => void ledgers.refetch()}
          refreshDisabled={ledgers.isFetching}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.adminDomainRewards.ledgers}
            density={viewPrefs.density}
            emptyLabel={text.adminDomainRewards.empty}
            emptyTone={hasActiveLedgerFilter ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveLedgerFilter ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Award size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveLedgerFilter
                ? isZh
                  ? '当前搜索或筛选下没有匹配的奖励账本。'
                  : 'No reward ledgers match the current search or filters.'
                : isZh
                  ? '暂无捐赠记录'
                  : 'No donations yet'
            }
            emptyAction={
              hasActiveLedgerFilter ? (
                <Button variant="ghost" size="sm" type="button" onClick={resetLedgerFilter}>
                  {workbenchCopy.resetAll}
                </Button>
              ) : undefined
            }
            loading={ledgers.isLoading}
            refreshing={ledgers.isFetching && !ledgers.isLoading}
            loadingLabel={text.common.loading}
            error={ledgers.isError}
            errorLabel={queryErrorMessage(ledgers.error, text.common.loadFailed)}
            retryLabel={text.common.retry}
            onRetry={() => void ledgers.refetch()}
            retryPending={ledgers.isFetching}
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
            page={ledgers.data?.page || urlState.page}
            totalPages={ledgers.data?.total_pages || 1}
            totalItems={ledgers.data?.total}
            onPageChange={urlState.setPage}
            rowsPerPage={urlState.pageSize}
            rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>

      <BulkActionDock
        count={ledgers.isError || ledgers.isPlaceholderData ? 0 : selection.selectedCount}
        onClear={selection.clearSelection}
        clearLabel={isZh ? '取消选择' : 'Clear'}
        disabled={isBusy || scopeActionsPaused}
        clearDisabled={isBusy}
      >
        <button
          type="button"
          className="bulk-dock-btn"
          data-bulk-unblock-selected="true"
          disabled={isBusy || !selection.canRunSelectionAction}
          onClick={() =>
            previewMutation.mutate({ mode: 'selected', epoch: selection.selectionEpoch })
          }
        >
          {previewMutation.isPending && previewMutation.variables?.mode === 'selected' ? (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          ) : (
            <Unlock size={13} aria-hidden="true" />
          )}
          <span>
            {isZh
              ? `解封所选 (${selection.selectedCount} 行 · ${selectedEligibleUserCount} 人待解封)`
              : `Unblock selected (${selection.selectedCount} rows · ${selectedEligibleUserCount} eligible)`}
          </span>
        </button>
        <ExportSplitButton
          {...exportModel.dockButtonProps}
          disabled={exportModel.dockButtonProps.disabled || !selection.canRunSelectionAction}
        />
      </BulkActionDock>

      <ConfirmModal
        open={singleTarget != null}
        title={text.adminDomainRewards.unblockTitle}
        description={
          singleTarget
            ? `${singleTarget.user_email || `#${singleTarget.user_id}`} · ${releaseHint}`
            : ''
        }
        confirmText={text.adminDomainRewards.unblock}
        cancelText={text.common.cancel}
        confirmLoading={singleUnblock.isPending}
        onConfirm={() => {
          if (singleTarget?.user_id) {
            singleUnblock.mutate(singleTarget.user_id);
          }
        }}
        onCancel={() => setSingleTarget(null)}
      />

      {bulkPreview ? (
        <BulkUnblockPreviewDialog
          preview={bulkPreview.data}
          pending={executeBulkUnblock.isPending}
          stale={!selection.isEpochCurrent(bulkPreview.epoch)}
          onConfirm={() => executeBulkUnblock.mutate(bulkPreview.data.preview_token)}
          onClose={() => {
            if (!executeBulkUnblock.isPending) setBulkPreview(null);
          }}
        />
      ) : null}

      <ExportHistoryDrawer {...exportModel.historyDrawerProps} />
    </AdminPageFrame>
  );
}

function BulkUnblockPreviewDialog({
  preview,
  pending,
  stale,
  onConfirm,
  onClose,
}: {
  preview: DonateUnblockPreviewResponse;
  pending: boolean;
  stale: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const canExecute = !pending && !stale && preview.eligible_user_count > 0 && Boolean(preview.preview_token);

  return (
    <DialogShell open titleId={titleId} onClose={onClose} style={{ width: 'min(100%, 32rem)' }}>
      <div className="modal-header">
        <div>
          <h2 id={titleId}>
            {preview.scope_mode === 'selected'
              ? isZh
                ? '确认解封所选范围'
                : 'Confirm unblock for selected rows'
              : isZh
                ? '确认解封全部匹配范围'
                : 'Confirm unblock for matching scope'}
          </h2>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="modal-body grid gap-3 text-sm" data-unblock-preview-modal="true">
        <div className="grid grid-cols-2 gap-2.5">
          <div className="panel p-3">
            <div className="text-xs text-[var(--muted)]">{isZh ? '匹配账本行数' : 'Matched ledgers'}</div>
            <div className="mt-1 text-lg font-semibold tabular-nums">{preview.matched_ledger_count}</div>
          </div>
          <div className="panel p-3">
            <div className="text-xs text-[var(--muted)]">{isZh ? '去重后用户数' : 'Distinct users'}</div>
            <div className="mt-1 text-lg font-semibold tabular-nums">{preview.distinct_user_count}</div>
          </div>
          <div className="panel border border-[var(--accent)] p-3">
            <div className="text-xs text-[var(--muted)]">
              {isZh ? `实际待解封人数（有效违规 ≥ ${preview.exit_limit}）` : `Eligible users (≥ ${preview.exit_limit})`}
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums text-[var(--accent)]">
              {preview.eligible_user_count}
            </div>
          </div>
          <div className="panel p-3">
            <div className="text-xs text-[var(--muted)]">{isZh ? '未达阈值（不清除）' : 'Ineligible (untouched)'}</div>
            <div className="mt-1 text-lg font-semibold tabular-nums">{preview.ineligible_user_count}</div>
          </div>
        </div>

        <p className="m-0 rounded-md border border-[var(--border)] bg-[color-mix(in_srgb,var(--panel)_75%,var(--bg))] p-3 text-xs text-[var(--muted)]">
          {isZh
            ? `系统按用户去重执行：对符合当前阈值（${preview.exit_limit} 次）的每位用户仅解封一次，清除其全站全部仍有效的捐赠违规记录；未达阈值用户的有效违规将完整保留，且不影响任何违规历史、登录态或其他权限。`
            : `Deduplicated by user: each user meeting the current threshold (${preview.exit_limit}) is unblocked once, releasing all their active donation violations across the site. Ineligible users keep their violations; history, login sessions, and other permissions stay untouched.`}
        </p>

        {preview.eligible_user_count === 0 ? (
          <div className="admin-risk admin-risk-warning" role="alert">
            <ShieldAlert size={15} aria-hidden="true" />
            <span>
              <small>
                {isZh
                  ? '当前范围内有 0 人达到封禁阈值，无法执行解封。'
                  : '0 users in this scope have reached the block threshold; execution is disabled.'}
              </small>
            </span>
          </div>
        ) : null}

        {stale ? (
          <div className="admin-risk admin-risk-warning" role="alert">
            <ShieldAlert size={15} aria-hidden="true" />
            <span>
              <small>
                {isZh
                  ? '列表范围已发生变化，请关闭并重新发起预览。'
                  : 'List scope changed since preview. Close and preview again.'}
              </small>
            </span>
          </div>
        ) : null}
      </div>
      <div className="modal-footer flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
          {text.common.cancel}
        </Button>
        <Button
          variant="primary"
          size="sm"
          data-confirm-bulk-unblock="true"
          disabled={!canExecute}
          loading={pending}
          onClick={onConfirm}
        >
          {isZh
            ? `确认解封 ${preview.eligible_user_count} 人`
            : `Confirm unblock (${preview.eligible_user_count})`}
        </Button>
      </div>
    </DialogShell>
  );
}
