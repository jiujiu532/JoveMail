import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownWideNarrow,
  ArrowLeftRight,
  ArrowUpNarrowWide,
  CheckCircle2,
  ExternalLink,
  Eye,
  SearchX,
  ShieldCheck,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  ApiError,
  api,
  isClientVersionMismatchError,
  postJSON,
  type PaginatedResponse,
} from '../../../api';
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
  InfoTip,
  LoadingIndicator,
  OrderStatusPill,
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
import { Button, Input } from '../../../components/ui';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableSelection } from '../../../hooks/useTableSelection';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { ExportHistoryDrawer, ExportSplitButton, useTableExport } from '../../exports';
import {
  byteLength,
  money,
  parseCents,
  reasonLabel,
  yuan,
} from '../../billing/contracts';
import { hasAdminPermission, isSiteRoot } from '../permissions';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';
import '../../../styles/transactions.css';

export type AdminTransactionItem = {
  id: number;
  user_id: number;
  user_email: string;
  reason: string;
  delta_cents: number;
  delta_calls: number;
  ref_id: string;
  operation_id?: number | null;
  order_id?: number | null;
  order_no?: string;
  actor_id?: number | null;
  actor_email?: string;
  note?: string;
  created_at: string;
  operation_status?: string;
  can_verify: boolean;
};

export type AdminTransactionSummary = {
  total: number;
  inflow_cents: number;
  outflow_cents: number;
  net_cents: number;
  inflow_count: number;
  outflow_count: number;
};

export type AdminTransactionsResponse = PaginatedResponse<AdminTransactionItem> & {
  summary?: AdminTransactionSummary;
};

export type AdminTransactionOperation = {
  id: number;
  user_id: number;
  kind: string;
  status: string;
  ref: string;
  cents: number;
  refunded_cents: number;
  partial: boolean;
  created_at: string;
  updated_at: string;
};

export type AdminTransactionSettlement = {
  operation_id: number;
  original_ledger_id: number;
  due_cents: number;
  refund_cents: number;
  refund_ledger_id?: number | null;
  actor_id?: number | null;
  actor_email?: string;
  actor_kind: string;
  reason: string;
  settled_at: string;
};

export type AdminTransactionLinkedOrder = {
  id: number;
  order_no: string;
  kind: string;
  status: string;
  amount_cents: number;
};

export type AdminTransactionDetailResponse = {
  transaction: AdminTransactionItem;
  operation?: AdminTransactionOperation | null;
  settlement?: AdminTransactionSettlement | null;
  linked_order?: AdminTransactionLinkedOrder | null;
  can_verify: boolean;
};

type SettleWalletOperationResponse = {
  settled: boolean;
  idempotent: boolean;
  operation_id: number;
  original_ledger_id: number;
  status: string;
  due_cents: number;
  refund_cents: number;
  refund_ledger_id?: number | null;
  settled_at: string;
};

type FlowFilter = 'all' | 'in' | 'out';
type TransactionSortKey = 'created_at' | 'delta_cents' | 'reason' | 'id';

/** 钱包实际资金变动原因白名单（严禁包含 order_paid 履约凭据或 api_call 次数扣减）。 */
const WALLET_MONEY_REASONS = [
  'topup',
  'plan_purchase',
  'exchange',
  'auto_exchange',
  'rental',
  'domain_purchase',
  'delivery',
  'refund',
  'compensation',
  'donate_reward',
  'cdk_redeem',
  'manual_adjust',
] as const;

type ReasonFilter = 'all' | (typeof WALLET_MONEY_REASONS)[number];

type AdminTransactionFilters = {
  flow: FlowFilter;
  reason: ReasonFilter;
};

const FLOW_FILTERS: readonly FlowFilter[] = ['all', 'in', 'out'];
const REASON_FILTERS: readonly ReasonFilter[] = ['all', ...WALLET_MONEY_REASONS];
const TRANSACTION_SORT_KEYS: readonly TransactionSortKey[] = [
  'created_at',
  'delta_cents',
  'reason',
  'id',
];

const SORT_KEY_TO_COLUMN_KEY: Record<TransactionSortKey, string> = {
  created_at: 'created',
  delta_cents: 'delta_cents',
  reason: 'reason',
  id: 'id',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, TransactionSortKey> = {
  created: 'created_at',
  delta_cents: 'delta_cents',
  reason: 'reason',
  id: 'id',
};

const TRANSACTION_EXPORT_COLUMN_KEY_MAP: Readonly<Record<string, string | null>> = {
  select: null,
  id: 'id',
  user: 'user_email',
  reason: 'reason',
  delta_cents: 'delta_cents',
  operation: 'operation_id',
  ref: 'ref_id',
  actor: 'actor_email',
  created: 'created_at',
  actions: null,
};

const DEFAULT_TRANSACTION_FILTERS: AdminTransactionFilters = {
  flow: 'all',
  reason: 'all',
};

const TRANSACTION_FILTER_OPTIONS = {
  flow: FLOW_FILTERS,
  reason: REASON_FILTERS,
} as const;

function defaultTransactionSortDirection(sortKey: TransactionSortKey): 'asc' | 'desc' {
  if (sortKey === 'reason') return 'asc';
  return 'desc';
}

function formatSignedMoney(cents: number): string {
  if (!Number.isSafeInteger(cents)) return '—';
  if (cents > 0) return `+${money(cents)}`;
  if (cents < 0) return `−${money(Math.abs(cents))}`;
  return money(0);
}

function formatSignedCalls(calls: number, isZh: boolean): string {
  if (!Number.isSafeInteger(calls) || calls === 0) return '';
  const sign = calls > 0 ? '+' : '−';
  const count = Math.abs(calls).toLocaleString();
  return isZh ? `${sign}${count} 次调用` : `${sign}${count} calls`;
}

function formatAbsoluteTime(iso: string | undefined, isZh: boolean): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(isZh ? 'zh-CN' : 'en-US');
}

function operationStatusMeta(
  status: string | undefined,
  isZh: boolean
): { label: string; tone: string } | null {
  if (!status) return null;
  switch (status) {
    case 'pending':
      return { label: isZh ? '待核实' : 'Pending', tone: 'status-warn' };
    case 'delivered':
      return { label: isZh ? '已交付' : 'Delivered', tone: 'status-ok' };
    case 'settled':
      return { label: isZh ? '已核实结算' : 'Settled', tone: 'status-ok' };
    case 'refunded':
      return { label: isZh ? '已退款' : 'Refunded', tone: '' };
    case 'failed':
      return { label: isZh ? '失败' : 'Failed', tone: 'status-bad' };
    default:
      return { label: status, tone: '' };
  }
}

export function AdminTransactionsPage() {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const navigatePath = useAppStore((state) => state.navigatePath);
  const user = useSessionUser();
  const root = Boolean(user && isSiteRoot(user));
  const canViewOrders = Boolean(user && hasAdminPermission(user, 'orders'));
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';

  const urlState = useTableUrlState<AdminTransactionFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_TRANSACTION_FILTERS,
    filterOptions: TRANSACTION_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: TRANSACTION_SORT_KEYS,
  });

  const flowFilter = urlState.filters.flow;
  const reasonFilter = urlState.filters.reason;
  const sortKey: TransactionSortKey = TRANSACTION_SORT_KEYS.includes(
    urlState.sort as TransactionSortKey
  )
    ? (urlState.sort as TransactionSortKey)
    : 'created_at';

  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [resetVersion, setResetVersion] = useState(0);

  const queryParamsObj = useMemo(
    () => ({
      accountScope,
      flow: flowFilter,
      reason: reasonFilter,
      page: urlState.page,
      perPage: urlState.pageSize,
      search: urlState.search,
      createdFrom: urlState.createdFrom,
      createdBefore: urlState.createdBefore,
      sort: sortKey,
      direction: urlState.direction,
    }),
    [
      accountScope,
      flowFilter,
      reasonFilter,
      sortKey,
      urlState.createdBefore,
      urlState.createdFrom,
      urlState.direction,
      urlState.page,
      urlState.pageSize,
      urlState.search,
    ]
  );

  const transactions = useQuery({
    queryKey: queryKeys.admin.transactions(queryParamsObj),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(urlState.page),
        per_page: String(urlState.pageSize),
        sort: sortKey,
        direction: urlState.direction,
      });
      if (flowFilter !== 'all') params.set('flow', flowFilter);
      if (reasonFilter !== 'all') params.set('reason', reasonFilter);
      if (urlState.search.trim()) params.set('q', urlState.search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return api<AdminTransactionsResponse>(`/api/admin/transactions?${params.toString()}`, {
        signal,
      });
    },
  });

  useEffect(() => {
    if (
      transactions.isFetching ||
      transactions.isError ||
      transactions.isPlaceholderData ||
      !transactions.data
    ) {
      return;
    }
    const lastValidPage = Math.max(1, transactions.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [
    transactions.data,
    transactions.isError,
    transactions.isFetching,
    transactions.isPlaceholderData,
    urlState,
  ]);

  const flowOptions = useMemo(
    () => [
      { value: 'all', label: isZh ? '全部方向' : 'All flows' },
      { value: 'in', label: isZh ? '仅入账' : 'Inflow' },
      { value: 'out', label: isZh ? '仅支出' : 'Outflow' },
    ],
    [isZh]
  );

  const reasonOptions = useMemo(
    () =>
      REASON_FILTERS.map((reason) => ({
        value: reason,
        label:
          reason === 'all'
            ? isZh
              ? '全部变动类型'
              : 'All reasons'
            : reasonLabel(reason, !isZh),
      })),
    [isZh]
  );

  const items = useMemo(() => transactions.data?.items ?? [], [transactions.data?.items]);
  const summary = transactions.data?.summary;
  const pageItemIds = useMemo(() => items.map((item) => item.id), [items]);
  const resolvedMatchingCount = useMemo(() => {
    if (transactions.isError || transactions.isPlaceholderData || !transactions.data) {
      return null;
    }
    if (transactions.data.summary?.total !== undefined) {
      return transactions.data.summary.total;
    }
    return transactions.data.total;
  }, [transactions.data, transactions.isError, transactions.isPlaceholderData]);

  const selectionScopeKey = [
    accountScope,
    urlState.page,
    urlState.pageSize,
    flowFilter,
    reasonFilter,
    urlState.search,
    urlState.createdFrom,
    urlState.createdBefore,
    sortKey,
    urlState.direction,
  ].join('|');

  const handleMembersInvalidated = useCallback(
    (clearedCount: number) => {
      toast.info(
        isZh
          ? `当前页资金流水已变化，已清空 ${clearedCount} 条勾选`
          : `Current page transactions changed — cleared ${clearedCount} selected items`
      );
    },
    [isZh]
  );

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: resolvedMatchingCount,
    scopeKey: selectionScopeKey,
    loading: transactions.isLoading || transactions.isFetching,
    error: transactions.isError,
    isPlaceholderData: transactions.isPlaceholderData,
    scopeActionsPaused: urlState.scopeActionsPaused,
    onMembersInvalidated: handleMembersInvalidated,
  });

  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selection.somePageSelected;
    }
  }, [selection.somePageSelected]);

  const selectionInputsDisabled =
    items.length === 0 ||
    transactions.isLoading ||
    transactions.isFetching ||
    transactions.isPlaceholderData ||
    transactions.isError ||
    urlState.scopeActionsPaused;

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
        mobileHidden: true,
      },
      {
        key: 'id',
        header: isZh ? '流水编号' : 'Ledger ID',
        width: '6.5rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      {
        key: 'user',
        header: isZh ? '用户' : 'User',
        minWidth: '10.5rem',
        mobileSubtitle: true,
      },
      {
        key: 'reason',
        header: isZh ? '类型 / 方向' : 'Reason / Flow',
        minWidth: '10rem',
        sortable: true,
      },
      {
        key: 'delta_cents',
        header: isZh ? '实际资金变动' : 'Money delta',
        align: 'right',
        minWidth: '9.5rem',
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'operation',
        header: isZh ? '关联操作' : 'Operation',
        width: '9.5rem',
      },
      {
        key: 'ref',
        header: isZh ? '参考号 / 单号' : 'Ref / Order',
        minWidth: '10rem',
      },
      {
        key: 'actor',
        header: isZh ? '操作者' : 'Actor',
        width: '9rem',
      },
      {
        key: 'created',
        header: isZh ? '发生时间' : 'Created at',
        align: 'right',
        width: '7.5rem',
        sortable: true,
      },
      {
        key: 'actions',
        role: 'actions',
        header: isZh ? '操作' : 'Actions',
        align: 'right',
        width: '7rem',
        hideable: false,
      },
    ],
    [
      isZh,
      selection,
      selectionInputsDisabled,
      workbenchCopy.deselectCurrentPage,
      workbenchCopy.selectCurrentPage,
    ]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-transactions',
    mode: 'admin',
    userId: user?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'compact',
  });

  const effectivePage = transactions.isError ? 1 : transactions.data?.page || urlState.page;
  const effectiveTotalPages = transactions.isError
    ? 1
    : Math.max(1, transactions.data?.total_pages || 1);
  const effectiveTotalItems = transactions.isError
    ? undefined
    : summary?.total ?? transactions.data?.total;

  const getExportFilters = useCallback((): Record<string, unknown> => {
    const filters: Record<string, unknown> = {};
    if (flowFilter !== 'all') filters.flow = flowFilter;
    if (reasonFilter !== 'all') filters.reason = reasonFilter;
    const committedQ = urlState.search.trim();
    if (committedQ) filters.q = committedQ;
    if (urlState.createdFrom) filters.created_from = urlState.createdFrom;
    if (urlState.createdBefore) filters.created_before = urlState.createdBefore;
    return filters;
  }, [
    flowFilter,
    reasonFilter,
    urlState.createdBefore,
    urlState.createdFrom,
    urlState.search,
  ]);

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
    resource: 'admin_transactions',
    columnOrder: viewPrefs.columnOrder,
    hiddenColumnKeys: viewPrefs.hiddenColumnKeys,
    columnKeyMap: TRANSACTION_EXPORT_COLUMN_KEY_MAP,
    getFilters: getExportFilters,
    getQueryMeta: getExportQueryMeta,
    selectedIds: selection.selectedIds,
    matchingCount: resolvedMatchingCount,
    scopeActionsPaused: urlState.scopeActionsPaused,
  });

  const statsUnavailable =
    transactions.isError ||
    transactions.isPlaceholderData ||
    (transactions.isLoading && !transactions.data) ||
    !summary;
  const isRefreshing =
    transactions.isFetching && !transactions.isLoading && Boolean(transactions.data);

  const statItems = useMemo<DataWorkbenchStatItem[]>(() => {
    const netTone =
      !summary || summary.net_cents === 0
        ? 'primary'
        : summary.net_cents > 0
          ? 'good'
          : 'warn';
    return [
      {
        key: 'total',
        label: isZh ? '总笔数' : 'Total',
        value: statsUnavailable ? null : summary.total,
        tone: 'neutral',
      },
      {
        key: 'inflow',
        label: isZh ? '总入账' : 'Total inflow',
        value: statsUnavailable
          ? null
          : isZh
            ? `${money(summary.inflow_cents)}（${summary.inflow_count} 笔）`
            : `${money(summary.inflow_cents)} (${summary.inflow_count})`,
        tone: 'good',
      },
      {
        key: 'outflow',
        label: isZh ? '总支出' : 'Total outflow',
        value: statsUnavailable
          ? null
          : isZh
            ? `${money(summary.outflow_cents)}（${summary.outflow_count} 笔）`
            : `${money(summary.outflow_cents)} (${summary.outflow_count})`,
        tone: 'warn',
      },
      {
        key: 'net',
        label: isZh ? '筛选净变动' : 'Filtered net change',
        value: statsUnavailable ? null : formatSignedMoney(summary.net_cents),
        tone: netTone,
      },
    ];
  }, [isZh, statsUnavailable, summary]);

  const rows: DataTableRow[] = items.map((row) => {
    const opStatus = operationStatusMeta(row.operation_status, isZh);
    const callTag = formatSignedCalls(row.delta_calls, isZh);
    const amountClass =
      row.delta_cents > 0
        ? 'tx-amount-in'
        : row.delta_cents < 0
          ? 'tx-amount-out'
          : 'tx-amount-zero';
    const rowSelected = selection.isSelected(row.id);
    return {
      key: row.id,
      selected: rowSelected,
      cells: [
        <input
          key="select"
          type="checkbox"
          checked={rowSelected}
          disabled={selectionInputsDisabled}
          aria-label={workbenchCopy.selectRow(`#${row.id}`)}
          onChange={(event) => {
            const native = event.nativeEvent as MouseEvent;
            selection.toggleRow(row.id, { shiftKey: Boolean(native.shiftKey) });
          }}
        />,
        <code key="id" className="tabular-nums">
          #{row.id}
        </code>,
        <div key="user" className="grid gap-0.5">
          <span className="font-medium">{row.user_email || `#${row.user_id}`}</span>
          <span className="text-xs text-[var(--muted)] tabular-nums">UID #{row.user_id}</span>
        </div>,
        <div key="reason" className="flex flex-wrap items-center gap-1.5">
          <span>{reasonLabel(row.reason, !isZh)}</span>
          <span className={`status-pill ${row.delta_cents >= 0 ? 'status-ok' : 'status-warn'}`}>
            {row.delta_cents >= 0 ? (isZh ? '入账' : 'Inflow') : isZh ? '支出' : 'Outflow'}
          </span>
        </div>,
        <div key="delta" className="grid justify-items-end gap-1">
          <span className={amountClass} data-tx-money-delta={row.delta_cents}>
            {formatSignedMoney(row.delta_cents)}
          </span>
          {callTag ? (
            <span
              className="tx-calls-chip"
              data-tx-calls-delta={row.delta_calls}
              title={
                isZh
                  ? '调用次数独立计入次数钱包，不混算入货币金额合计'
                  : 'API call credits are tracked separately and excluded from money totals'
              }
            >
              {callTag}
            </span>
          ) : null}
        </div>,
        <div key="op" className="flex flex-wrap items-center gap-1.5">
          {row.operation_id ? (
            <code className="tabular-nums">#{row.operation_id}</code>
          ) : (
            <span className="text-xs text-[var(--muted)]">—</span>
          )}
          {opStatus ? (
            <span className={`status-pill ${opStatus.tone}`}>{opStatus.label}</span>
          ) : null}
          {root && row.can_verify ? (
            <span className="status-pill status-warn" data-tx-verifiable="true">
              {isZh ? '可核实' : 'Verifiable'}
            </span>
          ) : null}
        </div>,
        <div key="ref" className="grid gap-0.5">
          {row.ref_id ? (
            <code className="automation-code">{row.ref_id}</code>
          ) : (
            <span className="text-xs text-[var(--muted)]">—</span>
          )}
          {row.order_no ? (
            <span className="text-xs text-[var(--muted)] tabular-nums">{row.order_no}</span>
          ) : null}
        </div>,
        <span key="actor" className="text-xs text-[var(--muted)]">
          {row.actor_email || (row.actor_id ? `#${row.actor_id}` : '—')}
        </span>,
        relativeTime(row.created_at),
        <Button
          key="detail"
          size="sm"
          variant="ghost"
          leadingIcon={<Eye size={14} />}
          data-tx-detail-btn={row.id}
          onClick={() => setSelectedId(row.id)}
        >
          {isZh ? '详情' : 'Details'}
        </Button>,
      ],
    };
  });

  const hasActiveFilter =
    flowFilter !== 'all' ||
    reasonFilter !== 'all' ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    selection.clearSelection();
    setResetVersion((v) => v + 1);
  };

  const handleSortSelect = (next: string) => {
    const nextKey: TransactionSortKey = TRANSACTION_SORT_KEYS.includes(next as TransactionSortKey)
      ? (next as TransactionSortKey)
      : 'created_at';
    urlState.setSort(nextKey, defaultTransactionSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(sortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortKey !== 'created_at' || urlState.direction !== 'desc';

  return (
    <AdminPageFrame title={isZh ? '资金流水' : 'Transactions'}>
      <div className="admin-ledger-stack dwb-workspace" id="admin-transactions">
        {/* T10 约定：资金流水工具栏只读，严禁放置「交付结算」或任意人工调账写按钮 */}
        <DataWorkbenchToolbar
          ariaLabel={isZh ? '资金流水' : 'Wallet transactions'}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={urlState.timeRange}
              onChange={(nextRange) => urlState.setTimeRange(nextRange)}
              ariaLabel={isZh ? '按流水发生时间筛选' : 'Filter by transaction time'}
            />
          }
          search={{
            value: urlState.search,
            onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
            resetVersion,
            placeholder: isZh
              ? '搜索流水 ID、操作 ID、用户邮箱/ID、参考号或单号...'
              : 'Search ledger ID, operation ID, user email/ID, ref or order no...',
            ariaLabel: isZh ? '搜索资金流水' : 'Search wallet transactions',
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={
                  flowFilter !== 'all'
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={flowFilter}
                options={flowOptions}
                ariaLabel={isZh ? '资金方向' : 'Money flow'}
                onChange={(value) => urlState.setFilter('flow', value as FlowFilter)}
              />
              <SelectDropdown
                size="sm"
                className={
                  reasonFilter !== 'all'
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={reasonFilter}
                options={reasonOptions}
                ariaLabel={isZh ? '变动类型' : 'Transaction reason'}
                onChange={(value) => urlState.setFilter('reason', value as ReasonFilter)}
              />
            </>
          }
          hasActiveFilters={hasActiveFilter}
          onReset={handleResetAll}
          resetLabel={text.common.reset}
          actions={
            exportModel.canExport ? (
              <ExportSplitButton {...exportModel.toolbarButtonProps} />
            ) : undefined
          }
          stats={statItems}
          statsAriaLabel={isZh ? '资金流水统计摘要' : 'Transaction summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '流水统计不可用' : 'Transaction stats unavailable'}
          statsExtra={
            <InfoTip
              wide
              text={
                isZh
                  ? '仅统计真实货币钱包资金变动（不含外部直付套餐履约凭据与逐次 API 扣次）；筛选净变动为当前条件的入账减支出，并非用户当前余额。混合兑换行的调用次数单独标注，不混入资金总额。'
                  : 'Tracks actual wallet money movements only (excludes external plan settlement receipts and per-call API deductions). Filtered net change equals inflow minus outflow for active filters—never current balance. Call credits are shown separately.'
              }
            />
          }
          refreshing={isRefreshing}
          sortControl={
            <div className="inline-flex items-center gap-1">
              <SelectDropdown
                size="sm"
                align="end"
                className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
                value={sortKey}
                ariaLabel={isZh ? '资金流水排序方式' : 'Sort transactions'}
                onChange={handleSortSelect}
                options={[
                  { value: 'created_at', label: isZh ? '按发生时间' : 'By time' },
                  { value: 'delta_cents', label: isZh ? '按变动金额' : 'By amount' },
                  { value: 'reason', label: isZh ? '按变动类型' : 'By reason' },
                  { value: 'id', label: isZh ? '按流水编号' : 'By ledger ID' },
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
            void transactions.refetch();
          }}
          refreshDisabled={transactions.isLoading}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={isZh ? '资金流水' : 'Wallet transactions'}
            density={viewPrefs.density}
            emptyLabel={
              hasActiveFilter
                ? isZh
                  ? '没有符合条件的资金流水'
                  : 'No matching transactions'
                : isZh
                  ? '暂无资金流水记录'
                  : 'No wallet transactions yet'
            }
            emptyTone={hasActiveFilter ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveFilter ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <ArrowLeftRight size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveFilter
                ? isZh
                  ? '当前方向、类型、关键词或发生时间条件下没有匹配的流水记录，可调整筛选或一键重置。'
                  : 'No wallet transactions match the current filters. Adjust filters or reset.'
                : isZh
                  ? '这里展示全站货币钱包的实际资金变动明细。'
                  : 'Displays site-wide actual currency movements in user wallets.'
            }
            emptyAction={
              hasActiveFilter ? (
                <button className="btn-ghost" type="button" onClick={handleResetAll}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={transactions.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={transactions.isError}
            errorLabel={isZh ? '资金流水读取失败' : 'Unable to load wallet transactions'}
            retryLabel={text.common.retry}
            onRetry={() => {
              void transactions.refetch();
            }}
            retryPending={transactions.isFetching}
            columns={columns}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            sortState={tableSortState}
            onSortChange={(nextSort) => {
              const mappedSort = COLUMN_KEY_TO_SORT_KEY[nextSort.key];
              if (!mappedSort) return;
              const nextDirection =
                mappedSort === sortKey
                  ? nextSort.direction
                  : defaultTransactionSortDirection(mappedSort);
              urlState.setSort(mappedSort, nextDirection, { resetPage: true });
            }}
            rows={rows}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={effectivePage}
            totalPages={effectiveTotalPages}
            totalItems={effectiveTotalItems}
            disabled={transactions.isError}
            onPageChange={urlState.setPage}
            rowsPerPage={urlState.pageSize}
            rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>

        {/* 本页勾选上下文 + T16 受控快照导出所选（只读导出，不提供批量写入）；错误/占位态收起无效 Dock */}
        <BulkActionDock
          count={transactions.isError || transactions.isPlaceholderData ? 0 : selection.selectedCount}
          onClear={selection.clearSelection}
          disabled={!selection.canRunSelectionAction}
          clearDisabled={false}
        >
          <span
            className="text-xs text-[var(--muted)] tabular-nums"
            data-testid="transactions-dock-matching"
          >
            {selection.matchingCount !== null
              ? workbenchCopy.matchingSummary(selection.matchingCount)
              : isZh
                ? '仅针对当前页已勾选记录'
                : 'Current-page selection only'}
          </span>
          <ExportSplitButton
            {...exportModel.dockButtonProps}
            disabled={exportModel.dockButtonProps.disabled || !selection.canRunSelectionAction}
          />
        </BulkActionDock>
      </div>

      <TransactionDetailDrawer
        transactionId={selectedId}
        isRoot={root}
        canViewOrders={canViewOrders}
        onNavigateOrders={() => {
          setSelectedId(null);
          navigatePath('/admin/billing/orders');
        }}
        onClose={() => setSelectedId(null)}
      />

      <ExportHistoryDrawer {...exportModel.historyDrawerProps} />
    </AdminPageFrame>
  );
}

const SETTLE_MUTATION_KEY = ['admin-wallet-operation-settle'] as const;

function TransactionDetailDrawer({
  transactionId,
  isRoot,
  canViewOrders,
  onNavigateOrders,
  onClose,
}: {
  transactionId: number | null;
  isRoot: boolean;
  canViewOrders: boolean;
  onNavigateOrders: () => void;
  onClose: () => void;
}) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const titleId = useId();
  const open = transactionId !== null;

  const [dueInput, setDueInput] = useState('');
  const [reason, setReason] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [verifyFeedback, setVerifyFeedback] = useState<{
    tone: 'ok' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    setDueInput('');
    setReason('');
    setConfirmOpen(false);
    setVerifyFeedback(null);
  }, [transactionId]);

  const detailQuery = useQuery({
    queryKey: queryKeys.admin.transactionDetail(transactionId),
    queryFn: ({ signal }) =>
      api<AdminTransactionDetailResponse>(`/api/admin/transactions/${transactionId}`, { signal }),
    enabled: open,
  });

  const detail = detailQuery.data;
  const tx = detail?.transaction;
  const op = detail?.operation ?? null;
  const settlement = detail?.settlement ?? null;
  const linkedOrder = detail?.linked_order ?? null;

  // 严控核实交付入口：仅 Root 且服务端标记 can_verify=true 的未结算原扣款才可见
  const canVerify = Boolean(
    isRoot &&
      detail &&
      detail.can_verify === true &&
      op &&
      op.cents < 0 &&
      !settlement
  );

  const originalDebitCents = op && op.cents < 0 ? Math.abs(op.cents) : 0;
  const parsedDueCents = parseCents(dueInput);
  const dueInRange =
    parsedDueCents !== null && parsedDueCents >= 0 && parsedDueCents <= originalDebitCents;
  const partialRestrictionViolated = Boolean(
    op &&
      !op.partial &&
      dueInRange &&
      parsedDueCents !== 0 &&
      parsedDueCents !== originalDebitCents
  );
  const dueValid = dueInRange && !partialRestrictionViolated;
  const refundDeltaCents = dueValid && parsedDueCents !== null
    ? originalDebitCents - parsedDueCents
    : null;
  const reasonBytes = byteLength(reason);
  const reasonValid = reasonBytes > 0 && reasonBytes <= 240;
  const canReviewSubmit = canVerify && dueValid && reasonValid;

  const settleMutation = useMutation({
    mutationKey: [...SETTLE_MUTATION_KEY, op?.id ?? 0],
    retry: false,
    gcTime: 0,
    mutationFn: async () => {
      if (!tx || !op || parsedDueCents === null) {
        throw new Error(isZh ? '缺少核实参数' : 'Missing verification parameters');
      }
      return postJSON<SettleWalletOperationResponse>(
        `/api/admin/wallet-operations/${op.id}/settle`,
        {
          user_id: tx.user_id,
          original_ledger_id: tx.id,
          due_cents: parsedDueCents,
          reason: reason.trim(),
        }
      );
    },
    onSuccess: (res) => {
      setConfirmOpen(false);
      setDueInput('');
      setReason('');
      let message: string;
      if (res.idempotent) {
        message = isZh
          ? `该笔交付已完成核实（幂等回放），最终应收 ${money(res.due_cents)}，未重复退款。`
          : `Delivery was already verified (idempotent replay). Final due ${money(res.due_cents)}; no duplicate refund issued.`;
      } else if (res.refund_cents > 0) {
        message = isZh
          ? `核实交付已完成：最终应收 ${money(res.due_cents)}，已退回差额 ${money(res.refund_cents)} 至用户钱包。`
          : `Delivery verified: final due ${money(res.due_cents)}, refunded ${money(res.refund_cents)} to wallet.`;
      } else {
        message = isZh
          ? `核实交付已完成：确认全额交付 ${money(res.due_cents)}，无退款。`
          : `Delivery verified: confirmed full delivery (${money(res.due_cents)}), no refund.`;
      }
      setVerifyFeedback({ tone: 'ok', message });
      toast.success(message);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.transactionsRoot });
      if (transactionId !== null) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.admin.transactionDetail(transactionId),
        });
      }
    },
    onError: (error: Error) => {
      setConfirmOpen(false);
      if (isClientVersionMismatchError(error)) {
        const message =
          error.message ||
          (isZh
            ? '控制台版本与服务端不匹配，请手动刷新页面后再继续。'
            : 'Client version mismatch. Please refresh the page to continue.');
        setVerifyFeedback({ tone: 'error', message });
        toast.error(message);
        return;
      }
      if (error instanceof ApiError && error.httpStatus === 409) {
        const message = isZh
          ? '核实未受理：该笔扣款状态已变更或已由并发请求完成结算，已刷新最新详情，请勿重复操作。'
          : 'Verification declined (409 conflict): this operation was updated or already settled concurrently. Latest details have been refreshed.';
        setVerifyFeedback({ tone: 'error', message });
        toast.error(message);
        void queryClient.invalidateQueries({ queryKey: queryKeys.admin.transactionsRoot });
        if (transactionId !== null) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.admin.transactionDetail(transactionId),
          });
        }
        return;
      }
      const isClientReject =
        error instanceof ApiError &&
        error.httpStatus >= 400 &&
        error.httpStatus < 500 &&
        error.httpStatus !== 408;
      if (!isClientReject) {
        // 5xx 或网络异常属于结果未明状态，必须主动刷新详情与列表并提示核对当前结算结果后再决定是否重试
        const message = isZh
          ? '核实结算结果待确认（网络中断或服务端异常），已刷新最新流水详情，请先核对当前结算状态后再决定是否重试。'
          : 'Settlement outcome is uncertain (network or server error). Latest details have been refreshed—verify current settlement status before retrying.';
        setVerifyFeedback({ tone: 'error', message });
        toast.error(message);
        void queryClient.invalidateQueries({ queryKey: queryKeys.admin.transactionsRoot });
        if (transactionId !== null) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.admin.transactionDetail(transactionId),
          });
        }
        return;
      }
      const message =
        error.message ||
        (isZh ? '核实交付提交失败，请核对记录状态后重试。' : 'Failed to settle delivery.');
      setVerifyFeedback({ tone: 'error', message });
      toast.error(message);
    },
  });

  const handleClose = () => {
    if (settleMutation.isPending) return;
    setConfirmOpen(false);
    onClose();
  };

  const opStatus = operationStatusMeta(op?.status ?? tx?.operation_status, isZh);

  return (
    <>
      <DialogShell
        open={open}
        titleId={titleId}
        backdropClassName="modal-backdrop tx-detail-backdrop"
        className="modal-panel tx-detail-drawer"
        style={{ maxHeight: '100dvh', overflowY: 'hidden' }}
        closeOnBackdrop={!confirmOpen && !settleMutation.isPending}
        closeOnEscape={!confirmOpen && !settleMutation.isPending}
        onClose={handleClose}
      >
        <header className="tx-detail-header">
          <div className="grid gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="m-0 text-base font-semibold text-[var(--foreground)]">
                {isZh ? `资金流水详情 #${transactionId ?? ''}` : `Transaction #${transactionId ?? ''}`}
              </h2>
              {tx ? (
                <span
                  className={`status-pill ${tx.delta_cents >= 0 ? 'status-ok' : 'status-warn'}`}
                >
                  {tx.delta_cents >= 0 ? (isZh ? '入账' : 'Inflow') : isZh ? '支出' : 'Outflow'}
                </span>
              ) : null}
            </div>
            <p className="m-0 text-xs text-[var(--muted)]">
              {isZh
                ? '只读审计视角：完整展示原流水、关联钱包操作、已结算凭据与关联订单。'
                : 'Read-only audit view of the ledger row, linked wallet operation, settlement record, and order.'}
            </p>
          </div>
          <IconButton
            className="modal-close-btn"
            title={text.common.close}
            ariaLabel={text.common.close}
            disabled={settleMutation.isPending}
            onClick={handleClose}
          >
            <X size={16} />
          </IconButton>
        </header>

        <div className="tx-detail-body" data-testid="tx-detail-body">
          {detailQuery.isLoading ? (
            <div className="py-10 text-center">
              <LoadingIndicator label={text.common.loading} />
            </div>
          ) : detailQuery.isError || !tx ? (
            <div className="batch-alert-banner" role="alert">
              <div className="flex items-center justify-between gap-3">
                <span>
                  {detailQuery.error instanceof Error
                    ? detailQuery.error.message
                    : isZh
                      ? '流水详情加载失败'
                      : 'Failed to load transaction detail'}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    void detailQuery.refetch();
                  }}
                >
                  {text.common.retry}
                </Button>
              </div>
            </div>
          ) : (
            <>
              {verifyFeedback ? (
                <div
                  role={verifyFeedback.tone === 'error' ? 'alert' : 'status'}
                  className={
                    verifyFeedback.tone === 'error'
                      ? 'batch-alert-banner'
                      : 'order-confirm-banner'
                  }
                  data-testid="tx-verify-feedback"
                >
                  <span>{verifyFeedback.message}</span>
                </div>
              ) : null}

              {/* 1. 流水基础信息 */}
              <section className="tx-section" aria-label={isZh ? '流水明细' : 'Ledger details'}>
                <div className="tx-section-head">
                  <h3 className="tx-section-title">{isZh ? '流水基础信息' : 'Ledger entry'}</h3>
                  <span className="text-xs text-[var(--muted)] tabular-nums">
                    {formatAbsoluteTime(tx.created_at, isZh)}
                  </span>
                </div>
                <dl className="tx-kv-grid">
                  <div className="tx-kv-item">
                    <dt>{isZh ? '流水编号' : 'Ledger ID'}</dt>
                    <dd>
                      <code className="tabular-nums">#{tx.id}</code>
                    </dd>
                  </div>
                  <div className="tx-kv-item">
                    <dt>{isZh ? '钱包操作 ID' : 'Operation ID'}</dt>
                    <dd>
                      {tx.operation_id ? (
                        <code className="tabular-nums">#{tx.operation_id}</code>
                      ) : (
                        '—'
                      )}
                    </dd>
                  </div>
                  <div className="tx-kv-item">
                    <dt>{isZh ? '所属用户' : 'User'}</dt>
                    <dd>
                      {tx.user_email || `#${tx.user_id}`}{' '}
                      <span className="text-xs text-[var(--muted)] tabular-nums">
                        (#{tx.user_id})
                      </span>
                    </dd>
                  </div>
                  <div className="tx-kv-item">
                    <dt>{isZh ? '变动类型' : 'Reason'}</dt>
                    <dd>{reasonLabel(tx.reason, !isZh)}</dd>
                  </div>
                  <div className="tx-kv-item">
                    <dt>{isZh ? '资金变动（元）' : 'Money delta'}</dt>
                    <dd>
                      <span
                        className={
                          tx.delta_cents > 0
                            ? 'tx-amount-in'
                            : tx.delta_cents < 0
                              ? 'tx-amount-out'
                              : 'tx-amount-zero'
                        }
                      >
                        {formatSignedMoney(tx.delta_cents)}
                      </span>
                    </dd>
                  </div>
                  <div className="tx-kv-item">
                    <dt>{isZh ? '操作者' : 'Actor'}</dt>
                    <dd>
                      {tx.actor_email ||
                        (tx.actor_id ? `#${tx.actor_id}` : isZh ? '系统 / 本人' : 'System / Self')}
                    </dd>
                  </div>
                  {tx.delta_calls !== 0 ? (
                    <div className="tx-kv-item is-wide">
                      <dt>{isZh ? '附带调用次数变动（独立次数钱包）' : 'Call wallet delta (separate)'}</dt>
                      <dd className="flex flex-wrap items-center gap-2">
                        <span className="tx-calls-chip">
                          {formatSignedCalls(tx.delta_calls, isZh)}
                        </span>
                        <span className="text-xs text-[var(--muted)]">
                          {isZh
                            ? '次数单独记入调用钱包，不计入资金合计'
                            : 'Tracked in call wallet only, excluded from currency sums'}
                        </span>
                      </dd>
                    </div>
                  ) : null}
                  <div className="tx-kv-item is-wide">
                    <dt>{isZh ? '参考号 (Ref ID)' : 'Reference ID'}</dt>
                    <dd>
                      {tx.ref_id ? <code className="automation-code">{tx.ref_id}</code> : '—'}
                    </dd>
                  </div>
                  <div className="tx-kv-item is-wide">
                    <dt>{isZh ? '备注' : 'Note'}</dt>
                    <dd>{tx.note || '—'}</dd>
                  </div>
                </dl>
              </section>

              {/* 2. 关联钱包操作 */}
              {op ? (
                <section className="tx-section" aria-label={isZh ? '关联钱包操作' : 'Wallet operation'}>
                  <div className="tx-section-head">
                    <h3 className="tx-section-title">
                      {isZh ? '关联钱包操作' : 'Linked wallet operation'}
                    </h3>
                    {opStatus ? (
                      <span className={`status-pill ${opStatus.tone}`}>{opStatus.label}</span>
                    ) : null}
                  </div>
                  <div className="tx-inset-box">
                    <dl className="tx-kv-grid">
                      <div className="tx-kv-item">
                        <dt>{isZh ? '操作 ID' : 'Operation ID'}</dt>
                        <dd>
                          <code className="tabular-nums">#{op.id}</code>
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '业务种类' : 'Kind'}</dt>
                        <dd>{reasonLabel(op.kind, !isZh)}</dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '原操作金额' : 'Original amount'}</dt>
                        <dd className="tabular-nums font-medium">{formatSignedMoney(op.cents)}</dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '已退回金额' : 'Refunded amount'}</dt>
                        <dd className="tabular-nums">{money(op.refunded_cents)}</dd>
                      </div>
                      <div className="tx-kv-item is-wide">
                        <dt>{isZh ? '部分交付规则' : 'Partial delivery rule'}</dt>
                        <dd>
                          {op.partial
                            ? isZh
                              ? '允许按实际交付数量核算部分应收并退还差额'
                              : 'Partial delivery supported (final due between ¥0.00 and full debit)'
                            : isZh
                              ? '仅支持全额已交付或完全未交付（¥0.00）'
                              : 'Full delivery or full refund (¥0.00) only'}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              ) : null}

              {/* 3. 已完成核实结算凭据（只读） */}
              {settlement ? (
                <section
                  className="tx-section"
                  aria-label={isZh ? '交付核实记录' : 'Delivery settlement evidence'}
                  data-testid="tx-settlement-evidence"
                >
                  <div className="tx-section-head">
                    <h3 className="tx-section-title">
                      {isZh ? '已完成的核实交付凭据' : 'Completed verification settlement'}
                    </h3>
                    <span className="status-pill status-ok">
                      <CheckCircle2 size={12} aria-hidden="true" />
                      {isZh ? '已结算' : 'Settled'}
                    </span>
                  </div>
                  <div className="tx-inset-box">
                    <dl className="tx-kv-grid">
                      <div className="tx-kv-item">
                        <dt>{isZh ? '最终应收' : 'Final due'}</dt>
                        <dd className="tabular-nums font-medium">{money(settlement.due_cents)}</dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '退回钱包金额' : 'Refunded to wallet'}</dt>
                        <dd className="tabular-nums font-medium">
                          {settlement.refund_cents > 0
                            ? money(settlement.refund_cents)
                            : isZh
                              ? '¥0.00（无退款）'
                              : '¥0.00 (No refund)'}
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '退款流水编号' : 'Refund ledger ID'}</dt>
                        <dd>
                          {settlement.refund_ledger_id ? (
                            <code className="tabular-nums">#{settlement.refund_ledger_id}</code>
                          ) : (
                            '—'
                          )}
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '核实操作人' : 'Verified by'}</dt>
                        <dd>
                          {settlement.actor_email ||
                            (settlement.actor_id ? `#${settlement.actor_id}` : settlement.actor_kind)}
                        </dd>
                      </div>
                      <div className="tx-kv-item is-wide">
                        <dt>{isZh ? '核实原因' : 'Verification reason'}</dt>
                        <dd>{settlement.reason}</dd>
                      </div>
                      <div className="tx-kv-item is-wide">
                        <dt>{isZh ? '结算时间' : 'Settled at'}</dt>
                        <dd className="tabular-nums">
                          {formatAbsoluteTime(settlement.settled_at, isZh)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              ) : null}

              {/* 4. 关联订单摘要（仅同时持有 orders 权限时显示跳转按钮，绝不跨权） */}
              {linkedOrder ? (
                <section
                  className="tx-section"
                  aria-label={isZh ? '关联订单' : 'Linked order'}
                  data-testid="tx-linked-order"
                >
                  <div className="tx-section-head">
                    <h3 className="tx-section-title">{isZh ? '关联订单' : 'Linked order'}</h3>
                    {canViewOrders ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        leadingIcon={<ExternalLink size={13} />}
                        data-testid="tx-open-order-btn"
                        onClick={onNavigateOrders}
                      >
                        {isZh ? '前往订单管理' : 'Open orders'}
                      </Button>
                    ) : null}
                  </div>
                  <div className="tx-inset-box">
                    <dl className="tx-kv-grid">
                      <div className="tx-kv-item">
                        <dt>{isZh ? '订单号' : 'Order no.'}</dt>
                        <dd>
                          <code className="automation-code">{linkedOrder.order_no}</code>
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '订单金额' : 'Order amount'}</dt>
                        <dd className="tabular-nums font-medium">
                          {money(linkedOrder.amount_cents)}
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '订单类型' : 'Order kind'}</dt>
                        <dd>
                          {linkedOrder.kind === 'topup'
                            ? isZh
                              ? '余额充值'
                              : 'Top-up'
                            : isZh
                              ? '套餐购买'
                              : 'Plan'}
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '订单状态' : 'Order status'}</dt>
                        <dd>
                          <OrderStatusPill status={linkedOrder.status} />
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              ) : null}

              {/* 5. Root 专属「核实交付」流程（仅对未结算且 can_verify=true 的原扣款开放） */}
              {canVerify && op ? (
                <section
                  className="tx-section"
                  aria-label={isZh ? 'Root 核实交付' : 'Root delivery verification'}
                  data-testid="tx-verify-section"
                >
                  <div className="tx-section-head">
                    <h3 className="tx-section-title flex items-center gap-1.5">
                      <ShieldCheck size={15} aria-hidden="true" />
                      <span>{isZh ? '核实交付（Root 专属）' : 'Verify delivery (Root only)'}</span>
                    </h3>
                    <span className="status-pill status-warn">
                      {isZh ? '单条二次确认' : 'Double confirmation'}
                    </span>
                  </div>

                  <form
                    className="tx-verify-box"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!canReviewSubmit || settleMutation.isPending) return;
                      setVerifyFeedback(null);
                      setConfirmOpen(true);
                    }}
                  >
                    <p className="m-0 text-xs leading-5 text-[var(--muted)]">
                      {isZh
                        ? '以下核实对象均锁定自当前原扣款流水，不可手动改填对象编号。输入最终应收金额后系统实时计算应退差额，二次确认后一次性结算且并发防重复退款。'
                        : 'Target identity is locked to this original debit entry. Enter the final amount due to preview the refund delta, then confirm to settle once.'}
                    </p>

                    {/* 只读锁定对象信息（严禁可编辑输入框） */}
                    <div className="tx-verify-readonly-grid" data-testid="tx-verify-readonly">
                      <div className="tx-kv-item">
                        <dt>{isZh ? '所属用户' : 'User'}</dt>
                        <dd>
                          {tx.user_email || `#${tx.user_id}`}{' '}
                          <span className="text-xs text-[var(--muted)] tabular-nums">
                            (#{tx.user_id})
                          </span>
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '原实扣金额' : 'Original debit'}</dt>
                        <dd className="font-semibold tabular-nums">
                          {money(originalDebitCents)}
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '原钱包操作 ID' : 'Original operation ID'}</dt>
                        <dd>
                          <code className="tabular-nums">#{op.id}</code>
                        </dd>
                      </div>
                      <div className="tx-kv-item">
                        <dt>{isZh ? '原扣款流水 ID' : 'Original ledger ID'}</dt>
                        <dd>
                          <code className="tabular-nums">#{tx.id}</code>
                        </dd>
                      </div>
                    </div>

                    <fieldset className="grid min-w-0 gap-3" disabled={settleMutation.isPending}>
                      <label className="grid gap-1.5 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[var(--muted)]">
                            {isZh ? '最终应收（元）' : 'Final amount due (CNY)'}
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              className="btn-ghost text-xs"
                              onClick={() => setDueInput('0')}
                            >
                              {isZh ? '未交付 ¥0.00' : 'Zero ¥0.00'}
                            </button>
                            <button
                              type="button"
                              className="btn-ghost text-xs"
                              onClick={() => setDueInput(yuan(originalDebitCents))}
                            >
                              {isZh
                                ? `全额 ${money(originalDebitCents)}`
                                : `Full ${money(originalDebitCents)}`}
                            </button>
                          </div>
                        </div>
                        <Input
                          inputMode="decimal"
                          required
                          placeholder={isZh ? '例如 0 或输入最终应收金额' : 'e.g. 0 or final due'}
                          value={dueInput}
                          aria-label={isZh ? '最终应收（元）' : 'Final amount due (CNY)'}
                          aria-invalid={Boolean(dueInput) && !dueValid}
                          onChange={(e) => setDueInput(e.target.value)}
                        />
                        {partialRestrictionViolated ? (
                          <span className="text-xs text-[var(--bad)]" role="alert">
                            {isZh
                              ? `该笔操作不支持部分交付，最终应收只能填 0（全额退款）或 ${yuan(originalDebitCents)}（全额交付）。`
                              : `Partial delivery is not allowed for this operation. Enter either 0 or ${yuan(originalDebitCents)}.`}
                          </span>
                        ) : Boolean(dueInput) && !dueInRange ? (
                          <span className="text-xs text-[var(--bad)]" role="alert">
                            {isZh
                              ? `最终应收须在 ¥0.00 至 ${money(originalDebitCents)} 之间（最多两位小数）。`
                              : `Final due must be between ¥0.00 and ${money(originalDebitCents)}.`}
                          </span>
                        ) : null}
                      </label>

                      <div
                        className="tx-verify-refund-preview"
                        role="status"
                        data-testid="tx-verify-refund-preview"
                      >
                        <span className="text-xs font-medium text-[var(--muted)]">
                          {isZh ? '实时应退差额' : 'Computed refund delta'}
                        </span>
                        <strong className="tabular-nums text-[var(--foreground)]">
                          {refundDeltaCents === null
                            ? '—'
                            : refundDeltaCents === 0
                              ? isZh
                                ? '¥0.00（全额交付，无退款）'
                                : '¥0.00 (Full delivery, no refund)'
                              : isZh
                                ? `退回钱包 ${money(refundDeltaCents)}`
                                : `Refund ${money(refundDeltaCents)} to wallet`}
                        </strong>
                      </div>

                      <label className="grid gap-1.5 text-sm">
                        <span className="text-xs font-medium text-[var(--muted)]">
                          {isZh ? '核实原因（必填）' : 'Verification reason (required)'}
                        </span>
                        <textarea
                          className="input-textarea"
                          required
                          rows={3}
                          placeholder={
                            isZh
                              ? '请记录交付核实依据（如已核对实际发放结果与凭证）'
                              : 'Document the verified delivery evidence'
                          }
                          aria-label={isZh ? '核实原因' : 'Verification reason'}
                          value={reason}
                          aria-invalid={reasonBytes > 240}
                          onChange={(e) => setReason(e.target.value)}
                        />
                        <span className="text-xs tabular-nums text-[var(--muted)]">
                          {reasonBytes} / 240 {isZh ? 'UTF-8 字节' : 'UTF-8 bytes'}
                        </span>
                      </label>
                    </fieldset>

                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        disabled={!canReviewSubmit || settleMutation.isPending}
                        data-testid="tx-verify-review-btn"
                      >
                        {isZh ? '核实交付' : 'Verify delivery'}
                      </Button>
                    </div>
                  </form>
                </section>
              ) : null}
            </>
          )}
        </div>
      </DialogShell>

      <ConfirmModal
        open={confirmOpen && Boolean(tx && op && parsedDueCents !== null && refundDeltaCents !== null)}
        title={isZh ? '二次确认：提交交付核实结算' : 'Confirm delivery verification settlement'}
        description={
          isZh
            ? '请再次核对下方单笔核实明细。提交后将按最终应收完成一次性结算，差额立即退回用户钱包，不可撤销。'
            : 'Review this single-record settlement summary carefully. Submitting settles the operation once and immediately returns any refund delta to the user wallet.'
        }
        confirmText={isZh ? '确认提交核实结算' : 'Confirm settlement'}
        cancelText={text.common.cancel}
        danger={Boolean(refundDeltaCents && refundDeltaCents > 0)}
        confirmLoading={settleMutation.isPending}
        onConfirm={() => {
          if (
            settleMutation.isPending ||
            queryClient.isMutating({ mutationKey: SETTLE_MUTATION_KEY }) > 0
          ) {
            return;
          }
          settleMutation.mutate();
        }}
        onCancel={() => {
          if (!settleMutation.isPending) setConfirmOpen(false);
        }}
      >
        {tx && op && parsedDueCents !== null && refundDeltaCents !== null ? (
          <div className="tx-confirm-summary" data-testid="tx-verify-confirm-summary">
            <div className="tx-confirm-row">
              <span>{isZh ? '原操作 ID' : 'Operation ID'}</span>
              <strong className="tabular-nums">#{op.id}</strong>
            </div>
            <div className="tx-confirm-row">
              <span>{isZh ? '原扣款流水 ID' : 'Original ledger ID'}</span>
              <strong className="tabular-nums">#{tx.id}</strong>
            </div>
            <div className="tx-confirm-row">
              <span>{isZh ? '所属用户' : 'User'}</span>
              <strong>
                {tx.user_email || `#${tx.user_id}`} (#{tx.user_id})
              </strong>
            </div>
            <div className="tx-confirm-row">
              <span>{isZh ? '原实扣金额' : 'Original debit'}</span>
              <strong className="tabular-nums">{money(originalDebitCents)}</strong>
            </div>
            <div className="tx-confirm-row">
              <span>{isZh ? '最终应收' : 'Final due'}</span>
              <strong className="tabular-nums">{money(parsedDueCents)}</strong>
            </div>
            <div className="tx-confirm-row">
              <span>{isZh ? '应退差额' : 'Refund delta'}</span>
              <strong className="tabular-nums">
                {refundDeltaCents === 0
                  ? isZh
                    ? '¥0.00（全额交付，无退款）'
                    : '¥0.00 (Full delivery, no refund)'
                  : money(refundDeltaCents)}
              </strong>
            </div>
            <div className="tx-confirm-row">
              <span>{isZh ? '核实原因' : 'Reason'}</span>
              <strong>{reason.trim()}</strong>
            </div>
          </div>
        ) : null}
      </ConfirmModal>
    </>
  );
}
