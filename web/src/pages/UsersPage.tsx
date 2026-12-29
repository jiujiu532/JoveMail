import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Award, Ban, CheckCircle, ChevronDown, ChevronRight, KeyRound, Pencil, Save, Search, SearchX, Trash2, UserCog, Users } from 'lucide-react';
import { toast } from 'sonner';
import type { APIKey, PaginatedResponse, PlanDTO, SystemQuotaSettings, User } from '../api';
import { api, patchJSON, postJSON } from '../api';
import { roleText, useText } from '../locales';
import { notifySuccess, runDeleteRowsEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { boolBadge, formatAPIKeyExpiry, relativeTime } from '../lib/display';
import { displayName, displaySubtitle } from '../lib/userDisplay';
import { useHashSearchState, useTableUrlState } from '../hooks/useTableUrlState';
import { useDirtyNavigationGuard } from '../hooks/useDirtyNavigationGuard';
import { ConfirmModal, DataTable, DataTableToolbar, DataTableViewOptions, InfoTip, PaginationControls, QuotaThermometer, SearchScopeNotice, SelectDropdown } from '../components/shared';
import type { DataTableColumn } from '../components/shared';
import { Switch } from '../components/ui';
import { AdminPermissionsDialog } from '../features/admin/components/AdminPermissionsDialog';
import { SiteTimezoneReadonlyCard } from '../features/admin/components/SiteTimezoneReadonlyCard';
import { UserEntitlementsDialog } from '../features/admin/components/UserEntitlementsDialog';
import { isSiteRoot } from '../features/admin/permissions';
import { CreateUserDialog } from './CreateUserDialog';
import { EditUserDialog } from './EditUserDialog';
import { type UserForm, buildCreatePayload, buildUpdatePayload } from './userFormHelpers';
import '../styles/admin.css';
import '../styles/users.css';

const USER_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const USER_API_KEY_PAGE_SIZE_OPTIONS = [5, 10, 20];
const USER_ROLE_FILTER_OPTIONS = ['all', 'admin', 'user'] as const;
const USER_STATUS_FILTER_OPTIONS = ['all', 'enabled', 'disabled'] as const;

type QuotaSettingsWithWarnings = SystemQuotaSettings & {
  storage_warn_percent: number;
  storage_warn_message?: string;
};

type UserTableFilters = {
  role: 'all' | User['role'];
  status: 'all' | 'enabled' | 'disabled';
  plan_id: string;
};

export function UsersPage({ currentUser }: { currentUser: User }) {
  const queryClient = useQueryClient();
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const root = isSiteRoot(currentUser);
  const [grantTarget, setGrantTarget] = useState<User | null>(null);
  const [entitlementsTarget, setEntitlementsTarget] = useState<User | null>(null);
  const publicDomainLimitId = useId();
  const storageWarnPercentId = useId();
  const storageWarnMessageId = useId();
  const requirePublicDomainSwitchId = useId();
  const enableOnboardingSwitchId = useId();
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const { params: hashParams } = useHashSearchState();
  const requestedPlan = hashParams.get('plan_id') || '';
  const planFilterValues = ['all', 'free', 'none'];
  if (/^[1-9]\d*$/.test(requestedPlan)) planFilterValues.push(requestedPlan);
  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    search,
    setSearch,
    filters,
    setFilters,
    setFilter,
    missingSearchKeyword,
    queryScopeDegraded,
    scopeActionsPaused,
    confirmBroadenedScope
  } = useTableUrlState<UserTableFilters>({
    defaultPageSize: 20,
    defaultSearch: '',
    defaultFilters: { role: 'all', status: 'all', plan_id: 'all' },
    filterOptions: {
      role: USER_ROLE_FILTER_OPTIONS,
      status: USER_STATUS_FILTER_OPTIONS,
      plan_id: planFilterValues
    },
    pageSizeOptions: USER_PAGE_SIZE_OPTIONS
  });
  const deferredSearch = useDeferredValue(search.trim());
  const roleFilter = filters.role;
  const statusFilter = filters.status;
  const planFilter = filters.plan_id;
  const hasActiveUserFilters = roleFilter !== 'all' || statusFilter !== 'all' || planFilter !== 'all';
  const hasActiveUserQuery = Boolean(search.trim()) || hasActiveUserFilters;
  const [pendingFilterReset, setPendingFilterReset] = useState(false);

  // useTableUrlState 的 setSearch / setFilters 各自基于当前渲染闭包写回全量状态，双条件同时清空需分步提交
  useEffect(() => {
    if (!pendingFilterReset) return;
    setPendingFilterReset(false);
    setFilters({ role: 'all', status: 'all', plan_id: 'all' }, 'replace');
  }, [pendingFilterReset, setFilters]);

  const resetUserQuery = () => {
    const hasSearch = Boolean(search.trim());
    if (hasSearch && hasActiveUserFilters) {
      setSearch('', 'replace');
      setPendingFilterReset(true);
    } else if (hasSearch) {
      setSearch('', 'replace');
    } else if (hasActiveUserFilters) {
      setFilters({ role: 'all', status: 'all', plan_id: 'all' }, 'replace');
    }
  };
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [expandedUserIds, setExpandedUserIds] = useState<number[]>([]);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [disableTarget, setDisableTarget] = useState<User | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null);
  const [dissolveTarget, setDissolveTarget] = useState<HTMLElement | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<number | null>(null);
  const [quotaDirty, setQuotaDirty] = useState(false);
  const quotaSaveButtonRef = useRef<HTMLButtonElement | null>(null);
  const userFeedbackOriginRef = useRef<HTMLElement | null>(null);
  const usersTableRef = useRef<HTMLElement | null>(null);
  const deleteInFlightRef = useRef(false);
  const users = useQuery({
    queryKey: ['users', currentUser.id, root, page, pageSize, deferredSearch, roleFilter, statusFilter, planFilter],
    queryFn: () => {
      const params = new URLSearchParams({
        page: String(page),
        page_size: String(pageSize)
      });
      const term = deferredSearch;
      if (term) params.set('search', term);
      if (roleFilter !== 'all') params.set('role', roleFilter);
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (planFilter !== 'all') params.set('plan_id', planFilter);
      return api<PaginatedResponse<User> & { plan_options: Pick<PlanDTO, 'id' | 'code' | 'name'>[] }>(`/api/admin/users?${params.toString()}`);
    },
    // 同操作者视角下筛选或翻页保留上一页数据，避免表格骨架屏闪烁
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === currentUser.id && previousQuery?.queryKey[2] === root
        ? keepPreviousData(previousData)
        : undefined,
    retry: false,
    staleTime: 30_000
  });
  const userPage = users.data;
  const planOptions = (userPage?.plan_options || []).map((plan) => ({
    value: plan.code === 'free' ? 'free' : String(plan.id), label: plan.name || plan.code
  }));
  if (!planOptions.some(({ value }) => value === 'free')) {
    planOptions.unshift({ value: 'free', label: text.users.planFreeBadge });
  }
  if (planFilter !== 'all' && planFilter !== 'none' && !planOptions.some(({ value }) => value === planFilter)) {
    planOptions.push({ value: planFilter, label: `#${planFilter}` });
  }
  const visibleUsers = useMemo(() => userPage?.items ?? [], [userPage?.items]);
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
    // 目标账号不在当前页时，兜底按 email 查一次以同步最新权限与 authz_revision。
    const params = new URLSearchParams({
      page: '1',
      page_size: '20',
      search: grantTarget.email
    });
    const fallback = await api<PaginatedResponse<User>>(`/api/admin/users?${params.toString()}`);
    const matched = fallback.items.find((item) => item.id === grantTarget.id) ?? null;
    if (matched) {
      setGrantTarget(matched);
    }
    return matched;
  };
  const userColumns = useMemo<DataTableColumn[]>(() => [
    { key: 'expand', header: <span className="sr-only">{text.users.apiKeysTitle}</span>, align: 'center', width: '2.75rem', hideable: false, mobileBadge: true },
    { key: 'email', header: text.users.account, minWidth: '12rem', mobileTitle: true },
    { key: 'role', header: text.users.role, width: '5.5rem', mobileSubtitle: true },
    { key: 'plan', header: text.users.planColumn, width: '6rem', mobilePriority: 1 },
    { key: 'enabled', header: text.users.enabled, align: 'center', width: '4.5rem', mobileBadge: true },
    { key: 'today-usage', header: text.users.todayUsage, align: 'right', width: '5.5rem', mobilePriority: 2 },
    { key: 'total-usage', header: text.users.totalUsage, align: 'right', width: '6.5rem', mobilePriority: 3 },
    { key: 'last-used', header: text.users.lastUsed, width: '6.5rem', mobilePriority: 4 },
    { key: 'actions', role: 'actions', header: text.users.actions, align: 'right', minWidth: '9.5rem', hideable: false }
  ], [text]);

  const toggleUserApiKeys = (userId: number) => {
    setExpandedUserIds((current) => (
      current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId]
    ));
  };

  const invalidateUserViews = () => {
    queryClient.invalidateQueries({ queryKey: ['users'] });
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.quotaAlertsRoot });
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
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
    }
  });

  const quotaSettings = useQuery({
    enabled: root,
    queryKey: queryKeys.admin.quotaSettings,
    queryFn: () => api<QuotaSettingsWithWarnings>('/api/admin/quota-settings'),
    retry: false,
    staleTime: 30_000
  });
  const [quotaForm, setQuotaForm] = useState({
    public_domain_mailbox_limit: '0',
    require_public_domain_for_quota: false,
    enable_user_onboarding: false,
    storage_warn_percent: '',
    storage_warn_message: ''
  });
  const invalidStorageWarning = !isNonNegativeIntegerInput(quotaForm.storage_warn_percent) || Number(quotaForm.storage_warn_percent) > 100;
  const quotaValidationError = invalidStorageWarning
    ? (isZh ? '存储告警阈值须为 0 到 100 的整数。' : 'Enter a whole number from 0 to 100 for the storage alert.')
    : validateQuotaForm(quotaForm, text.admin.quotaSettings.invalid);
  useEffect(() => {
    const qs = quotaSettings.data;
    if (!qs || quotaDirty) return;
    setQuotaForm({
      public_domain_mailbox_limit: String(qs.public_domain_mailbox_limit),
      require_public_domain_for_quota: qs.require_public_domain_for_quota,
      enable_user_onboarding: qs.enable_user_onboarding,
      storage_warn_percent: String(qs.storage_warn_percent ?? ''),
      storage_warn_message: qs.storage_warn_message ?? ''
    });
  }, [quotaDirty, quotaSettings.data]);

  const saveQuotaSettings = useMutation({
    mutationFn: () => {
      const current = quotaSettings.data;
      if (!current || quotaValidationError) throw new Error(quotaValidationError || text.admin.quotaSettings.invalid);
      const values = {
        public_domain_mailbox_limit: parseNonNegativeInteger(quotaForm.public_domain_mailbox_limit, text.admin.quotaSettings.invalid),
        require_public_domain_for_quota: quotaForm.require_public_domain_for_quota,
        enable_user_onboarding: quotaForm.enable_user_onboarding,
        storage_warn_percent: Number(quotaForm.storage_warn_percent),
        storage_warn_message: quotaForm.storage_warn_message.trim()
      };
      const changed = Object.entries(values).filter(([key, value]) => value !== (current[key as keyof typeof values] ?? ''));
      return patchJSON<QuotaSettingsWithWarnings>('/api/admin/quota-settings', {
        expected_version: current.version ?? 1,
        ...Object.fromEntries(changed)
      });
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.admin.quotaSettings, saved);
      setQuotaDirty(false);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.quotaSettings });
      notifySuccess(text.admin.quotaSettings.saved, { origin: quotaSaveButtonRef.current });
    },
    onError: (error) => toast.error(error.message)
  });

  useDirtyNavigationGuard(root && quotaDirty, text.oauth.unsaved_desc);

  const updateUser = useMutation({
    mutationFn: ({ user, form }: { user: User; form: UserForm }) => patchJSON<User>(`/api/admin/users/${user.id}`, buildUpdatePayload(form, user)),
    onSuccess: () => {
      invalidateUserViews();
      setEditingUser(null);
      notifySuccess(text.toast.userUpdated, { origin: userFeedbackOriginRef.current });
      userFeedbackOriginRef.current = null;
    },
    onError: (error) => {
      userFeedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });

  const toggleUser = useMutation({
    mutationFn: ({ user, enabled }: { user: User; enabled: boolean }) => patchJSON<User>(`/api/admin/users/${user.id}`, { enabled }),
    onSuccess: () => {
      invalidateUserViews();
      setDisableTarget(null);
      notifySuccess(text.toast.userUpdated, { origin: userFeedbackOriginRef.current });
      userFeedbackOriginRef.current = null;
    },
    onError: (error) => {
      userFeedbackOriginRef.current = null;
      toast.error(error.message);
    }
  });

  const deleteUser = useMutation({
    mutationFn: (user: User) => api(`/api/admin/users/${user.id}`, { method: 'DELETE' })
  });
  const deleteBusy = deleteUser.isPending || deletingUserId !== null;

  return (
    <>
      <div className="admin-table-page users-admin-page">
      <div className="users-management-grid">
        {root && <section className="panel quota-settings-panel">
          <div className="panel-header admin-panel-header quota-settings-header">
            <div>
              <h2>{text.admin.quotaSettings.title}<InfoTip text={text.admin.quotaSettings.desc} /></h2>
            </div>
            <button
              ref={quotaSaveButtonRef}
              className="btn-secondary"
              onClick={() => saveQuotaSettings.mutate()}
              aria-busy={saveQuotaSettings.isPending}
              disabled={!quotaDirty || !quotaSettings.data || saveQuotaSettings.isPending || quotaSettings.isError || Boolean(quotaValidationError)}
            >
              <Save size={15} />
              {text.admin.quotaSettings.save}
            </button>
          </div>
          {quotaSettings.isLoading && <p role="status">{text.common.loading}</p>}
          {quotaSettings.isError && (
            <div role="alert">
              {isZh ? '无法读取额度设置。' : 'Could not load quota settings.'}
              <button type="button" className="btn-ghost btn-sm" onClick={() => quotaSettings.refetch()} disabled={quotaSettings.isFetching}>
                {text.common.retry}
              </button>
            </div>
          )}
          {quotaSettings.data && <fieldset className="quota-settings-grid m-0 min-w-0 border-0 p-0" disabled={saveQuotaSettings.isPending}>
            <div className="quota-setting-tile">
              <span className="quota-setting-tile-label">
                <label htmlFor={publicDomainLimitId}>{text.admin.quotaSettings.publicDomainMailboxLimit}</label>
                <InfoTip text={text.admin.quotaSettings.publicDomainMailboxLimitHint} />
              </span>
              <input
                id={publicDomainLimitId}
                className="input quota-setting-number"
                type="number"
                min="0"
                value={quotaForm.public_domain_mailbox_limit}
                onChange={(event) => {
                  setQuotaDirty(true);
                  setQuotaForm((current) => ({ ...current, public_domain_mailbox_limit: event.target.value }));
                }}
              />
            </div>
            <div className="quota-setting-tile">
              <span className="quota-setting-tile-label">
                <label htmlFor={requirePublicDomainSwitchId}>{text.admin.quotaSettings.requirePublicDomainForQuota}</label>
                <InfoTip text={text.admin.quotaSettings.requirePublicDomainForQuotaHint} />
              </span>
              <Switch
                id={requirePublicDomainSwitchId}
                size="sm"
                checked={quotaForm.require_public_domain_for_quota}
                aria-label={text.admin.quotaSettings.requirePublicDomainForQuota}
                onCheckedChange={(checked) => {
                  setQuotaDirty(true);
                  setQuotaForm((current) => ({ ...current, require_public_domain_for_quota: checked }));
                }}
              />
            </div>
            <div className="quota-setting-tile">
              <span className="quota-setting-tile-label">
                <label htmlFor={enableOnboardingSwitchId}>{text.admin.quotaSettings.enableUserOnboarding}</label>
                <InfoTip text={text.admin.quotaSettings.enableUserOnboardingHint} />
              </span>
              <Switch
                id={enableOnboardingSwitchId}
                size="sm"
                checked={quotaForm.enable_user_onboarding}
                aria-label={text.admin.quotaSettings.enableUserOnboarding}
                onCheckedChange={(checked) => {
                  setQuotaDirty(true);
                  setQuotaForm((current) => ({ ...current, enable_user_onboarding: checked }));
                }}
              />
            </div>
            <div className="quota-setting-tile">
              <span className="quota-setting-tile-label">
                <label htmlFor={storageWarnPercentId}>{isZh ? '存储告警阈值（%）' : 'Storage alert (%)'}</label>
                <InfoTip text={isZh ? '使用量达到阈值时通知用户，每 24 小时最多一次。填 0 关闭。' : 'Notify users at this level, at most once every 24 hours. Set to 0 to turn off.'} />
              </span>
              <input
                id={storageWarnPercentId}
                className="input quota-setting-number"
                type="number"
                min="0"
                max="100"
                aria-invalid={invalidStorageWarning}
                value={quotaForm.storage_warn_percent}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setQuotaDirty(true);
                  setQuotaForm((current) => ({ ...current, storage_warn_percent: value }));
                }}
              />
            </div>
            <div className="quota-setting-tile quota-setting-tile-wide">
              <span className="quota-setting-tile-label">
                <label htmlFor={storageWarnMessageId}>{isZh ? '存储告警文案' : 'Storage alert message'}</label>
                <InfoTip text={isZh ? '用 {percent} 插入阈值，留空使用默认文案。' : 'Use {percent} for the threshold. Leave blank for the default message.'} />
              </span>
              <input
                id={storageWarnMessageId}
                className="input min-w-0 flex-1"
                placeholder={isZh ? '存储已超过 {percent}%' : 'Storage usage reached {percent}%'}
                value={quotaForm.storage_warn_message}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setQuotaDirty(true);
                  setQuotaForm((current) => ({ ...current, storage_warn_message: value }));
                }}
              />
            </div>
            {quotaValidationError && (
              <p className="field-error quota-settings-error" role="alert">{quotaValidationError}</p>
            )}
          </fieldset>}
          {quotaSettings.data && (
            <SiteTimezoneReadonlyCard
              businessTimezone={quotaSettings.data.business_timezone}
              calendarSource={quotaSettings.data.calendar_source}
              confirmedAt={quotaSettings.data.calendar_confirmed_at}
            />
          )}
        </section>}

        <section
          className="panel admin-table-panel users-table-panel"
          ref={usersTableRef}
          data-scope-actions-paused={scopeActionsPaused ? 'true' : undefined}
        >
          <DataTableToolbar
            className="users-table-toolbar"
            search={(
              <label className="users-search">
                <Search size={15} />
                <input value={search} onChange={(event) => setSearch(event.target.value, 'replace')} placeholder={text.users.searchPlaceholder} />
              </label>
            )}
            filters={(
              <div className="users-filters">
                <SelectDropdown
                  size="sm"
                  value={roleFilter}
                  ariaLabel={text.users.allRoles}
                  onChange={(value) => setFilter('role', value as UserTableFilters['role'])}
                  options={[
                    { value: 'all', label: text.users.allRoles },
                    { value: 'admin', label: text.role.admin },
                    { value: 'user', label: text.role.user }
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  value={statusFilter}
                  ariaLabel={text.users.allStatuses}
                  onChange={(value) => setFilter('status', value as UserTableFilters['status'])}
                  options={[
                    { value: 'all', label: text.users.allStatuses },
                    { value: 'enabled', label: text.common.enabled },
                    { value: 'disabled', label: text.common.disabled }
                  ]}
                />
                <SelectDropdown
                  size="sm"
                  value={planFilter}
                  ariaLabel={isZh ? '全部套餐' : 'All plans'}
                  onChange={(value) => setFilter('plan_id', value)}
                  options={[
                    { value: 'all', label: isZh ? '全部套餐' : 'All plans' },
                    ...planOptions,
                    { value: 'none', label: isZh ? '无人工指派' : 'No manual assignment' }
                  ]}
                />
              </div>
            )}
            state={`${visibleUsers.length}/${userPage?.total ?? 0} ${text.users.count}`}
            viewOptions={(
              <DataTableViewOptions
                columns={userColumns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
                emptyLabel={text.common.noToggleColumns}
              />
            )}
            actions={root && (
              <button className="btn-primary admin-table-page-primary" onClick={() => setShowCreateDialog(true)}>
                <UserCog size={15} />
                {text.users.createTitle}
              </button>
            )}
          />
          <SearchScopeNotice
            missingSearchKeyword={missingSearchKeyword}
            queryScopeDegraded={queryScopeDegraded}
            onConfirmBroadenedScope={confirmBroadenedScope}
          />
          <DataTable
            ariaLabel={text.users.title}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            emptyLabel={text.users.empty}
            emptyTone={hasActiveUserQuery ? 'neutral' : 'accent'}
            emptyIcon={hasActiveUserQuery ? <SearchX size={18} strokeWidth={1.65} /> : <Users size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveUserQuery
                ? (isZh ? '当前搜索或筛选条件下没有匹配的用户。' : 'No users match the current search or filters.')
                : text.users.desc
            }
            emptyAction={
              hasActiveUserQuery ? (
                <button className="btn-ghost" type="button" onClick={resetUserQuery}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={users.isLoading}
            loadingLabel={text.common.loading}
            error={users.isError}
            errorLabel={users.error instanceof Error && users.error.message ? users.error.message : text.users.errorLoading}
            retryLabel={text.common.retry}
            retryPending={users.isFetching}
            onRetry={() => { void users.refetch(); }}
            columns={userColumns}
            rows={visibleUsers.flatMap((user) => {
              const expanded = root && expandedUserIds.includes(user.id);
              const protectedAccount = user.id === currentUser.id || user.is_root || (!root && user.role === 'admin');
              const toggleLabel = expanded ? text.users.collapseApiKeys : text.users.expandApiKeys;
              const userName = displayName(user);
              const userSubtitle = displaySubtitle(user);
              const userRow = {
                key: user.id,
                selected: expanded,
                className: expanded ? 'users-row-expanded' : undefined,
                cells: [
                  root && <button
                    type="button"
                    className="icon-btn users-expand-button"
                    title={`${toggleLabel}: ${user.email}`}
                    aria-label={`${toggleLabel}: ${user.email}`}
                    aria-expanded={expanded}
                    onClick={() => toggleUserApiKeys(user.id)}
                  >
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>,
                  <div className="admin-domain-cell users-email-cell">
                    <b>{userName}</b>
                    {userSubtitle && <span>{userSubtitle}</span>}
                    {user.id === currentUser.id && <small>{text.users.currentUser}</small>}
                  </div>,
                  user.is_root ? (isZh ? '站长 Root' : 'Root') : roleText(user.role, text),
                  <div className="users-plan-cell" key="plan">
                    <span className="badge">{user.effective_plan_name || (user.effective_plan_id == null ? text.users.planFreeBadge : `#${user.effective_plan_id}`)}</span>
                    {(user.effective_segment_end || user.effective_plan_expires_at)
                      ? <small>{planExpiryLabel((user.effective_segment_end || user.effective_plan_expires_at)!, text)}</small>
                      : user.has_permanent_base
                        ? <small>{isZh ? '永久底座' : 'Permanent'}</small>
                        : null}
                  </div>,
                  boolBadge(user.enabled),
                  <b>{user.domain_mailbox_today ?? '—'}</b>,
                  user.total_limit
                    ? <><b>{user.total_used}</b><span className="usage-muted">/{user.total_limit}</span></>
                    : <><b>{user.total_used}</b><span className="usage-muted">/{text.users.unlimited}</span></>,
                  user.last_used_at ? relativeTime(user.last_used_at) : '-',
                  <div className="table-actions">
                    {root && !protectedAccount && <>
                      <button className="btn-ghost" onClick={() => setGrantTarget(user)}>
                        <UserCog size={14} />{isZh ? '管理权限' : 'Permissions'}
                      </button>
                      <button className="btn-ghost" onClick={() => setEntitlementsTarget(user)}>
                        <Award size={14} />{isZh ? '会员权益' : 'Entitlements'}
                      </button>
                      <button className="btn-ghost" onClick={() => setEditingUser(user)}>
                        <Pencil size={14} />{text.users.edit}
                      </button>
                    </>}
                    {user.enabled ? (
                      <button className="btn-ghost" disabled={protectedAccount || toggleUser.isPending} onClick={() => setDisableTarget(user)}>
                        <Ban size={14} />
                        {text.common.disabled}
                      </button>
                    ) : (
                      <button className="btn-ghost" disabled={protectedAccount || toggleUser.isPending} onClick={(event) => {
                        userFeedbackOriginRef.current = event.currentTarget;
                        toggleUser.mutate({ user, enabled: true });
                      }}>
                        <CheckCircle size={14} />
                        {text.common.enabled}
                      </button>
                    )}
                    {root && !protectedAccount && user.role === 'user' && <button className="btn-ghost" disabled={deleteBusy} onClick={(e) => {
                      if (deleteBusy) return;
                      setDissolveTarget((e.currentTarget as HTMLElement).closest('tr, .data-table-mobile-card') as HTMLElement | null);
                      setDeleteTarget(user);
                    }}>
                      <Trash2 size={14} />
                      {text.common.delete}
                    </button>}
                  </div>
                ]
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
                      colSpan: userColumns.length
                    }
                  ]
                }
              ];
            })}
          />
          <PaginationControls
            page={userPage?.page || page}
            totalPages={userPage?.total_pages || 1}
            totalItems={userPage?.total}
            onPageChange={setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={USER_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </section>
      </div>
      </div>

      {root && latestGrantTarget && (
        <AdminPermissionsDialog
          key={`${currentUser.id}-${latestGrantTarget.id}`}
          actor={currentUser}
          target={latestGrantTarget}
          onReloadTarget={reloadGrantTarget}
          onClose={() => setGrantTarget(null)}
          onSaved={() => { invalidateUserViews(); setGrantTarget(null); notifySuccess(text.toast.userUpdated); }}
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
            disableTarget.email
          ].filter(Boolean).join('\n\n')}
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
              const mainTableScope = usersTableRef.current?.querySelector(':scope > .data-table-shell') ?? usersTableRef.current;
              await runDeleteRowsEffect([target.id], {
                singleTarget: targetEl,
                scope: mainTableScope,
                excludeSelector: '.users-api-keys-detail-panel'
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
    queryFn: () => {
      const params = new URLSearchParams({
        page: String(page),
        page_size: String(pageSize)
      });
      if (deferredSearch) params.set('search', deferredSearch);
      return api<PaginatedResponse<APIKey>>(`/api/admin/users/${user.id}/api-keys?${params.toString()}`);
    },
    // 仅同一 user.id 翻页或搜索时保留上一页数据，避免把 A 用户的 key 留给 B 用户
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === user.id ? keepPreviousData(previousData) : undefined,
    retry: false,
    staleTime: 30_000
  });

  const keyColumns = useMemo<DataTableColumn[]>(() => [
    { key: 'name', header: text.apiKeys.name, minWidth: '9rem', mobileTitle: true },
    { key: 'prefix', header: text.apiKeys.prefix, minWidth: '12rem', mobileSubtitle: true },
    { key: 'enabled', header: text.apiKeys.enabled, align: 'center', width: '6rem', mobileBadge: true },
    { key: 'today', header: text.apiKeys.today, align: 'center', width: '8rem', mobilePriority: 1 },
    { key: 'total', header: text.apiKeys.total, align: 'center', width: '8rem', mobilePriority: 2 },
    { key: 'expires', header: text.apiKeys.expires, width: '9rem', mobilePriority: 3 },
    { key: 'last-used', header: text.apiKeys.lastUsed, width: '8rem', mobilePriority: 4 }
  ], [text]);

  const keyPage = keys.data;
  const visibleKeys = keyPage?.items || [];

  return (
    <div className="users-api-keys-detail-panel">
      <DataTableToolbar
        className="users-api-keys-toolbar"
        search={(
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
        )}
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
        emptyIcon={hasActiveKeySearch ? <SearchX size={18} strokeWidth={1.65} /> : <KeyRound size={18} strokeWidth={1.65} />}
        emptyDescription={
          hasActiveKeySearch
            ? (isZh ? '没有匹配当前关键词的 API 密钥。' : 'No API keys match the current search.')
            : (isZh ? '该用户暂未创建 API 密钥。' : 'This user has not created any API keys yet.')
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
        errorLabel={keys.error instanceof Error && keys.error.message ? keys.error.message : text.users.apiKeysErrorLoading}
        retryLabel={text.common.retry}
        retryPending={keys.isFetching}
        onRetry={() => { void keys.refetch(); }}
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
            key.last_used_at ? relativeTime(key.last_used_at) : '-'
          ]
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
