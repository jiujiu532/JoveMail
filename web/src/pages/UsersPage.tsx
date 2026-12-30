import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Award,
  Ban,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Pencil,
  Search,
  SearchX,
  Trash2,
  UserCog,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  APIKey,
  AdminUsersSummary,
  PaginatedResponse,
  PlanDTO,
  User,
} from '../api';
import { api, patchJSON, postJSON } from '../api';
import { roleText, useText } from '../locales';
import { notifySuccess, runDeleteRowsEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { boolBadge, formatAPIKeyExpiry, relativeTime } from '../lib/display';
import { displayName, displaySubtitle } from '../lib/userDisplay';
import { useSessionUser } from '../hooks/useSessionUser';
import { useTableSelection } from '../hooks/useTableSelection';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { useTableViewPreferences } from '../hooks/useTableViewPreferences';
import {
  BulkActionDock,
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableToolbar,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  InfoTip,
  PaginationControls,
  QuotaThermometer,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
  useWorkbenchCopy,
} from '../components/shared';
import type {
  DataTableColumn,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../components/shared';
import { AdminPermissionsDialog } from '../features/admin/components/AdminPermissionsDialog';
import { UserEntitlementsDialog } from '../features/admin/components/UserEntitlementsDialog';
import { canExportAdminResource, isSiteRoot } from '../features/admin/permissions';
import { ExportHistoryDrawer, ExportSplitButton, useTableExport } from '../features/exports';
import { CreateUserDialog } from './CreateUserDialog';
import { EditUserDialog } from './EditUserDialog';
import { type UserForm, buildCreatePayload, buildUpdatePayload } from './userFormHelpers';
import '../styles/admin.css';
import '../styles/data-workspace.css';
import '../styles/users.css';

const USER_API_KEY_PAGE_SIZE_OPTIONS = [5, 10, 20];
const USER_ROLE_FILTER_OPTIONS = ['all', 'admin', 'user'] as const;
const USER_STATUS_FILTER_OPTIONS = ['all', 'enabled', 'disabled'] as const;
const USER_SORT_KEYS = [
  'created_at',
  'email',
  'used_today',
  'total_used',
  'last_used_at',
  'id',
] as const;

type AdminUserSortKey = (typeof USER_SORT_KEYS)[number];

const SORT_KEY_TO_COLUMN_KEY: Record<AdminUserSortKey, string> = {
  created_at: 'created',
  email: 'email',
  used_today: 'today-usage',
  total_used: 'total-usage',
  last_used_at: 'last-used',
  id: 'email',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, AdminUserSortKey> = {
  created: 'created_at',
  email: 'email',
  'today-usage': 'used_today',
  'total-usage': 'total_used',
  'last-used': 'last_used_at',
};

function defaultUserSortDirection(sortKey: AdminUserSortKey): 'asc' | 'desc' {
  if (sortKey === 'email') return 'asc';
  return 'desc';
}

type UserTableFilters = {
  role: 'all' | User['role'];
  status: 'all' | 'enabled' | 'disabled';
  plan_id: string;
};

const DEFAULT_USER_FILTERS: UserTableFilters = {
  role: 'all',
  status: 'all',
  plan_id: 'all',
};

const USER_FILTER_OPTIONS = {
  role: USER_ROLE_FILTER_OPTIONS,
  status: USER_STATUS_FILTER_OPTIONS,
} as const;

function isValidPlanFilterValue(value: string): boolean {
  return value === 'all' || value === 'free' || value === 'none' || /^[1-9]\d*$/.test(value);
}

const USER_FILTER_VALIDATORS = {
  plan_id: isValidPlanFilterValue,
} as const;

/** A12 用户管理统一导出白名单映射：仅允许登记基础安全列，严禁映射密码、管理权限、配额密钥或操作列。 */
const USER_EXPORT_COLUMN_MAP: Readonly<Record<string, string | null>> = {
  select: null,
  expand: null,
  email: 'email',
  role: 'role',
  plan: 'effective_plan_name',
  enabled: 'enabled',
  'today-usage': null,
  'total-usage': null,
  'last-used': null,
  created: 'created_at',
  actions: null,
};

type AdminUsersResponse = PaginatedResponse<User> & {
  plan_options: Pick<PlanDTO, 'id' | 'code' | 'name'>[];
  summary?: AdminUsersSummary;
};

export function UsersPage({ currentUser }: { currentUser: User }) {
  const queryClient = useQueryClient();
  const text = useText();
  const workbenchCopy = useWorkbenchCopy();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const sessionUser = useSessionUser();
  const effectiveActor = sessionUser !== undefined ? sessionUser : currentUser;
  const canExportUsers = canExportAdminResource(effectiveActor, 'users');
  const root = isSiteRoot(currentUser);
  const [grantTarget, setGrantTarget] = useState<User | null>(null);
  const [entitlementsTarget, setEntitlementsTarget] = useState<User | null>(null);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);

  const urlState = useTableUrlState<UserTableFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    searchParam: 'q',
    defaultSearch: '',
    defaultFilters: DEFAULT_USER_FILTERS,
    filterOptions: USER_FILTER_OPTIONS,
    filterValidators: USER_FILTER_VALIDATORS,
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: USER_SORT_KEYS,
  });

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    search,
    setSearch,
    filters,
    setFilter,
    missingSearchKeyword,
    queryScopeDegraded,
    scopeActionsPaused,
    confirmBroadenedScope,
  } = urlState;

  const roleFilter = filters.role;
  const statusFilter = filters.status;
  const planFilter = filters.plan_id;
  const sortKey: AdminUserSortKey = USER_SORT_KEYS.includes(urlState.sort as AdminUserSortKey)
    ? (urlState.sort as AdminUserSortKey)
    : 'created_at';
  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const hasActiveUserFilters =
    roleFilter !== 'all' ||
    statusFilter !== 'all' ||
    planFilter !== 'all' ||
    Boolean(urlState.timeRange);
  const hasActiveUserQuery =
    Boolean(search.trim()) ||
    hasActiveUserFilters ||
    missingSearchKeyword ||
    queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const [expandedUserIds, setExpandedUserIds] = useState<number[]>([]);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [disableTarget, setDisableTarget] = useState<User | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null);
  const [dissolveTarget, setDissolveTarget] = useState<HTMLElement | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<number | null>(null);
  const userFeedbackOriginRef = useRef<HTMLElement | null>(null);
  const usersTableRef = useRef<HTMLElement | null>(null);
  const deleteInFlightRef = useRef(false);

  const users = useQuery({
    queryKey: [
      'users',
      currentUser.id,
      root,
      page,
      pageSize,
      search.trim(),
      roleFilter,
      statusFilter,
      planFilter,
      urlState.createdFrom,
      urlState.createdBefore,
      sortKey,
      urlState.direction,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(page),
        per_page: String(pageSize),
        sort: sortKey,
        direction: urlState.direction,
      });
      const term = search.trim();
      if (term) params.set('q', term);
      if (roleFilter !== 'all') params.set('role', roleFilter);
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (planFilter !== 'all') params.set('plan_id', planFilter);
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return api<AdminUsersResponse>(`/api/admin/users?${params.toString()}`, { signal });
    },
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (users.isFetching || users.isError || !users.data) return;
    const lastValidPage = Math.max(1, users.data.total_pages || 1);
    if (page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [page, urlState, users.data, users.isError, users.isFetching]);

  const userPage = users.data;
  const planOptions = (userPage?.plan_options || []).map((plan) => ({
    value: plan.code === 'free' ? 'free' : String(plan.id),
    label: plan.name || plan.code,
  }));
  if (!planOptions.some(({ value }) => value === 'free')) {
    planOptions.unshift({ value: 'free', label: text.users.planFreeBadge });
  }
  if (
    planFilter !== 'all' &&
    planFilter !== 'none' &&
    !planOptions.some(({ value }) => value === planFilter)
  ) {
    planOptions.push({ value: planFilter, label: `#${planFilter}` });
  }
  const visibleUsers = useMemo(() => userPage?.items ?? [], [userPage?.items]);
  const pageItemIds = useMemo(() => visibleUsers.map((item) => item.id), [visibleUsers]);
  const selectionScopeKey = [
    `u${currentUser.id}`,
    root ? 'root' : 'admin',
    page,
    pageSize,
    search.trim(),
    roleFilter,
    statusFilter,
    planFilter,
    urlState.createdFrom,
    urlState.createdBefore,
    sortKey,
    urlState.direction,
  ].join('|');

  const resolvedMatchingCount = useMemo(() => {
    if (users.isError || users.isPlaceholderData || !userPage) return null;
    return userPage.total ?? userPage.summary?.total ?? null;
  }, [userPage, users.isError, users.isPlaceholderData]);

  const handleMembersInvalidated = useCallback(
    (clearedCount: number) => {
      toast.info(
        isZh
          ? `当前页用户列表已变化，已清空 ${clearedCount} 条勾选`
          : `Current page users changed — cleared ${clearedCount} selected items`
      );
    },
    [isZh]
  );

  const selection = useTableSelection<number>({
    pageItemIds,
    matchingCount: resolvedMatchingCount,
    scopeKey: selectionScopeKey,
    loading: users.isLoading || users.isFetching,
    error: users.isError,
    isPlaceholderData: users.isPlaceholderData,
    scopeActionsPaused,
    onMembersInvalidated: handleMembersInvalidated,
  });

  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selection.somePageSelected;
    }
  }, [selection.somePageSelected]);

  const selectionInputsDisabled =
    visibleUsers.length === 0 ||
    users.isLoading ||
    users.isFetching ||
    users.isPlaceholderData ||
    users.isError ||
    scopeActionsPaused;
  const latestGrantTarget = useMemo(() => {
    if (!grantTarget) return null;
    return visibleUsers.find((item) => item.id === grantTarget.id) ?? grantTarget;
  }, [grantTarget, visibleUsers]);
  const latestEntitlementsTarget = useMemo(() => {
    if (!entitlementsTarget) return null;
    return visibleUsers.find((item) => item.id === entitlementsTarget.id) ?? entitlementsTarget;
  }, [entitlementsTarget, visibleUsers]);

  const reloadGrantTarget = async (): Promise<User | null> => {
    if (!grantTarget) return null;
    const refetched = await users.refetch();
    if (refetched.error) {
      throw refetched.error;
    }
    const fromPage = refetched.data?.items.find((item) => item.id === grantTarget.id);
    if (fromPage) {
      setGrantTarget(fromPage);
      return fromPage;
    }
    // 目标账号不在当前页时，兜底按 q=email 查一次以同步最新权限与 authz_revision。
    const params = new URLSearchParams({
      page: '1',
      per_page: String(DEFAULT_STANDARD_PAGE_SIZE),
      q: grantTarget.email,
    });
    const fallback = await api<PaginatedResponse<User>>(`/api/admin/users?${params.toString()}`);
    const matched = fallback.items.find((item) => item.id === grantTarget.id) ?? null;
    if (matched) {
      setGrantTarget(matched);
    }
    return matched;
  };

  const userColumns = useMemo<DataTableColumn[]>(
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
        key: 'expand',
        header: <span className="sr-only">{text.users.apiKeysTitle}</span>,
        align: 'center',
        width: '2.75rem',
        hideable: false,
        lockedOrder: true,
        mobileBadge: true,
      },
      {
        key: 'email',
        header: text.users.account,
        minWidth: '12rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      { key: 'role', header: text.users.role, width: '5.5rem', mobileSubtitle: true },
      { key: 'plan', header: text.users.planColumn, width: '6.5rem', mobilePriority: 1 },
      { key: 'enabled', header: text.users.enabled, align: 'center', width: '4.5rem', mobileBadge: true },
      {
        key: 'today-usage',
        header: text.users.todayUsage,
        align: 'right',
        width: '5.5rem',
        sortable: true,
        mobilePriority: 2,
      },
      {
        key: 'total-usage',
        header: text.users.totalUsage,
        align: 'right',
        width: '6.5rem',
        sortable: true,
        mobilePriority: 3,
      },
      {
        key: 'last-used',
        header: text.users.lastUsed,
        width: '6.5rem',
        sortable: true,
        mobilePriority: 4,
      },
      {
        key: 'created',
        header: text.common.createdAt,
        width: '7rem',
        sortable: true,
      },
      {
        key: 'actions',
        role: 'actions',
        header: text.users.actions,
        align: 'right',
        minWidth: '9.5rem',
        hideable: false,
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
    tableId: 'admin-users',
    mode: 'admin',
    userId: currentUser.id,
    schemaVersion: 1,
    columns: userColumns,
    defaultDensity: 'default',
  });

  const getExportFilters = useCallback(() => {
    const next: Record<string, unknown> = {};
    const term = search.trim();
    if (term) next.q = term;
    if (roleFilter !== 'all') next.role = roleFilter;
    if (statusFilter !== 'all') next.status = statusFilter;
    if (planFilter !== 'all') next.plan_id = planFilter;
    if (urlState.createdFrom) next.created_from = urlState.createdFrom;
    if (urlState.createdBefore) next.created_before = urlState.createdBefore;
    return next;
  }, [
    planFilter,
    roleFilter,
    search,
    statusFilter,
    urlState.createdBefore,
    urlState.createdFrom,
  ]);

  const effectivePage = users.isError ? 1 : userPage?.page || page;

  const getExportQueryMeta = useCallback(
    () => ({
      page: effectivePage,
      perPage: pageSize,
      sort: sortKey,
      direction: urlState.direction,
    }),
    [effectivePage, pageSize, sortKey, urlState.direction]
  );

  const exportModel = useTableExport({
    resource: 'admin_users',
    columnOrder: viewPrefs.columnOrder,
    hiddenColumnKeys: viewPrefs.hiddenColumnKeys,
    columnKeyMap: USER_EXPORT_COLUMN_MAP,
    getFilters: getExportFilters,
    getQueryMeta: getExportQueryMeta,
    selectedIds: selection.selectedIds,
    matchingCount: selection.matchingCount,
    scopeActionsPaused,
    canExportOverride: canExportUsers,
  });

  const summary = userPage?.summary;
  const statsUnavailable = users.isError || (users.isLoading && !userPage);
  const isRefreshing = users.isFetching && !users.isLoading && Boolean(userPage);

  // T05 / T13：统计胶囊严格来自服务端跨页 summary，缺失或失败显式标「—」，绝不用当页 items 计数
  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '总用户' : 'Total',
        value: statsUnavailable ? null : (summary?.total ?? userPage?.total ?? null),
        tone: 'neutral',
      },
      {
        key: 'enabled',
        label: text.common.enabled,
        value: statsUnavailable || !summary ? null : summary.enabled,
        tone: 'good',
      },
      {
        key: 'disabled',
        label: text.common.disabled,
        value: statsUnavailable || !summary ? null : summary.disabled,
        tone: 'bad',
      },
      ...(root
        ? [
            {
              key: 'admin',
              label: text.role.admin,
              value: statsUnavailable || !summary ? null : summary.admin,
              tone: 'primary' as const,
            },
          ]
        : []),
      {
        key: 'user',
        label: text.role.user,
        value: statsUnavailable || !summary ? null : summary.user,
        tone: 'neutral',
      },
    ],
    [isZh, root, statsUnavailable, summary, text.common.disabled, text.common.enabled, text.role.admin, text.role.user, userPage?.total]
  );

  const toggleUserApiKeys = (userId: number) => {
    setExpandedUserIds((current) =>
      current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId]
    );
  };

  const invalidateUserViews = () => {
    void queryClient.invalidateQueries({ queryKey: ['users'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.quotaAlertsRoot });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
  };

  const create = useMutation({
    mutationFn: (form: UserForm) => postJSON<User>('/api/admin/users', buildCreatePayload(form)),
    onSuccess: () => {
      invalidateUserViews();
      setShowCreateDialog(false);
      notifySuccess(text.toast.userCreated, { origin: userFeedbackOriginRef.current });
      userFeedbackOriginRef.current = null;
    },
    onError: (error) => {
      userFeedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const updateUser = useMutation({
    mutationFn: ({ user, form }: { user: User; form: UserForm }) =>
      patchJSON<User>(`/api/admin/users/${user.id}`, buildUpdatePayload(form, user)),
    onSuccess: () => {
      invalidateUserViews();
      setEditingUser(null);
      notifySuccess(text.toast.userUpdated, { origin: userFeedbackOriginRef.current });
      userFeedbackOriginRef.current = null;
    },
    onError: (error) => {
      userFeedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const toggleUser = useMutation({
    mutationFn: ({ user, enabled }: { user: User; enabled: boolean }) =>
      patchJSON<User>(`/api/admin/users/${user.id}`, { enabled }),
    onSuccess: () => {
      invalidateUserViews();
      setDisableTarget(null);
      notifySuccess(text.toast.userUpdated, { origin: userFeedbackOriginRef.current });
      userFeedbackOriginRef.current = null;
    },
    onError: (error) => {
      userFeedbackOriginRef.current = null;
      toast.error(error.message);
    },
  });

  const deleteUser = useMutation({
    mutationFn: (user: User) => api(`/api/admin/users/${user.id}`, { method: 'DELETE' }),
  });
  const deleteBusy = deleteUser.isPending || deletingUserId !== null;

  const handleSortSelect = (next: string) => {
    const nextKey: AdminUserSortKey = USER_SORT_KEYS.includes(next as AdminUserSortKey)
      ? (next as AdminUserSortKey)
      : 'created_at';
    urlState.setSort(nextKey, defaultUserSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(sortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortKey !== 'created_at' || urlState.direction !== 'desc';
  const effectiveTotalPages = users.isError ? 1 : Math.max(1, userPage?.total_pages || 1);
  const effectiveTotalItems = users.isError ? undefined : summary?.total ?? userPage?.total;

  return (
    <>
      <div className="admin-table-page users-admin-page dwb-workspace">
        <section
          className="panel admin-table-panel users-table-panel"
          ref={usersTableRef}
          data-scope-actions-paused={scopeActionsPaused ? 'true' : undefined}
        >
          <DataWorkbenchToolbar
            ariaLabel={text.users.title}
            scopeNotice={{
              missingSearchKeyword,
              queryScopeDegraded,
              onConfirmBroadenedScope: confirmBroadenedScope,
            }}
            timeRange={
              <DateTimeRangePicker
                value={urlState.timeRange}
                onChange={(nextRange) => urlState.setTimeRange(nextRange)}
                ariaLabel={isZh ? '按用户创建时间筛选' : 'Filter by user creation time'}
              />
            }
            search={{
              value: search,
              onSubmit: (nextKeyword) => setSearch(nextKeyword),
              resetVersion,
              placeholder: isZh
                ? '搜索邮箱、昵称、用户 ID 或 API 密钥前缀...'
                : 'Search email, nickname, user ID, or API key prefix...',
              ariaLabel: text.users.searchPlaceholder,
            }}
            filters={
              <div className="users-filters">
                <SelectDropdown
                  size="sm"
                  className={
                    roleFilter !== 'all'
                      ? 'console-toolbar-select is-active'
                      : 'console-toolbar-select'
                  }
                  value={roleFilter}
                  ariaLabel={text.users.allRoles}
                  onChange={(value) => setFilter('role', value as UserTableFilters['role'])}
                  options={[
                    { value: 'all', label: text.users.allRoles },
                    { value: 'admin', label: text.role.admin },
                    { value: 'user', label: text.role.user },
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  className={
                    statusFilter !== 'all'
                      ? 'console-toolbar-select is-active'
                      : 'console-toolbar-select'
                  }
                  value={statusFilter}
                  ariaLabel={text.users.allStatuses}
                  onChange={(value) => setFilter('status', value as UserTableFilters['status'])}
                  options={[
                    { value: 'all', label: text.users.allStatuses },
                    { value: 'enabled', label: text.common.enabled },
                    { value: 'disabled', label: text.common.disabled },
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  className={
                    planFilter !== 'all'
                      ? 'console-toolbar-select is-active'
                      : 'console-toolbar-select'
                  }
                  value={planFilter}
                  ariaLabel={isZh ? '全部套餐' : 'All plans'}
                  onChange={(value) => setFilter('plan_id', value)}
                  options={[
                    { value: 'all', label: isZh ? '全部套餐' : 'All plans' },
                    ...planOptions,
                    { value: 'none', label: isZh ? '无人工指派' : 'No manual assignment' },
                  ]}
                />
              </div>
            }
            hasActiveFilters={hasActiveUserQuery}
            onReset={handleResetAll}
            resetLabel={text.common.reset}
            actions={<ExportSplitButton {...exportModel.toolbarButtonProps} />}
            primaryAction={
              root ? (
                <button
                  type="button"
                  className="btn-primary admin-table-page-primary"
                  onClick={() => setShowCreateDialog(true)}
                >
                  <UserCog size={15} />
                  {text.users.createTitle}
                </button>
              ) : undefined
            }
            stats={statItems}
            statsAriaLabel={isZh ? '用户统计摘要' : 'User summary'}
            statsUnavailable={statsUnavailable}
            statsUnavailableLabel={isZh ? '用户统计不可用' : 'User stats unavailable'}
            statsExtra={<InfoTip wide text={text.users.desc} />}
            refreshing={isRefreshing}
            sortControl={
              <div className="inline-flex items-center gap-1">
                <SelectDropdown
                  size="sm"
                  align="end"
                  className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
                  value={sortKey}
                  ariaLabel={isZh ? '用户排序方式' : 'Sort users'}
                  onChange={handleSortSelect}
                  options={[
                    { value: 'created_at', label: isZh ? '按创建时间' : 'By created time' },
                    { value: 'email', label: isZh ? '按邮箱' : 'By email' },
                    { value: 'used_today', label: isZh ? '按今日用量' : 'By today usage' },
                    { value: 'total_used', label: isZh ? '按累计用量' : 'By total usage' },
                    { value: 'last_used_at', label: isZh ? '按最近活跃' : 'By last active' },
                    { value: 'id', label: isZh ? '按用户 ID' : 'By user ID' },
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
                columns={userColumns}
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
              void users.refetch();
            }}
            refreshDisabled={users.isLoading}
            refreshLabel={text.common.refresh}
          />

          <DataTable
            ariaLabel={text.users.title}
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
              const nextDirection =
                mapped === sortKey ? nextSort.direction : defaultUserSortDirection(mapped);
              urlState.setSort(mapped, nextDirection, { resetPage: true });
            }}
            emptyLabel={text.users.empty}
            emptyTone={hasActiveUserQuery ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveUserQuery ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <Users size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveUserQuery
                ? isZh
                  ? '当前搜索、筛选或创建时间条件下没有匹配的用户。'
                  : 'No users match the current search, filters, or time range.'
                : text.users.desc
            }
            emptyAction={
              hasActiveUserQuery ? (
                <button className="btn-ghost" type="button" onClick={handleResetAll}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={users.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={users.isError}
            errorLabel={
              users.error instanceof Error && users.error.message
                ? users.error.message
                : text.users.errorLoading
            }
            retryLabel={text.common.retry}
            retryPending={users.isFetching}
            onRetry={() => {
              void users.refetch();
            }}
            columns={userColumns}
            rows={visibleUsers.flatMap((user) => {
              const expanded = root && expandedUserIds.includes(user.id);
              const rowChecked = selection.isSelected(user.id);
              const protectedAccount =
                user.id === currentUser.id || user.is_root || (!root && user.role === 'admin');
              const toggleLabel = expanded ? text.users.collapseApiKeys : text.users.expandApiKeys;
              const userName = displayName(user);
              const userSubtitle = displaySubtitle(user);
              const userRow = {
                key: user.id,
                selected: expanded || rowChecked,
                className: expanded ? 'users-row-expanded' : undefined,
                cells: [
                  <input
                    key="select"
                    type="checkbox"
                    checked={rowChecked}
                    disabled={selectionInputsDisabled}
                    aria-label={workbenchCopy.selectRow(user.email)}
                    onChange={(event) => {
                      const native = event.nativeEvent as MouseEvent;
                      selection.toggleRow(user.id, { shiftKey: Boolean(native.shiftKey) });
                    }}
                  />,
                  root && (
                    <button
                      type="button"
                      className="icon-btn users-expand-button"
                      title={`${toggleLabel}: ${user.email}`}
                      aria-label={`${toggleLabel}: ${user.email}`}
                      aria-expanded={expanded}
                      onClick={() => toggleUserApiKeys(user.id)}
                    >
                      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </button>
                  ),
                  <div className="admin-domain-cell users-email-cell">
                    <b>{userName}</b>
                    {userSubtitle && <span>{userSubtitle}</span>}
                    {user.id === currentUser.id && <small>{text.users.currentUser}</small>}
                  </div>,
                  user.is_root ? (isZh ? '站长 Root' : 'Root') : roleText(user.role, text),
                  <div className="users-plan-cell" key="plan">
                    <span className="badge">
                      {user.effective_plan_name ||
                        (user.effective_plan_id == null
                          ? text.users.planFreeBadge
                          : `#${user.effective_plan_id}`)}
                    </span>
                    {user.effective_segment_end || user.effective_plan_expires_at ? (
                      <small>
                        {planExpiryLabel(
                          (user.effective_segment_end || user.effective_plan_expires_at)!,
                          text
                        )}
                      </small>
                    ) : user.has_permanent_base ? (
                      <small>{isZh ? '永久底座' : 'Permanent'}</small>
                    ) : null}
                  </div>,
                  boolBadge(user.enabled),
                  <b>{user.domain_mailbox_today ?? '—'}</b>,
                  user.total_limit ? (
                    <>
                      <b>{user.total_used}</b>
                      <span className="usage-muted">/{user.total_limit}</span>
                    </>
                  ) : (
                    <>
                      <b>{user.total_used}</b>
                      <span className="usage-muted">/{text.users.unlimited}</span>
                    </>
                  ),
                  user.last_used_at ? relativeTime(user.last_used_at) : '-',
                  user.created_at ? relativeTime(user.created_at) : '-',
                  <div className="table-actions">
                    {root && !protectedAccount && (
                      <>
                        <button className="btn-ghost" onClick={() => setGrantTarget(user)}>
                          <UserCog size={14} />
                          {isZh ? '管理权限' : 'Permissions'}
                        </button>
                        <button className="btn-ghost" onClick={() => setEntitlementsTarget(user)}>
                          <Award size={14} />
                          {isZh ? '会员权益' : 'Entitlements'}
                        </button>
                        <button className="btn-ghost" onClick={() => setEditingUser(user)}>
                          <Pencil size={14} />
                          {text.users.edit}
                        </button>
                      </>
                    )}
                    {user.enabled ? (
                      <button
                        className="btn-ghost"
                        disabled={protectedAccount || toggleUser.isPending}
                        onClick={() => setDisableTarget(user)}
                      >
                        <Ban size={14} />
                        {text.common.disabled}
                      </button>
                    ) : (
                      <button
                        className="btn-ghost"
                        disabled={protectedAccount || toggleUser.isPending}
                        onClick={(event) => {
                          userFeedbackOriginRef.current = event.currentTarget;
                          toggleUser.mutate({ user, enabled: true });
                        }}
                      >
                        <CheckCircle size={14} />
                        {text.common.enabled}
                      </button>
                    )}
                    {root && !protectedAccount && user.role === 'user' && (
                      <button
                        className="btn-ghost"
                        disabled={deleteBusy}
                        onClick={(e) => {
                          if (deleteBusy) return;
                          setDissolveTarget(
                            (e.currentTarget as HTMLElement).closest(
                              'tr, .data-table-mobile-card'
                            ) as HTMLElement | null
                          );
                          setDeleteTarget(user);
                        }}
                      >
                        <Trash2 size={14} />
                        {text.common.delete}
                      </button>
                    )}
                  </div>,
                ],
              };
              if (!expanded) return [userRow];
              return [
                userRow,
                {
                  key: `${user.id}-api-keys`,
                  className: 'users-api-keys-detail-row',
                  cells: [
                    {
                      content: <UserApiKeysPanel user={user} />,
                      className: 'users-api-keys-detail-cell',
                      colSpan: userColumns.length,
                    },
                  ],
                },
              ];
            })}
          />
          <PaginationControls
            page={effectivePage}
            totalPages={effectiveTotalPages}
            totalItems={effectiveTotalItems}
            onPageChange={setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
            disabled={users.isError}
          />
          <BulkActionDock
            count={users.isError || users.isPlaceholderData ? 0 : selection.selectedCount}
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
        </section>
      </div>

      {root && latestGrantTarget && (
        <AdminPermissionsDialog
          key={`${currentUser.id}-${latestGrantTarget.id}`}
          actor={currentUser}
          target={latestGrantTarget}
          onReloadTarget={reloadGrantTarget}
          onClose={() => setGrantTarget(null)}
          onSaved={() => {
            invalidateUserViews();
            setGrantTarget(null);
            notifySuccess(text.toast.userUpdated);
          }}
        />
      )}

      {root && showCreateDialog && (
        <CreateUserDialog
          isPending={create.isPending}
          onClose={() => setShowCreateDialog(false)}
          onSubmit={(form, origin) => {
            userFeedbackOriginRef.current = origin;
            create.mutate(form);
          }}
        />
      )}

      {root && latestEntitlementsTarget && (
        <UserEntitlementsDialog
          key={`entitlements-${currentUser.id}-${latestEntitlementsTarget.id}`}
          actor={currentUser}
          target={latestEntitlementsTarget}
          onClose={() => setEntitlementsTarget(null)}
          onMutated={invalidateUserViews}
        />
      )}

      {root && editingUser && (
        <EditUserDialog
          currentUser={currentUser}
          user={editingUser}
          isPending={updateUser.isPending}
          onClose={() => setEditingUser(null)}
          onManageEntitlements={() => {
            const target = editingUser;
            setEditingUser(null);
            setEntitlementsTarget(target);
          }}
          onSubmit={(nextForm, origin) => {
            userFeedbackOriginRef.current = origin;
            updateUser.mutate({ user: editingUser, form: nextForm });
          }}
        />
      )}

      {disableTarget && (
        <ConfirmModal
          open
          title={text.users.disableTitle}
          description={[
            text.users.disableDesc,
            disableTarget.role === 'admin' ? text.users.adminWarning : '',
            disableTarget.email,
          ]
            .filter(Boolean)
            .join('\n\n')}
          danger
          confirmText={text.common.disabled}
          cancelText={text.common.cancel}
          confirmLoading={toggleUser.isPending}
          onConfirm={(event) => {
            userFeedbackOriginRef.current = event.currentTarget;
            return toggleUser.mutateAsync({ user: disableTarget, enabled: false });
          }}
          onCancel={() => setDisableTarget(null)}
        />
      )}

      {root && deleteTarget && (
        <ConfirmModal
          open
          title={text.users.deleteTitle}
          description={`${isZh ? '已有个人邮箱或邮件的账号无法删除，可改为停用。' : 'Accounts with personal mail cannot be deleted. You can suspend them instead.'}\n\n${deleteTarget.email}`}
          danger
          confirmText={text.users.confirmDelete}
          cancelText={text.common.cancel}
          confirmLoading={deleteBusy}
          onConfirm={async () => {
            if (deleteBusy || deleteInFlightRef.current) return;
            const target = deleteTarget;
            const targetEl = dissolveTarget;
            if (!target) return;
            deleteInFlightRef.current = true;
            setDeletingUserId(target.id);
            try {
              await deleteUser.mutateAsync(target);
              setDeleteTarget(null);
              setDissolveTarget(null);
              setExpandedUserIds((current) => current.filter((id) => id !== target.id));
              const mainTableScope =
                usersTableRef.current?.querySelector(':scope > .data-table-shell') ??
                usersTableRef.current;
              await runDeleteRowsEffect([target.id], {
                singleTarget: targetEl,
                scope: mainTableScope,
                excludeSelector: '.users-api-keys-detail-panel',
              });
              invalidateUserViews();
              notifySuccess(text.toast.userDeleted, { burst: false });
            } catch (error) {
              toast.error(error instanceof Error ? error.message : text.users.errorLoading);
            } finally {
              deleteInFlightRef.current = false;
              setDeletingUserId(null);
            }
          }}
          onCancel={() => {
            if (deleteBusy || deleteInFlightRef.current) return;
            setDeleteTarget(null);
            setDissolveTarget(null);
          }}
        />
      )}

      <ExportHistoryDrawer {...exportModel.historyDrawerProps} />
    </>
  );
}

function UserApiKeysPanel({ user }: { user: User }) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search.trim());
  const hasActiveKeySearch = Boolean(search.trim());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const keys = useQuery({
    queryKey: ['users', user.id, 'api-keys', page, pageSize, deferredSearch],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(page),
        page_size: String(pageSize),
      });
      if (deferredSearch) params.set('search', deferredSearch);
      return api<PaginatedResponse<APIKey>>(
        `/api/admin/users/${user.id}/api-keys?${params.toString()}`,
        { signal }
      );
    },
    retry: false,
    staleTime: 30_000,
  });

  const keyColumns = useMemo<DataTableColumn[]>(
    () => [
      { key: 'name', header: text.apiKeys.name, minWidth: '9rem', mobileTitle: true },
      { key: 'prefix', header: text.apiKeys.prefix, minWidth: '12rem', mobileSubtitle: true },
      { key: 'enabled', header: text.apiKeys.enabled, align: 'center', width: '6rem', mobileBadge: true },
      { key: 'today', header: text.apiKeys.today, align: 'center', width: '8rem', mobilePriority: 1 },
      { key: 'total', header: text.apiKeys.total, align: 'center', width: '8rem', mobilePriority: 2 },
      { key: 'expires', header: text.apiKeys.expires, width: '9rem', mobilePriority: 3 },
      { key: 'last-used', header: text.apiKeys.lastUsed, width: '8rem', mobilePriority: 4 },
    ],
    [text]
  );

  const keyPage = keys.data;
  const visibleKeys = keyPage?.items || [];

  return (
    <div className="users-api-keys-detail-panel">
      <DataTableToolbar
        className="users-api-keys-toolbar"
        search={
          <label className="users-search users-api-keys-search">
            <Search size={15} />
            <input
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              placeholder={text.users.apiKeySearchPlaceholder}
            />
          </label>
        }
        state={`${visibleKeys.length}/${keyPage?.total ?? 0} ${text.apiKeys.count}`}
      >
        <div className="users-api-keys-heading">
          <KeyRound size={15} />
          <span>{text.users.apiKeysTitle}</span>
          <small>{user.email}</small>
        </div>
      </DataTableToolbar>

      <DataTable
        ariaLabel={`${text.users.apiKeysTitle}: ${user.email}`}
        density="compact"
        stickyActions={false}
        columns={keyColumns}
        emptyLabel={text.apiKeys.empty}
        emptyTone="neutral"
        emptyIcon={
          hasActiveKeySearch ? (
            <SearchX size={18} strokeWidth={1.65} />
          ) : (
            <KeyRound size={18} strokeWidth={1.65} />
          )
        }
        emptyDescription={
          hasActiveKeySearch
            ? isZh
              ? '没有匹配当前关键词的 API 密钥。'
              : 'No API keys match the current search.'
            : isZh
              ? '该用户暂未创建 API 密钥。'
              : 'This user has not created any API keys yet.'
        }
        emptyAction={
          hasActiveKeySearch ? (
            <button
              className="btn-ghost"
              type="button"
              onClick={() => {
                setSearch('');
                setPage(1);
              }}
            >
              {text.common.reset}
            </button>
          ) : undefined
        }
        loading={keys.isLoading}
        loadingLabel={text.common.loading}
        error={keys.isError}
        errorLabel={
          keys.error instanceof Error && keys.error.message
            ? keys.error.message
            : text.users.apiKeysErrorLoading
        }
        retryLabel={text.common.retry}
        retryPending={keys.isFetching}
        onRetry={() => {
          void keys.refetch();
        }}
        rows={visibleKeys.map((key) => ({
          key: key.id,
          cells: [
            key.name,
            <div className="users-api-key-secret">
              <code>{key.key_prefix}</code>
            </div>,
            boolBadge(key.enabled),
            <QuotaThermometer used={key.used_today} limit={key.daily_limit} />,
            <QuotaThermometer used={key.total_used} limit={key.total_limit} />,
            formatAPIKeyExpiry(key.expires_at),
            key.last_used_at ? relativeTime(key.last_used_at) : '-',
          ],
        }))}
      />
      <PaginationControls
        className="users-api-keys-pagination"
        page={keyPage?.page || page}
        totalPages={keyPage?.total_pages || 1}
        totalItems={keyPage?.total}
        onPageChange={setPage}
        rowsPerPage={pageSize}
        rowsPerPageOptions={USER_API_KEY_PAGE_SIZE_OPTIONS}
        onRowsPerPageChange={(nextPageSize) => {
          setPageSize(nextPageSize);
          setPage(1);
        }}
        rowsPerPageLabel={text.common.rowsPerPage}
        disabled={keys.isError}
      />
    </div>
  );
}

export function validateQuotaForm(
  form: {
    public_domain_mailbox_limit: string;
  },
  invalidMessage: string
) {
  return isNonNegativeIntegerInput(form.public_domain_mailbox_limit)
    ? ''
    : invalidMessage;
}

export function parseNonNegativeInteger(value: string, invalidMessage: string) {
  if (!isNonNegativeIntegerInput(value)) throw new Error(invalidMessage);
  return Number.parseInt(value.trim(), 10);
}

function isNonNegativeIntegerInput(value: string) {
  return /^\d+$/.test(value.trim());
}

/** 套餐到期相对时间：已过期显示「已过期」，否则「N 天后到期」/ 具体日期。 */
function planExpiryLabel(value: string, text: ReturnType<typeof useText>) {
  const expiry = new Date(value).getTime();
  if (Number.isNaN(expiry)) return '-';
  const diffDays = Math.floor((expiry - Date.now()) / 86_400_000);
  if (diffDays < 0) return text.users.planExpired;
  if (diffDays === 0) return text.users.planExpiresToday;
  if (diffDays <= 30) return text.users.planExpiresIn.replace('{days}', String(diffDays));
  return new Date(value).toLocaleDateString();
}
