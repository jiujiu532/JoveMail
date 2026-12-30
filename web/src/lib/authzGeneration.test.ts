import { isCancelledError, keepPreviousData, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../api';
import type { MeResponse } from '../types';
import {
  ADMIN_QUERY_PERMISSION_MAP,
  buildUserAuthzSnapshot,
  canSnapshotAccessAdminQuery,
  getAdminQueryAccessRequirement,
  getAuthzGeneration,
  guardedSetAdminQueryData,
  handleAuthzChangedNotification,
  isAdminQueryKey,
  isAuthzGenerationCurrent,
  syncAuthzUser,
} from './authzGeneration';
import { createAppQueryClient } from './queryClient';
import { useAppStore } from '../store';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 10,
    email: 'ops@example.test',
    nickname: 'Ops',
    role: 'admin',
    is_root: false,
    enabled: true,
    authz_revision: 1,
    admin_permissions: ['orders', 'users', 'exports'],
    daily_limit: 100,
    total_limit: 1000,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('authzGeneration (T04.2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState(useAppStore.getInitialState());
  });

  it('tracks monotonic generation and ignores unchanged authz snapshots regardless of permission order', () => {
    const client = createAppQueryClient();
    const initial = syncAuthzUser(client, makeUser({ admin_permissions: ['users', 'orders'] }));
    expect(initial.classification).toBe('initial');
    expect(initial.generation).toBe(1);

    const sameOrderDifferent = syncAuthzUser(
      client,
      makeUser({ admin_permissions: ['orders', 'users', 'orders'] })
    );
    expect(sameOrderDifferent.classification).toBe('unchanged');
    expect(sameOrderDifferent.generation).toBe(1);

    const bumped = syncAuthzUser(
      client,
      makeUser({ admin_permissions: ['orders', 'users'], authz_revision: 2 })
    );
    expect(bumped.classification).toBe('revision-only');
    expect(bumped.generation).toBe(2);
    expect(getAuthzGeneration(client)).toBe(2);
    client.clear();
  });

  it('exports-only revocation preserves authorized business admin list caches while evicting export caches', () => {
    const client = createAppQueryClient();
    const actor = makeUser({ admin_permissions: ['orders', 'users', 'exports'], authz_revision: 1 });
    syncAuthzUser(client, actor);

    client.setQueryData(['admin-orders', 'all', 1, 50], { items: [{ id: 101 }] });
    client.setQueryData(['users', 10, false, 1, 50, '', 'all', 'all', 'all'], { items: [{ id: 2 }] });
    client.setQueryData(['admin-exports', 'orders'], [{ id: 'exp-1' }]);
    client.setQueryData(['admin-export-jobs'], [{ id: 'job-1' }]);
    client.setQueryData(['emails', 'ops@example.test', 1, ''], { items: [{ id: 'm1' }] });

    const result = syncAuthzUser(
      client,
      makeUser({ admin_permissions: ['orders', 'users'], authz_revision: 2 })
    );

    expect(result.classification).toBe('exports-only-revocation');
    expect(result.generation).toBe(2);
    expect(client.getQueryData(['admin-exports', 'orders'])).toBeUndefined();
    expect(client.getQueryData(['admin-export-jobs'])).toBeUndefined();
    // 仍有权的业务列表缓存与个人工作台缓存完整保留
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toEqual({ items: [{ id: 101 }] });
    expect(
      client.getQueryData(['users', 10, false, 1, 50, '', 'all', 'all', 'all'])
    ).toEqual({ items: [{ id: 2 }] });
    expect(client.getQueryData(['emails', 'ops@example.test', 1, ''])).toEqual({
      items: [{ id: 'm1' }],
    });
    client.clear();
  });

  it('partial module revocation evicts only revoked module and unmapped admin caches while keeping permitted modules and personal workspace', () => {
    const client = createAppQueryClient();
    syncAuthzUser(client, makeUser({ admin_permissions: ['orders', 'users', 'dns'], authz_revision: 1 }));

    client.setQueryData(['admin-orders', 'all', 1, 50], { items: [{ id: 1 }] });
    client.setQueryData(['users', 10, false, 1, 50], { items: [{ id: 2 }] });
    client.setQueryData(['dns-providers'], [{ id: 9 }]);
    client.setQueryData(['dns-provider-records', 9, 'z1', 'a.test'], [{ id: 'r1' }]);
    client.setQueryData(['admin-unmapped-internal'], { secret: true });
    client.setQueryData(['emails', 'ops@example.test', 1, ''], { items: [{ id: 'm1' }] });

    // 撤掉 orders 与 dns，保留 users
    const result = syncAuthzUser(client, makeUser({ admin_permissions: ['users'], authz_revision: 2 }));

    expect(result.classification).toBe('partial-revocation');
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toBeUndefined();
    expect(client.getQueryData(['dns-providers'])).toBeUndefined();
    expect(client.getQueryData(['dns-provider-records', 9, 'z1', 'a.test'])).toBeUndefined();
    expect(client.getQueryData(['admin-unmapped-internal'])).toBeUndefined();
    // 保留仍有权的 users 与个人工作台缓存
    expect(client.getQueryData(['users', 10, false, 1, 50])).toEqual({ items: [{ id: 2 }] });
    expect(client.getQueryData(['emails', 'ops@example.test', 1, ''])).toEqual({
      items: [{ id: 'm1' }],
    });
    client.clear();
  });

  it('full revocation, demotion, or account disable evicts all admin/DNS caches while keeping personal workspace caches', () => {
    const client = createAppQueryClient();
    syncAuthzUser(client, makeUser({ admin_permissions: ['orders', 'users', 'dns'], authz_revision: 1 }));

    client.setQueryData(['admin-orders', 'all', 1, 50], { items: [{ id: 1 }] });
    client.setQueryData(['users', 10], { items: [{ id: 2 }] });
    client.setQueryData(['dns-providers'], [{ id: 9 }]);
    client.setQueryData(['remote-inventory', 'outlook'], [{ id: 7 }]);
    client.setQueryData(['notifications-dashboard'], [{ id: 500, message: 'root alert' }]);
    client.setQueryData(['mailboxes', '', '', 1], { items: [{ id: 3 }] });

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const demoted = syncAuthzUser(
      client,
      makeUser({ role: 'user', admin_permissions: [], authz_revision: 2 })
    );
    expect(demoted.classification).toBe('full-revocation');
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toBeUndefined();
    expect(client.getQueryData(['users', 10])).toBeUndefined();
    expect(client.getQueryData(['dns-providers'])).toBeUndefined();
    expect(client.getQueryData(['remote-inventory', 'outlook'])).toBeUndefined();
    // R1-M2：全撤后同步清理并失效 notifications-dashboard，防止仪表盘残留站长级告警
    expect(client.getQueryData(['notifications-dashboard'])).toBeUndefined();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications-dashboard'] });
    expect(client.getQueryData(['mailboxes', '', '', 1])).toEqual({ items: [{ id: 3 }] });

    // 同会话重授：无需重新登录即可重新进入管理视角，且不误清个人缓存
    const regranted = syncAuthzUser(
      client,
      makeUser({ role: 'admin', admin_permissions: ['feedback'], authz_revision: 3 })
    );
    expect(regranted.classification).toBe('granted');
    expect(client.getQueryData(['mailboxes', '', '', 1])).toEqual({ items: [{ id: 3 }] });
    expect(
      canSnapshotAccessAdminQuery(
        buildUserAuthzSnapshot(makeUser({ role: 'admin', admin_permissions: ['feedback'] })),
        ['admin-feedback-tickets']
      )
    ).toBe(true);

    // 停用管理员同样触发全量管理缓存清理
    client.setQueryData(['admin-feedback-tickets'], [{ id: 1 }]);
    const disabled = syncAuthzUser(
      client,
      makeUser({ role: 'admin', enabled: false, admin_permissions: ['feedback'], authz_revision: 4 })
    );
    expect(disabled.classification).toBe('full-revocation');
    expect(client.getQueryData(['admin-feedback-tickets'])).toBeUndefined();
    client.clear();
  });

  it('R1-H3: blocks unauthorized or revalidating admin queries with zero queryFn calls and discards late responses before observer/keepPreviousData/fetchQuery see them', async () => {
    const client = createAppQueryClient();
    syncAuthzUser(client, makeUser({ admin_permissions: ['orders', 'users'], authz_revision: 1 }));
    const genBeforeRevoke = getAuthzGeneration(client);
    expect(isAuthzGenerationCurrent(client, genBeforeRevoke)).toBe(true);

    // 1. 无权管理键（如非 Root 查询 admin-oauth-providers）发起前直接取消，底层 queryFn 调用次数严格为 0
    const forbiddenQueryFn = vi.fn(async () => ({ items: ['secret-oauth'] }));
    await expect(
      client.fetchQuery({
        queryKey: ['admin-oauth-providers'],
        queryFn: forbiddenQueryFn,
        retry: 2,
      })
    ).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    expect(forbiddenQueryFn).toHaveBeenCalledTimes(0);

    // 2. 带 placeholderData: keepPreviousData 的观察者 + 忽略 AbortSignal 的慢查询：
    // 撤权后慢查询 resolve，观察者回调与状态全程绝不能见到迟到数据
    type OrdersPage = { items: Array<{ id: number; secret: string }> };
    let resolveObserverSlow!: (value: OrdersPage) => void;
    const observerSlowPromise = new Promise<OrdersPage>((resolve) => {
      resolveObserverSlow = resolve;
    });

    const seenByObserver: Array<OrdersPage | undefined> = [];
    const ordersObserver = new QueryObserver<OrdersPage>(client, {
      queryKey: ['admin-orders', 'page-2', 2, 50],
      queryFn: () => observerSlowPromise,
      placeholderData: keepPreviousData,
      retry: 2,
    });
    const unsubOrders = ordersObserver.subscribe((res) => {
      seenByObserver.push(res.data);
    });

    // 同时发起一个直接 fetchQuery 的慢查询（同样忽略 AbortSignal）
    let resolveDirectSlow!: (value: OrdersPage) => void;
    const directSlowPromise = new Promise<OrdersPage>((resolve) => {
      resolveDirectSlow = resolve;
    });
    const directFetchPromise = client.fetchQuery<OrdersPage>({
      queryKey: ['admin-orders', 'pending', 1, 50],
      queryFn: () => directSlowPromise,
      retry: 2,
    });

    // 响应尚未到达时撤销 orders 权限（保留 users）
    syncAuthzUser(client, makeUser({ admin_permissions: ['users'], authz_revision: 2 }));
    expect(isAuthzGenerationCurrent(client, genBeforeRevoke)).toBe(false);

    // 旧代次手动回填也必须被拦截丢弃
    expect(
      guardedSetAdminQueryData(client, genBeforeRevoke, ['admin-orders', 'pending', 1, 50], {
        items: [{ id: 1, secret: 'manual' }],
      })
    ).toBe(false);

    // 迟到的网络响应此时才 resolve：
    // - 直接 fetchQuery 必须以 CancelledError 拒绝（绝不返回迟到数据）
    // - QueryObserver 与 keepPreviousData 全程从未见到迟到数据
    resolveObserverSlow({ items: [{ id: 888, secret: 'leaked-observer-order' }] });
    resolveDirectSlow({ items: [{ id: 999, secret: 'leaked-direct-order' }] });

    await expect(directFetchPromise).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(client.getQueryData(['admin-orders', 'pending', 1, 50])).toBeUndefined();
    expect(client.getQueryData(['admin-orders', 'page-2', 2, 50])).toBeUndefined();
    expect(ordersObserver.getCurrentResult().data).toBeUndefined();
    expect(
      seenByObserver.some((data) =>
        data?.items.some((item) => item.secret.startsWith('leaked-'))
      )
    ).toBe(false);

    unsubOrders();

    // 3. pendingRevalidation 期间发起管理查询，底层 queryFn 调用次数严格为 0
    let resolveMe!: (value: MeResponse) => void;
    const meObserver = new QueryObserver<MeResponse>(client, {
      queryKey: ['me'],
      queryFn: () =>
        new Promise<MeResponse>((resolve) => {
          resolveMe = resolve;
        }),
      retry: false,
    });
    const unsubMe = meObserver.subscribe(() => {});
    const revalidationPromise = handleAuthzChangedNotification(client);

    const duringRevalidateFn = vi.fn(async () => ({ items: [{ id: 1 }] }));
    await expect(
      client.fetchQuery({
        queryKey: ['users', 10, false, 1, 20],
        queryFn: duringRevalidateFn,
        retry: false,
      })
    ).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    expect(duringRevalidateFn).toHaveBeenCalledTimes(0);

    resolveMe({
      installed: true,
      user: makeUser({ admin_permissions: ['users'], authz_revision: 3 }),
    });
    await revalidationPromise;
    unsubMe();
    client.clear();
  });

  it('R1-M1 & R1-L3: treats user API keys as root-only on lostRoot and normalizes missing enabled as false', () => {
    const client = createAppQueryClient();
    expect(getAdminQueryAccessRequirement(['users', 2, 'api-keys', 1, 20, ''])).toEqual({
      kind: 'root',
    });
    expect(getAdminQueryAccessRequirement(['user-api-keys', 2])).toEqual({ kind: 'root' });
    expect(getAdminQueryAccessRequirement(['users', 10, false, 1, 20])).toEqual({
      kind: 'permission',
      permission: 'users',
    });

    // 缺少 enabled 字段（falsy）与 permissions.ts 一致按禁用处理
    const missingEnabled = buildUserAuthzSnapshot({
      ...makeUser({ role: 'admin', is_root: true }),
      enabled: undefined as unknown as boolean,
    });
    expect(missingEnabled?.enabled).toBe(false);
    expect(missingEnabled?.hasAdminAccess).toBe(false);

    // Root 降权为仅保留 users 权限的普通管理员：必须驱逐 users/*/api-keys 与 user-api-keys，保留普通用户列表
    syncAuthzUser(client, makeUser({ is_root: true, admin_permissions: ['users'], authz_revision: 1 }));
    client.setQueryData(['users', 2, 'api-keys', 1, 20, ''], { items: [{ id: 'k1' }] });
    client.setQueryData(['user-api-keys', 2], { items: [{ id: 'k2' }] });
    client.setQueryData(['users', 10, false, 1, 20], { items: [{ id: 10 }] });

    const lostRoot = syncAuthzUser(
      client,
      makeUser({ is_root: false, admin_permissions: ['users'], authz_revision: 2 })
    );
    expect(lostRoot.classification).toBe('partial-revocation');
    expect(client.getQueryData(['users', 2, 'api-keys', 1, 20, ''])).toBeUndefined();
    expect(client.getQueryData(['user-api-keys', 2])).toBeUndefined();
    expect(client.getQueryData(['users', 10, false, 1, 20])).toEqual({ items: [{ id: 10 }] });
    client.clear();
  });

  it('R1-H3: cancels paused admin queries in addition to fetching queries on authz_changed', async () => {
    const client = createAppQueryClient();
    syncAuthzUser(client, makeUser({ admin_permissions: ['orders'], authz_revision: 1 }));

    const cancelSpy = vi.spyOn(client, 'cancelQueries');
    client.setQueryData(['admin-orders', 'paused-case'], { items: [{ id: 1 }] });
    const pausedQuery = client.getQueryCache().find({
      queryKey: ['admin-orders', 'paused-case'],
      exact: true,
    })!;
    pausedQuery.setState({ ...pausedQuery.state, fetchStatus: 'paused' });

    await handleAuthzChangedNotification(client);
    const firstCancelCall = cancelSpy.mock.calls[0]?.[0] as
      | { predicate?: (query: typeof pausedQuery) => boolean }
      | undefined;
    expect(firstCancelCall?.predicate?.(pausedQuery)).toBe(true);
    client.clear();
  });

  it('reconciles authz_changed with active me observer granularly and falls back fail-closed if me fails', async () => {
    const client = createAppQueryClient();
    let currentUser = makeUser({ admin_permissions: ['orders', 'users', 'exports'], authz_revision: 1 });
    let failMe = false;

    const observer = new QueryObserver<MeResponse>(client, {
      queryKey: ['me'],
      queryFn: async () => {
        if (failMe) throw new Error('network error');
        return { installed: true, user: currentUser };
      },
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    client.setQueryData(['admin-orders', 'all', 1, 50], { items: [{ id: 1 }] });
    client.setQueryData(['users', 10], { items: [{ id: 2 }] });
    client.setQueryData(['admin-exports'], [{ id: 'e1' }]);

    // 1. 收到 authz_changed 后仅撤 exports：orders 与 users 缓存保留，admin-exports 清除
    currentUser = makeUser({ admin_permissions: ['orders', 'users'], authz_revision: 2 });
    await handleAuthzChangedNotification(client);
    expect(client.getQueryData(['admin-exports'])).toBeUndefined();
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toEqual({ items: [{ id: 1 }] });
    expect(client.getQueryData(['users', 10])).toEqual({ items: [{ id: 2 }] });

    // 2. 收到 authz_changed 后撤 orders 保留 users：精确清除 orders，保留 users
    currentUser = makeUser({ admin_permissions: ['users'], authz_revision: 3 });
    await handleAuthzChangedNotification(client);
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toBeUndefined();
    expect(client.getQueryData(['users', 10])).toEqual({ items: [{ id: 2 }] });

    // 3. 收到 authz_changed 但 /api/auth/me 失败：fail-closed 清除剩余全部管理缓存
    failMe = true;
    await handleAuthzChangedNotification(client);
    expect(client.getQueryData(['users', 10])).toBeUndefined();

    unsubscribe();
    client.clear();
  });

  it('clears all non-public caches and resets store mode memory on account switch', () => {
    const client = createAppQueryClient();
    useAppStore.setState({
      lastWorkspacePage: 'billing',
      lastWorkspacePath: '/app/billing',
      lastAdminPage: 'admin-orders',
      lastAdminPath: '/admin/billing/orders',
    });

    syncAuthzUser(client, makeUser({ id: 10, admin_permissions: ['orders'] }));
    client.setQueryData(['admin-orders'], { items: [1] });
    client.setQueryData(['emails', 'a@example.test', 1, ''], { items: [1] });
    client.setQueryData(['public-stats'], { users: 5 });

    const switched = syncAuthzUser(
      client,
      makeUser({ id: 22, email: 'other@example.test', role: 'user', admin_permissions: [] })
    );

    expect(switched.classification).toBe('account-switched');
    expect(client.getQueryData(['admin-orders'])).toBeUndefined();
    expect(client.getQueryData(['emails', 'a@example.test', 1, ''])).toBeUndefined();
    expect(client.getQueryData(['public-stats'])).toEqual({ users: 5 });
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/dashboard');
    expect(useAppStore.getState().lastAdminPath).toBe('/admin/overview');
    client.clear();
  });

  it('R2-H2: partial revocation of domains (keeping orders) with active me observer cancels/discards in-flight admin-tasks and evicts admin-tasks cache while preserving orders', async () => {
    const client = createAppQueryClient();
    let currentUser = makeUser({ admin_permissions: ['domains', 'orders'], authz_revision: 1 });

    const meObserver = new QueryObserver<MeResponse>(client, {
      queryKey: ['me'],
      queryFn: async () => ({ installed: true, user: currentUser }),
      retry: false,
    });
    const unsubMe = meObserver.subscribe(() => {});
    await meObserver.refetch();

    // 预置既有 admin-tasks 与 admin-orders 缓存
    const cachedTasksKey = ['admin-tasks', 'list', 10, 'sig-1', { page: 1 }];
    const inFlightTasksKey = ['admin-tasks', 'list', 10, 'sig-1', { page: 2 }];
    const ordersKey = ['admin-orders', 'all', 1, 50];
    client.setQueryData(cachedTasksKey, { items: [{ task_ref: 'admin_domain_check_1' }] });
    client.setQueryData(ordersKey, { items: [{ id: 501 }] });

    // 发起一个忽略 AbortSignal 的飞行中 /api/admin/tasks 请求
    type TasksPage = { items: Array<{ task_ref: string }> };
    let resolveInFlightTasks!: (value: TasksPage) => void;
    const inFlightTasksPromise = new Promise<TasksPage>((resolve) => {
      resolveInFlightTasks = resolve;
    });
    const seenTasksByObserver: Array<TasksPage | undefined> = [];
    const tasksObserver = new QueryObserver<TasksPage>(client, {
      queryKey: inFlightTasksKey,
      queryFn: () => inFlightTasksPromise,
      retry: false,
    });
    const unsubTasks = tasksObserver.subscribe((res) => {
      seenTasksByObserver.push(res.data);
    });

    const directTasksFetch = client.fetchQuery<TasksPage>({
      queryKey: ['admin-tasks', 'detail', 10, 'sig-1', 'admin_domain_check_1'],
      queryFn: () => inFlightTasksPromise,
      retry: false,
    });

    // 局部撤掉 domains，保留 orders，经由 authz_changed 触发 ['me'] 重核
    currentUser = makeUser({ admin_permissions: ['orders'], authz_revision: 2 });
    await handleAuthzChangedNotification(client);

    // 既有的 admin-tasks 缓存必须已被清空，而仍有权的 admin-orders 缓存完整保留
    expect(client.getQueryData(cachedTasksKey)).toBeUndefined();
    expect(client.getQueryData(ordersKey)).toEqual({ items: [{ id: 501 }] });

    // 飞行中的旧 /api/admin/tasks 响应此时迟到返回：必须被拦截丢弃，绝不写回缓存
    resolveInFlightTasks({ items: [{ task_ref: 'admin_domain_check_leaked' }] });
    await expect(directTasksFetch).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(client.getQueryCache().findAll({ queryKey: ['admin-tasks'] })).toHaveLength(0);
    expect(
      seenTasksByObserver.some((data) =>
        data?.items.some((item) => item.task_ref === 'admin_domain_check_leaked')
      )
    ).toBe(false);

    unsubTasks();
    unsubMe();
    client.clear();
  });

  it('T16-HIGH-1: partial business module revocation (revoking orders while keeping users + exports) immediately evicts admin-exports* caches and discards in-flight late responses', async () => {
    const client = createAppQueryClient();
    expect(getAdminQueryAccessRequirement(['admin-exports', 10, 'sig'])).toEqual({
      kind: 'exports-union',
    });
    expect(getAdminQueryAccessRequirement(['admin-export-jobs', 10])).toEqual({
      kind: 'exports-union',
    });
    expect(
      canSnapshotAccessAdminQuery(
        buildUserAuthzSnapshot(makeUser({ admin_permissions: ['exports'] })),
        ['admin-exports']
      )
    ).toBe(false);
    expect(
      canSnapshotAccessAdminQuery(
        buildUserAuthzSnapshot(makeUser({ admin_permissions: ['users'] })),
        ['admin-exports']
      )
    ).toBe(false);
    expect(
      canSnapshotAccessAdminQuery(
        buildUserAuthzSnapshot(makeUser({ admin_permissions: ['users', 'exports'] })),
        ['admin-exports']
      )
    ).toBe(true);

    syncAuthzUser(
      client,
      makeUser({ admin_permissions: ['orders', 'users', 'exports'], authz_revision: 1 })
    );

    const cachedExportsKey = ['admin-exports', 10, 'sig-1', 'all', 1, 20];
    const cachedExportJobsKey = ['admin-export-jobs', 10];
    const ordersKey = ['admin-orders', 'all', 1, 50];
    const usersKey = ['users', 10, false, 1, 50];
    const personalExportsKey = ['app-exports', 10, 'all', 1, 20];

    client.setQueryData(cachedExportsKey, { items: [{ export_id: 'exp-orders-1' }] });
    client.setQueryData(cachedExportJobsKey, { items: [{ export_id: 'exp-job-1' }] });
    client.setQueryData(ordersKey, { items: [{ id: 101 }] });
    client.setQueryData(usersKey, { items: [{ id: 202 }] });
    client.setQueryData(personalExportsKey, { items: [{ export_id: 'app-exp-1' }] });

    // 发起忽略 AbortSignal 的飞行中 admin-exports 与 admin-export-jobs 查询
    type ExportPage = { items: Array<{ export_id: string }> };
    let resolveObserverExports!: (value: ExportPage) => void;
    const observerExportsPromise = new Promise<ExportPage>((resolve) => {
      resolveObserverExports = resolve;
    });
    const seenByObserver: Array<ExportPage | undefined> = [];
    const exportsObserver = new QueryObserver<ExportPage>(client, {
      queryKey: ['admin-exports', 10, 'sig-1', 'admin_orders', 1, 20],
      queryFn: () => observerExportsPromise,
      placeholderData: keepPreviousData,
      retry: false,
    });
    const unsubExports = exportsObserver.subscribe((res) => {
      seenByObserver.push(res.data);
    });

    let resolveDirectExports!: (value: ExportPage) => void;
    const directExportsFetch = client.fetchQuery<ExportPage>({
      queryKey: ['admin-exports', 10, 'sig-1', 'inflight', 1, 20],
      queryFn: () =>
        new Promise<ExportPage>((resolve) => {
          resolveDirectExports = resolve;
        }),
      retry: false,
    });

    let resolveDirectJobs!: (value: ExportPage) => void;
    const directJobsFetch = client.fetchQuery<ExportPage>({
      queryKey: ['admin-export-jobs', 'inflight'],
      queryFn: () =>
        new Promise<ExportPage>((resolve) => {
          resolveDirectJobs = resolve;
        }),
      retry: false,
    });

    // 仅撤销 orders，仍保留 users + exports
    const result = syncAuthzUser(
      client,
      makeUser({ admin_permissions: ['users', 'exports'], authz_revision: 2 })
    );

    expect(result.classification).toBe('partial-revocation');
    expect(client.getQueryData(cachedExportsKey)).toBeUndefined();
    expect(client.getQueryData(cachedExportJobsKey)).toBeUndefined();
    expect(client.getQueryData(ordersKey)).toBeUndefined();
    // 仍有权的 users 与个人导出缓存完整保留
    expect(client.getQueryData(usersKey)).toEqual({ items: [{ id: 202 }] });
    expect(client.getQueryData(personalExportsKey)).toEqual({
      items: [{ export_id: 'app-exp-1' }],
    });

    // 旧代次在途响应迟到返回：必须被 createAuthzQueryBehavior 以 CancelledError 丢弃，绝不写回缓存
    resolveObserverExports({ items: [{ export_id: 'leaked-orders-export' }] });
    resolveDirectExports({ items: [{ export_id: 'leaked-direct-export' }] });
    resolveDirectJobs({ items: [{ export_id: 'leaked-export-job' }] });

    await expect(directExportsFetch).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    await expect(directJobsFetch).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(client.getQueryCache().findAll({ queryKey: ['admin-exports'] })).toHaveLength(0);
    expect(client.getQueryCache().findAll({ queryKey: ['admin-export-jobs'] })).toHaveLength(0);
    expect(
      seenByObserver.some((data) =>
        data?.items.some((item) => item.export_id.startsWith('leaked-'))
      )
    ).toBe(false);

    unsubExports();
    client.clear();
  });

  it('T17: restricts admin-workers strictly to root, blocks non-root queries with zero calls, and evicts cache + discards late responses on losing root', async () => {
    const client = createAppQueryClient();
    expect(ADMIN_QUERY_PERMISSION_MAP['admin-workers']).toEqual({ kind: 'root' });
    expect(
      getAdminQueryAccessRequirement(['admin-workers', 'status', 1, 'root-sig'])
    ).toEqual({ kind: 'root' });

    // 1. 普通管理员（即使持有 overview/domains/exports）无权访问 admin-workers，发起前直接拦截（0 次 queryFn）
    const nonRootAdmin = makeUser({
      id: 20,
      is_root: false,
      admin_permissions: ['overview', 'domains', 'exports'],
      authz_revision: 1,
    });
    expect(
      canSnapshotAccessAdminQuery(buildUserAuthzSnapshot(nonRootAdmin), [
        'admin-workers',
        'status',
        20,
        'sig',
      ])
    ).toBe(false);

    syncAuthzUser(client, nonRootAdmin);
    const forbiddenWorkerFn = vi.fn(async () => ({ has_offline_external_roles: true }));
    await expect(
      client.fetchQuery({
        queryKey: ['admin-workers', 'status', 20, 'sig'],
        queryFn: forbiddenWorkerFn,
        retry: false,
      })
    ).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    expect(forbiddenWorkerFn).toHaveBeenCalledTimes(0);

    // 2. 站长（Root）可读取 admin-workers；当退出 Root 身份但仍保留 overview/domains 时，
    // 必须立即驱逐 admin-workers 缓存并丢弃飞行中的迟到响应，同时保留仍有权的 admin-stats 缓存
    const rootUser = makeUser({
      id: 1,
      is_root: true,
      admin_permissions: ['overview', 'domains'],
      authz_revision: 1,
    });
    syncAuthzUser(client, rootUser);
    expect(
      canSnapshotAccessAdminQuery(buildUserAuthzSnapshot(rootUser), [
        'admin-workers',
        'status',
        1,
        'root-sig',
      ])
    ).toBe(true);

    const cachedStatusKey = ['admin-workers', 'status', 1, 'cached'];
    const inflightStatusKey = ['admin-workers', 'status', 1, 'inflight'];
    const statsKey = ['admin-stats'];
    client.setQueryData(cachedStatusKey, { has_offline_external_roles: true, offline_roles: ['refresh'] });
    client.setQueryData(statsKey, { users: 12 });

    type WorkerPayload = { has_offline_external_roles: boolean; offline_roles: string[] };
    let resolveInFlightWorker!: (value: WorkerPayload) => void;
    const inFlightWorkerPromise = new Promise<WorkerPayload>((resolve) => {
      resolveInFlightWorker = resolve;
    });
    const seenByObserver: Array<WorkerPayload | undefined> = [];
    const workerObserver = new QueryObserver<WorkerPayload>(client, {
      queryKey: inflightStatusKey,
      queryFn: () => inFlightWorkerPromise,
      placeholderData: keepPreviousData,
      retry: false,
    });
    const unsubObserver = workerObserver.subscribe((res) => {
      seenByObserver.push(res.data);
    });
    const directWorkerFetch = client.fetchQuery<WorkerPayload>({
      queryKey: ['admin-workers', 'status', 1, 'direct'],
      queryFn: () => inFlightWorkerPromise,
      retry: false,
    });

    const lostRootResult = syncAuthzUser(
      client,
      makeUser({
        id: 1,
        is_root: false,
        admin_permissions: ['overview', 'domains'],
        authz_revision: 2,
      })
    );
    expect(lostRootResult.classification).toBe('partial-revocation');
    expect(client.getQueryData(cachedStatusKey)).toBeUndefined();
    expect(client.getQueryData(statsKey)).toEqual({ users: 12 });

    resolveInFlightWorker({
      has_offline_external_roles: true,
      offline_roles: ['export'],
    });
    await expect(directWorkerFetch).rejects.toSatisfy((err: unknown) => isCancelledError(err));
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(client.getQueryCache().findAll({ queryKey: ['admin-workers'] })).toHaveLength(0);
    expect(seenByObserver.every((entry) => entry === undefined)).toBe(true);

    unsubObserver();
    client.clear();
  });

  it('recognizes all mapped admin and DNS query keys cleanly', () => {
    for (const root of Object.keys(ADMIN_QUERY_PERMISSION_MAP)) {
      expect(isAdminQueryKey([root]), root).toBe(true);
    }
    expect(isAdminQueryKey(['emails', 'x@test'])).toBe(false);
    expect(isAdminQueryKey(['remote-connections', 'gmail'])).toBe(false);
    expect(isAdminQueryKey(['public-stats'])).toBe(false);
  });
});
