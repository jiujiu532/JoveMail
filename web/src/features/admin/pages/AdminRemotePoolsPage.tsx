import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Layers,
  Mail,
  MousePointerClick,
} from 'lucide-react';
import { toast } from 'sonner';
import type { MessageSummary, PaginatedResponse } from '../../../api';
import {
  BulkActionDock,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  EmptyState,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
  type DataTableColumn,
  type DataTableRow,
  type DataTableSortState,
  type DataWorkbenchStatItem,
} from '../../../components/shared';
import { Button } from '../../../components/ui';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableSelection } from '../../../hooks/useTableSelection';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { runDeleteRowsEffect } from '../../../lib/feedback';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { ExportHistoryDrawer, ExportSplitButton, useTableExport } from '../../exports';
import {
  deleteAdminRemoteInventoryMessage,
  listAdminRemoteInventoryMessages,
  remoteMailboxKeys,
  type AdminRemoteInventoryItem,
  type AdminRemotePool,
} from '../../remote-mailbox/remoteMailboxApi';
import {
  adminRemoteInventoryT06Key,
  listAdminRemoteInventoryT06,
  type AdminRemoteInventorySortKey,
} from '../api/remoteInventoryApi';
import { AdminPageFrame } from '../components/AdminPageFrame';
import {
  AdminRemotePoolsManager,
  InventoryActions,
  InventoryConfirmation,
  InventoryStatus,
  type InventoryChange,
} from '../components/AdminRemotePoolsManager';
import { hasAdminPermission } from '../permissions';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

const MESSAGE_PAGE_SIZE = 20;

type FamilyFilter = 'all' | 'outlook' | 'gmail';
type InventoryStatusFilter =
  | 'all'
  | 'available'
  | 'assigned'
  | 'reading'
  | 'handover'
  | 'revoking'
  | 'quarantine'
  | 'expired'
  | 'retired';

type InventoryFilters = {
  family: FamilyFilter;
  pool_id: string;
  inventory_status: InventoryStatusFilter;
};

const FAMILY_FILTERS: readonly FamilyFilter[] = ['all', 'outlook', 'gmail'];

const INVENTORY_STATUS_FILTERS: readonly InventoryStatusFilter[] = [
  'all',
  'available',
  'assigned',
  'reading',
  'handover',
  'revoking',
  'quarantine',
  'expired',
  'retired',
];

const INVENTORY_SORT_KEYS: readonly AdminRemoteInventorySortKey[] = [
  'created_at',
  'email',
  'inventory_status',
  'access_generation',
];

const SORT_KEY_TO_COLUMN_KEY: Record<AdminRemoteInventorySortKey, string> = {
  created_at: 'created_at',
  email: 'address',
  inventory_status: 'status',
  access_generation: 'access_generation',
  id: 'created_at',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, AdminRemoteInventorySortKey> = {
  created_at: 'created_at',
  address: 'email',
  status: 'inventory_status',
  access_generation: 'access_generation',
};

const DEFAULT_INVENTORY_FILTERS: InventoryFilters = {
  family: 'all',
  pool_id: 'all',
  inventory_status: 'all',
};

const INVENTORY_FILTER_OPTIONS = {
  family: FAMILY_FILTERS,
  inventory_status: INVENTORY_STATUS_FILTERS,
} as const;

/** A04 远程号池库存统一导出白名单映射：邮箱地址列强制映射为脱敏列 masked_address，严禁暴露原始地址与凭据字段。 */
const INVENTORY_EXPORT_COLUMN_MAP: Readonly<Record<string, string | null>> = {
  select: null,
  address: 'masked_address',
  provider: 'provider_kind',
  status: 'inventory_status',
  access_generation: 'access_generation',
  assignee: null,
  assigned: null,
  created_at: 'created_at',
  actions: null,
};

function defaultSortDirection(sortKey: AdminRemoteInventorySortKey): 'asc' | 'desc' {
  if (sortKey === 'email' || sortKey === 'inventory_status') return 'asc';
  return 'desc';
}

function canDeleteProvider(kind: string) {
  return kind === 'microsoft_graph';
}

function isLeased(row: AdminRemoteInventoryItem) {
  return Boolean(row.assignee_user_id) && row.assignment_status === 'active';
}

function normalizeAdminMessages(
  data: PaginatedResponse<MessageSummary> | MessageSummary[] | undefined
): PaginatedResponse<MessageSummary> {
  if (!data) {
    return { items: [], page: 1, per_page: MESSAGE_PAGE_SIZE, total: 0, total_pages: 1 };
  }
  if (Array.isArray(data)) {
    return {
      items: data,
      page: 1,
      per_page: data.length || MESSAGE_PAGE_SIZE,
      total: data.length,
      total_pages: 1,
    };
  }
  return data;
}

export function AdminRemotePoolsPage({ embedded = false }: { embedded?: boolean }) {
  const user = useSessionUser();
  return <RemoteInventoryWorkbench key={user?.id} user={user} embedded={embedded} />;
}

function RemoteInventoryWorkbench({
  user,
  embedded,
}: {
  user: ReturnType<typeof useSessionUser>;
  embedded: boolean;
}) {
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const labels = text.adminPlaceholders;
  const queryClient = useQueryClient();
  const canInventory = hasAdminPermission(user, 'inventory');
  const accountScope = user?.id != null ? `u${user.id}` : 'anon';

  const urlState = useTableUrlState<InventoryFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultFilters: DEFAULT_INVENTORY_FILTERS,
    filterOptions: INVENTORY_FILTER_OPTIONS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: INVENTORY_SORT_KEYS,
  });

  const familyFilter = urlState.filters.family;
  const poolIdFilter = urlState.filters.pool_id;
  const statusFilter = urlState.filters.inventory_status;
  const sortKey: AdminRemoteInventorySortKey = INVENTORY_SORT_KEYS.includes(
    urlState.sort as AdminRemoteInventorySortKey
  )
    ? (urlState.sort as AdminRemoteInventorySortKey)
    : 'created_at';

  const parsedPoolId = useMemo(() => {
    if (!poolIdFilter || poolIdFilter === 'all') return undefined;
    const n = Number(poolIdFilter);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }, [poolIdFilter]);

  const [managerOpen, setManagerOpen] = useState(false);
  const [pickedPool, setPickedPool] = useState<AdminRemotePool | null>(null);
  const [pendingAction, setPendingAction] = useState<InventoryChange | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [messagePage, setMessagePage] = useState(1);
  const [resetVersion, setResetVersion] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<{
    message: MessageSummary;
    deleteProvider: boolean;
  } | null>(null);
  const messagesSectionRef = useRef<HTMLElement | null>(null);
  const deleteRowRef = useRef<HTMLElement | null>(null);

  const activePool = pickedPool && pickedPool.id === parsedPoolId ? pickedPool : null;

  function selectPool(next: AdminRemotePool | null) {
    setPickedPool(next);
    urlState.setFilter('pool_id', next ? String(next.id) : 'all');
    setManagerOpen(false);
    setSelectedId(null);
    setPendingAction(null);
    deleteRowRef.current = null;
    setPendingDelete(null);
  }

  useEffect(() => {
    if (!canInventory) {
      setPickedPool(null);
      setManagerOpen(false);
      setSelectedId(null);
      setPendingAction(null);
      deleteRowRef.current = null;
      setPendingDelete(null);
    }
  }, [canInventory]);

  const queryParams = useMemo(
    () => ({
      page: urlState.page,
      perPage: urlState.pageSize,
      family: familyFilter !== 'all' ? familyFilter : undefined,
      pool_id: parsedPoolId,
      inventory_status: statusFilter !== 'all' ? statusFilter : undefined,
      created_from: urlState.createdFrom || undefined,
      created_before: urlState.createdBefore || undefined,
      q: urlState.search.trim() || undefined,
      sort: sortKey,
      direction: urlState.direction,
    }),
    [
      familyFilter,
      parsedPoolId,
      sortKey,
      statusFilter,
      urlState.createdBefore,
      urlState.createdFrom,
      urlState.direction,
      urlState.page,
      urlState.pageSize,
      urlState.search,
    ]
  );

  const inventory = useQuery({
    queryKey: adminRemoteInventoryT06Key(accountScope, queryParams),
    queryFn: ({ signal }) => listAdminRemoteInventoryT06(queryParams, { signal }),
    enabled: canInventory,
  });

  useEffect(() => {
    if (inventory.isFetching || inventory.isError || !inventory.data) return;
    const lastValidPage = Math.max(1, inventory.data.total_pages || 1);
    if (urlState.page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [inventory.data, inventory.isError, inventory.isFetching, urlState]);

  const inventoryItems = useMemo(
    () =>
      canInventory && Array.isArray(inventory.data?.items)
        ? inventory.data.items.filter(
            (row) => row?.access_mode === 'pool' && (!parsedPoolId || row.pool_id === parsedPoolId)
          )
        : [],
    [canInventory, inventory.data, parsedPoolId]
  );

  // 多选状态严格与当前查看邮件详情项 selectedId 解耦，避免勾选干扰筛删视图。
  const pageItemIds = useMemo(() => inventoryItems.map((row) => row.id), [inventoryItems]);
  const selectionScopeKey = [
    accountScope,
    urlState.page,
    urlState.pageSize,
    familyFilter,
    parsedPoolId ?? 'all',
    statusFilter,
    urlState.search.trim(),
    urlState.createdFrom,
    urlState.createdBefore,
    sortKey,
    urlState.direction,
  ].join('|');

  const resolvedMatchingCount = useMemo(() => {
    if (!canInventory || inventory.isError || inventory.isPlaceholderData || !inventory.data) {
      return null;
    }
    return inventory.data.summary?.total ?? inventory.data.total ?? null;
  }, [canInventory, inventory.data, inventory.isError, inventory.isPlaceholderData]);

  const handleMembersInvalidated = useCallback(
    (clearedCount: number) => {
      toast.info(
        isZh
          ? `当前页库存记录已变化，已清空 ${clearedCount} 条勾选`
          : `Current page inventory changed — cleared ${clearedCount} selected items`
      );
    },
    [isZh]
  );

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: resolvedMatchingCount,
    scopeKey: selectionScopeKey,
    loading: inventory.isLoading || inventory.isFetching,
    error: inventory.isError,
    isPlaceholderData: inventory.isPlaceholderData,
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
    inventoryItems.length === 0 ||
    inventory.isLoading ||
    inventory.isFetching ||
    inventory.isPlaceholderData ||
    inventory.isError ||
    urlState.scopeActionsPaused;

  const selected = inventoryItems.find((row) => row.id === selectedId) ?? null;

  useEffect(() => {
    setMessagePage(1);
  }, [selectedId]);

  const messages = useQuery({
    queryKey: remoteMailboxKeys.adminInventoryMessages(selectedId ?? 0, messagePage),
    queryFn: () =>
      listAdminRemoteInventoryMessages(selectedId ?? 0, {
        page: messagePage,
        perPage: MESSAGE_PAGE_SIZE,
      }),
    placeholderData: (prev, prevQuery) =>
      selectedId != null && prevQuery?.queryKey[1] === selectedId ? prev : undefined,
    enabled: canInventory && Boolean(selected),
  });
  const messagePageData = normalizeAdminMessages(messages.data);

  const removeMessage = useMutation({
    mutationFn: (input: { connectionId: number; messageId: string; deleteProvider: boolean }) =>
      deleteAdminRemoteInventoryMessage(input.connectionId, input.messageId, {
        delete_provider: input.deleteProvider,
      }),
    onSuccess: async (_, variables) => {
      const targetRow = deleteRowRef.current;
      deleteRowRef.current = null;
      setPendingDelete(null);
      await runDeleteRowsEffect([variables.messageId], {
        singleTarget: targetRow,
        scope: messagesSectionRef.current,
      });
      await queryClient.invalidateQueries({
        queryKey: ['admin-remote-inventory-messages', variables.connectionId],
      });
      toast.success(text.adminPlaceholders.deleteFreed);
    },
    onError: (error: Error) =>
      toast.error(
        queryErrorMessage(
          error,
          isZh
            ? '邮件删除结果未确认，请刷新列表后核对。'
            : 'Deletion unconfirmed. Refresh the message list to verify.'
        )
      ),
  });

  const confirmDescription = !pendingDelete?.deleteProvider
    ? labels.deleteCopyConfirm
    : selected && isLeased(selected)
      ? labels.deleteProviderLeasedConfirm
      : labels.deleteProviderConfirm;

  const familyOptions = useMemo(
    () => [
      { value: 'all', label: isZh ? '全部厂商' : 'All providers' },
      { value: 'outlook', label: 'Outlook' },
      { value: 'gmail', label: 'Gmail' },
    ],
    [isZh]
  );

  const poolOptions = useMemo(() => {
    const map = new Map<number, string>();
    if (pickedPool) {
      map.set(pickedPool.id, `#${pickedPool.id} · ${pickedPool.name}`);
    }
    for (const row of inventoryItems) {
      if (row.pool_id && !map.has(row.pool_id)) {
        map.set(row.pool_id, `${isZh ? '号池' : 'Pool'} #${row.pool_id}`);
      }
    }
    if (parsedPoolId && !map.has(parsedPoolId)) {
      map.set(parsedPoolId, `${isZh ? '号池' : 'Pool'} #${parsedPoolId}`);
    }
    return [
      { value: 'all', label: isZh ? '全部号池' : 'All pools' },
      ...Array.from(map.entries())
        .sort(([a], [b]) => a - b)
        .map(([id, label]) => ({ value: String(id), label })),
    ];
  }, [inventoryItems, isZh, parsedPoolId, pickedPool]);

  const statusOptions = useMemo(
    () => [
      { value: 'all', label: isZh ? '全部状态' : 'All statuses' },
      { value: 'available', label: labels.inventoryAvailable },
      { value: 'assigned', label: labels.inventoryAssigned },
      { value: 'reading', label: isZh ? '读取中' : 'Reading' },
      { value: 'handover', label: isZh ? '交接中' : 'Handover pending' },
      { value: 'revoking', label: isZh ? '撤销中' : 'Revocation pending' },
      { value: 'quarantine', label: labels.inventoryQuarantine },
      { value: 'expired', label: labels.inventoryExpired },
      { value: 'retired', label: labels.inventoryRetired },
    ],
    [isZh, labels]
  );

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
        key: 'address',
        header: labels.colAddress,
        minWidth: '14rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      { key: 'provider', header: labels.colProvider, width: '7.5rem' },
      {
        key: 'status',
        header: labels.colInventoryStatus,
        width: '7.5rem',
        sortable: true,
        mobileBadge: true,
      },
      {
        key: 'access_generation',
        header: isZh ? '租约代次' : 'Generation',
        align: 'center',
        width: '6.5rem',
        sortable: true,
      },
      { key: 'assignee', header: labels.colAssignee, width: '7.5rem' },
      { key: 'assigned', header: isZh ? '租用时间' : 'Lease window', width: '11rem' },
      {
        key: 'created_at',
        header: isZh ? '创建时间' : 'Created',
        align: 'right',
        width: '10.5rem',
        sortable: true,
      },
      {
        key: 'actions',
        role: 'actions',
        header: isZh ? '库存操作' : 'Inventory actions',
        align: 'right',
        minWidth: '12rem',
        hideable: false,
      },
    ],
    [
      isZh,
      labels,
      selection,
      selectionInputsDisabled,
      workbenchCopy.deselectCurrentPage,
      workbenchCopy.selectCurrentPage,
    ]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-remote-inventory',
    mode: 'admin',
    userId: user?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'compact',
  });

  const getExportFilters = useCallback(() => {
    const next: Record<string, unknown> = {};
    if (familyFilter !== 'all') next.family = familyFilter;
    if (parsedPoolId !== undefined) next.pool_id = parsedPoolId;
    if (statusFilter !== 'all') next.inventory_status = statusFilter;
    if (urlState.createdFrom) next.created_from = urlState.createdFrom;
    if (urlState.createdBefore) next.created_before = urlState.createdBefore;
    if (urlState.search.trim()) next.q = urlState.search.trim();
    return next;
  }, [
    familyFilter,
    parsedPoolId,
    statusFilter,
    urlState.createdBefore,
    urlState.createdFrom,
    urlState.search,
  ]);

  const effectivePage = inventory.isError ? 1 : inventory.data?.page || urlState.page;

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
    resource: 'admin_remote_inventory',
    columnOrder: viewPrefs.columnOrder,
    hiddenColumnKeys: viewPrefs.hiddenColumnKeys,
    columnKeyMap: INVENTORY_EXPORT_COLUMN_MAP,
    getFilters: getExportFilters,
    getQueryMeta: getExportQueryMeta,
    selectedIds: selection.selectedIds,
    matchingCount: selection.matchingCount,
    scopeActionsPaused: urlState.scopeActionsPaused,
  });

  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const summary = inventory.data?.summary;
  const statsUnavailable =
    inventory.isError || (inventory.isLoading && !inventory.data) || !summary;
  const isRefreshing = inventory.isFetching && !inventory.isLoading && Boolean(inventory.data);

  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '全部库存' : 'Total',
        value: statsUnavailable ? null : (summary?.total ?? null),
        tone: 'neutral',
      },
      {
        key: 'available',
        label: labels.inventoryAvailable,
        value: statsUnavailable ? null : (summary?.available ?? null),
        tone: 'good',
      },
      {
        key: 'assigned',
        label: labels.inventoryAssigned,
        value: statsUnavailable ? null : (summary?.assigned ?? null),
        tone: 'warn',
      },
      {
        key: 'quarantined',
        label: labels.inventoryQuarantine,
        value: statsUnavailable ? null : (summary?.quarantined ?? null),
        tone: 'warn',
      },
      {
        key: 'disabled',
        label: isZh ? '停用/异常' : 'Disabled',
        value: statsUnavailable ? null : (summary?.disabled ?? null),
        tone: 'bad',
      },
    ],
    [isZh, labels, statsUnavailable, summary]
  );

  const rows: DataTableRow[] = inventoryItems.map((row) => {
    const rowChecked = selection.isSelected(row.id);
    return {
      key: row.id,
      selected: selectedId === row.id || rowChecked,
      cells: [
        <input
          key="select"
          type="checkbox"
          checked={rowChecked}
          disabled={selectionInputsDisabled}
          aria-label={workbenchCopy.selectRow(row.address)}
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => {
            const native = event.nativeEvent as MouseEvent;
            selection.toggleRow(row.id, { shiftKey: Boolean(native.shiftKey) });
          }}
        />,
        {
          content: (
            <button
              type="button"
              className="min-w-0 text-left"
              onClick={() => setSelectedId(row.id)}
            >
              <b className="block truncate">{row.address}</b>
              <small className="block truncate text-[var(--muted)]">
                {isZh ? '号池' : 'Pool'} #{row.pool_id}
                {row.display_name ? ` · ${row.display_name}` : ''}
              </small>
            </button>
          ),
        },
        canDeleteProvider(row.provider_kind) ? labels.providerGraph : labels.providerImap,
        <InventoryStatus key="status" row={row} />,
        <span
          key="generation"
          className="mail-inline-chip tabular-nums"
          data-access-generation={row.access_generation}
        >
          {isZh ? `第 ${row.access_generation} 代` : `Gen ${row.access_generation}`}
        </span>,
        isLeased(row) ? `${labels.leased} #${row.assignee_user_id}` : '—',
        row.assigned_at ? (
          <div key="assigned" className="text-xs tabular-nums">
            <div>{new Date(row.assigned_at).toLocaleString()}</div>
            {row.expires_at ? (
              <div>
                {isZh ? '至' : 'Until'} {new Date(row.expires_at).toLocaleString()}
              </div>
            ) : null}
          </div>
        ) : (
          '—'
        ),
        <span key="created_at" className="text-xs tabular-nums text-[var(--muted)]">
          {row.created_at ? new Date(row.created_at).toLocaleString() : '—'}
        </span>,
        <InventoryActions
          key="actions"
          row={row}
          disabled={inventory.isFetching || Boolean(pendingAction)}
          onChange={setPendingAction}
        />,
      ],
    };
  });

  const hasActiveFilter =
    familyFilter !== 'all' ||
    Boolean(parsedPoolId) ||
    statusFilter !== 'all' ||
    Boolean(urlState.search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    setPickedPool(null);
    urlState.resetAll({ keepPageSize: true });
    setSelectedId(null);
    setResetVersion((v) => v + 1);
  };

  const handleSortSelect = (next: string) => {
    const nextKey: AdminRemoteInventorySortKey = INVENTORY_SORT_KEYS.includes(
      next as AdminRemoteInventorySortKey
    )
      ? (next as AdminRemoteInventorySortKey)
      : 'created_at';
    urlState.setSort(nextKey, defaultSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(sortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortKey !== 'created_at' || urlState.direction !== 'desc';

  const inventorySection = canInventory ? (
    <div className="admin-ledger-stack dwb-workspace" id="admin-remote-inventory">
      {managerOpen ? (
        <AdminRemotePoolsManager onPick={selectPool} onClose={() => setManagerOpen(false)} />
      ) : null}
      {pendingAction ? (
        <InventoryConfirmation
          change={pendingAction}
          onClose={() => setPendingAction(null)}
          readCurrent={async () => {
            const latest = await inventory.refetch({ cancelRefetch: false });
            return latest.isSuccess
              ? latest.data?.items?.find((item) => item.id === pendingAction.row.id)
              : undefined;
          }}
        />
      ) : null}

      <DataWorkbenchToolbar
        ariaLabel={labels.inventory}
        scopeNotice={{
          missingSearchKeyword: urlState.missingSearchKeyword,
          queryScopeDegraded: urlState.queryScopeDegraded,
          onConfirmBroadenedScope: urlState.confirmBroadenedScope,
        }}
        timeRange={
          <DateTimeRangePicker
            value={urlState.timeRange}
            onChange={(nextRange) => urlState.setTimeRange(nextRange)}
            ariaLabel={isZh ? '按入库创建时间筛选' : 'Filter by inventory creation time'}
          />
        }
        search={{
          value: urlState.search,
          onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
          resetVersion,
          placeholder: isZh
            ? '搜索库存邮箱地址或备注...'
            : 'Search inventory email or display name...',
          ariaLabel: isZh ? '搜索号池库存' : 'Search remote inventory',
        }}
        filters={
          <>
            <SelectDropdown
              size="sm"
              className={
                familyFilter !== 'all'
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={familyFilter}
              options={familyOptions}
              ariaLabel={isZh ? '厂商类型' : 'Provider family'}
              onChange={(value) => urlState.setFilter('family', value as FamilyFilter)}
            />
            <SelectDropdown
              size="sm"
              className={
                parsedPoolId ? 'console-toolbar-select is-active' : 'console-toolbar-select'
              }
              value={parsedPoolId ? String(parsedPoolId) : 'all'}
              options={poolOptions}
              ariaLabel={isZh ? '所属号池' : 'Pool'}
              onChange={(value) => {
                if (value === 'all') {
                  setPickedPool(null);
                  urlState.setFilter('pool_id', 'all');
                } else {
                  urlState.setFilter('pool_id', value);
                }
                setSelectedId(null);
              }}
            />
            <SelectDropdown
              size="sm"
              className={
                statusFilter !== 'all'
                  ? 'console-toolbar-select is-active'
                  : 'console-toolbar-select'
              }
              value={statusFilter}
              options={statusOptions}
              ariaLabel={labels.colInventoryStatus}
              onChange={(value) =>
                urlState.setFilter('inventory_status', value as InventoryStatusFilter)
              }
            />
          </>
        }
        hasActiveFilters={hasActiveFilter}
        onReset={handleResetAll}
        resetLabel={text.common.reset}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {activePool ? (
              <span className="mail-inline-chip max-w-48 truncate" title={activePool.name}>
                #{activePool.id} · {activePool.name}
              </span>
            ) : null}
            <ExportSplitButton {...exportModel.toolbarButtonProps} />
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setManagerOpen(true)}
              leadingIcon={<Layers size={14} />}
            >
              {isZh ? '管理号池' : 'Manage pools'}
            </Button>
          </div>
        }
        stats={statItems}
        statsAriaLabel={isZh ? '号池库存统计' : 'Inventory summary'}
        statsUnavailable={statsUnavailable}
        statsUnavailableLabel={isZh ? '库存统计不可用' : 'Inventory stats unavailable'}
        statsExtra={<InfoTip wide text={labels.inventoryHint} />}
        refreshing={isRefreshing}
        onRefresh={() => void inventory.refetch()}
        refreshLabel={isZh ? '刷新库存' : 'Refresh inventory'}
        sortControl={
          <div className="inline-flex items-center gap-1">
            <SelectDropdown
              size="sm"
              align="end"
              className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
              value={sortKey}
              ariaLabel={isZh ? '库存排序方式' : 'Sort inventory'}
              onChange={handleSortSelect}
              options={[
                { value: 'created_at', label: isZh ? '按创建时间' : 'By created time' },
                { value: 'email', label: isZh ? '按邮箱地址' : 'By email' },
                { value: 'inventory_status', label: isZh ? '按库存状态' : 'By status' },
                { value: 'access_generation', label: isZh ? '按租约代次' : 'By generation' },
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
      />

      <div className="console-list-table-box">
        <DataTable
          ariaLabel={labels.inventory}
          density={viewPrefs.density}
          emptyLabel={labels.inventoryEmpty}
          emptyIcon={<Layers size={18} strokeWidth={1.65} />}
          emptyDescription={
            hasActiveFilter
              ? isZh
                ? '当前筛选条件下没有匹配的库存账号。'
                : 'No inventory accounts match the current filters.'
              : isZh
                ? '可在右上角「管理号池」中创建号池并导入库存账号。'
                : 'Use "Manage pools" above to create a pool and import inventory accounts.'
          }
          emptyAction={
            hasActiveFilter ? (
              <Button variant="ghost" size="sm" type="button" onClick={handleResetAll}>
                {text.common.reset}
              </Button>
            ) : undefined
          }
          loading={inventory.isLoading}
          refreshing={isRefreshing}
          loadingLabel={text.common.loading}
          error={inventory.isError}
          errorLabel={queryErrorMessage(inventory.error, labels.inventoryEmpty)}
          retryLabel={text.common.retry}
          onRetry={() => inventory.refetch()}
          retryPending={inventory.isFetching}
          columns={columns}
          columnOrder={viewPrefs.columnOrder}
          columnWidths={viewPrefs.columnWidths}
          hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
          onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
          hiddenLabel={text.common.noColumnsSelected}
          showAllColumnsLabel={text.common.showAllColumns}
          sortState={tableSortState}
          onSortChange={(nextSort) => {
            const mapped = COLUMN_KEY_TO_SORT_KEY[nextSort.key];
            if (mapped) {
              const nextDirection =
                mapped === sortKey ? nextSort.direction : defaultSortDirection(mapped);
              urlState.setSort(mapped, nextDirection, { resetPage: true });
            }
          }}
          rows={rows}
        />
      </div>

      <div className="console-list-pager-bar">
        <PaginationControls
          page={effectivePage}
          totalPages={inventory.isError ? 1 : Math.max(1, inventory.data?.total_pages || 1)}
          totalItems={inventory.isError ? undefined : inventory.data?.total}
          disabled={inventory.isError}
          rowsPerPage={urlState.pageSize}
          rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
          rowsPerPageLabel={text.common.rowsPerPage}
          onPageChange={(next) => {
            urlState.setPage(next);
            setSelectedId(null);
            deleteRowRef.current = null;
            setPendingDelete(null);
          }}
          onRowsPerPageChange={(nextSize) => {
            urlState.setPageSize(nextSize);
            setSelectedId(null);
            deleteRowRef.current = null;
            setPendingDelete(null);
          }}
        />
      </div>

      <BulkActionDock
        count={inventory.isError || inventory.isPlaceholderData ? 0 : selection.selectedCount}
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

      {selected ? (
        <section className="panel admin-table-panel" ref={messagesSectionRef}>
          <div className="panel-header admin-panel-header">
            <div>
              <h2>{labels.screenDelete}</h2>
              <p>{selected.address}</p>
            </div>
          </div>
          <DataTable
            ariaLabel={labels.screenDelete}
            density="compact"
            emptyLabel={text.inbox.empty}
            emptyIcon={<Mail size={18} strokeWidth={1.65} />}
            emptyDescription={
              isZh
                ? '该库存邮箱当前没有可筛删的同步邮件。'
                : 'No synced messages available to screen in this inventory mailbox.'
            }
            loading={messages.isLoading}
            loadingLabel={text.common.loading}
            error={messages.isError}
            errorLabel={queryErrorMessage(messages.error, text.inbox.empty)}
            retryLabel={text.common.retry}
            onRetry={() => messages.refetch()}
            retryPending={messages.isFetching}
            columns={[
              { key: 'subject', header: text.inbox.messages, minWidth: '12rem' },
              { key: 'from', header: labels.colFrom, minWidth: '10rem' },
              { key: 'actions', role: 'actions', header: labels.screenDelete, width: '14rem' },
            ]}
            rows={messagePageData.items.map((message) => ({
              key: message.id,
              cells: [
                message.subject || text.common.noSubject,
                message.from_address,
                {
                  content: (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={removeMessage.isPending}
                        onClick={(event) => {
                          deleteRowRef.current = event.currentTarget.closest(
                            'tr, .data-table-mobile-card'
                          ) as HTMLElement | null;
                          setPendingDelete({ message, deleteProvider: false });
                        }}
                      >
                        {labels.deleteCopy}
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={!canDeleteProvider(selected.provider_kind) || removeMessage.isPending}
                        title={
                          canDeleteProvider(selected.provider_kind)
                            ? undefined
                            : labels.deleteProviderDisabled
                        }
                        onClick={(event) => {
                          if (!canDeleteProvider(selected.provider_kind)) return;
                          deleteRowRef.current = event.currentTarget.closest(
                            'tr, .data-table-mobile-card'
                          ) as HTMLElement | null;
                          setPendingDelete({ message, deleteProvider: true });
                        }}
                      >
                        {labels.deleteProvider}
                      </Button>
                    </div>
                  ),
                },
              ],
            }))}
          />
          <PaginationControls
            page={messagePageData.page || messagePage}
            totalPages={messagePageData.total_pages || 1}
            totalItems={messagePageData.total}
            onPageChange={setMessagePage}
          />
        </section>
      ) : (
        <EmptyState
          variant="quiet"
          tone="neutral"
          icon={<MousePointerClick size={15} strokeWidth={1.65} />}
          label={labels.pickInventoryRow}
        />
      )}

      <ConfirmModal
        open={Boolean(pendingDelete && selected)}
        title={pendingDelete?.deleteProvider ? labels.deleteProvider : labels.deleteCopy}
        description={confirmDescription}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={removeMessage.isPending}
        onCancel={() => {
          if (removeMessage.isPending) return;
          deleteRowRef.current = null;
          setPendingDelete(null);
        }}
        onConfirm={() => {
          if (!pendingDelete || !selected) return;
          return removeMessage.mutateAsync({
            connectionId: selected.id,
            messageId: pendingDelete.message.id,
            deleteProvider: pendingDelete.deleteProvider,
          });
        }}
      />

      <ExportHistoryDrawer {...exportModel.historyDrawerProps} />
    </div>
  ) : null;

  if (embedded) return inventorySection;

  return (
    <AdminPageFrame title={text.page['admin-remote-pools']} description={labels.inventoryHint}>
      {inventorySection}
    </AdminPageFrame>
  );
}
