import {
  CancelledError,
  isCancelledError,
  type DefaultOptions,
  type Query,
  type QueryClient,
  type Updater,
} from '@tanstack/react-query';

type AppQueryBehavior = NonNullable<NonNullable<DefaultOptions['queries']>['behavior']>;
import { clearPendingGetRequests, type User } from '../api';
import {
  hasBusinessAdminPermission,
  isAdminPermission,
  type AdminPermission,
} from '../features/admin/permissions';
import type { MeResponse } from '../types';

export type AdminQueryAccessRequirement =
  | { kind: 'permission'; permission: AdminPermission }
  | { kind: 'root' }
  | { kind: 'business-union' }
  | { kind: 'exports-union' };

/**
 * 全部管理端与 DNS 管理 queryKey 根标识到模块权限的显式映射表。
 * - 细粒度失权清理（局部模块撤权 / 仅撤 exports）依赖此映射只撤销失权模块缓存，绝不误伤仍有权模块和个人工作台。
 * - 未登记的 `admin-*` / `dns-*` 键保守按 `'root'` 处理（非 Root 失权或全撤时自动清理）。
 */
export const ADMIN_QUERY_PERMISSION_MAP: Readonly<Record<string, AdminQueryAccessRequirement>> = {
  // 运营概览与额度告警 (overview)
  'admin-stats': { kind: 'permission', permission: 'overview' },
  'admin-stats-timeseries': { kind: 'permission', permission: 'overview' },
  'admin-quota-alerts': { kind: 'permission', permission: 'overview' },

  // 邮件供给与库存 (supply / inventory)
  'admin-mail-planes': { kind: 'permission', permission: 'supply' },
  'admin-mail-planes-history': { kind: 'permission', permission: 'supply' },
  'admin-remote-inventory': { kind: 'permission', permission: 'inventory' },
  'admin-remote-inventory-messages': { kind: 'permission', permission: 'inventory' },
  'admin-remote-pools': { kind: 'permission', permission: 'inventory' },
  'remote-inventory': { kind: 'permission', permission: 'inventory' },
  'remote-pools': { kind: 'permission', permission: 'inventory' },

  // 域名与巡检 (domains)
  'admin-site-domains': { kind: 'permission', permission: 'domains' },
  'admin-domain-health': { kind: 'permission', permission: 'domains' },
  'admin-domain-check-settings': { kind: 'permission', permission: 'domains' },
  'admin-domain-check-runs': { kind: 'permission', permission: 'domains' },

  // DNS 服务商 (dns)
  'dns-providers': { kind: 'permission', permission: 'dns' },
  'dns-provider-detail': { kind: 'permission', permission: 'dns' },
  'dns-change-sets': { kind: 'permission', permission: 'dns' },
  'dns-provider-zones': { kind: 'permission', permission: 'dns' },
  'dns-provider-records': { kind: 'permission', permission: 'dns' },

  // 捐域激励 (donations)
  'admin-donate-rewards-settings': { kind: 'permission', permission: 'donations' },
  'admin-donate-rewards-settings-history': { kind: 'permission', permission: 'donations' },
  'admin-donate-rewards-ledgers': { kind: 'permission', permission: 'donations' },

  // 用户管理 (users；用户级 API 密钥与会员权益仅站长 Root 可读写)
  users: { kind: 'permission', permission: 'users' },
  'user-api-keys': { kind: 'root' },
  'admin-user-entitlements': { kind: 'root' },

  // 商业与计费 (plans / orders / transactions / codes / root)
  'admin-plans': { kind: 'permission', permission: 'plans' },
  'admin-orders': { kind: 'permission', permission: 'orders' },
  'admin-transactions': { kind: 'permission', permission: 'transactions' },
  'admin-wallet-transactions': { kind: 'permission', permission: 'transactions' },
  'admin-cdks': { kind: 'permission', permission: 'codes' },
  'admin-billing-settings': { kind: 'root' },
  'admin-billing-rules': { kind: 'root' },
  'admin-payment-settings': { kind: 'root' },

  // 用户沟通 (feedback / announcements)
  'admin-feedback-tickets': { kind: 'permission', permission: 'feedback' },
  'admin-feedback-ticket': { kind: 'permission', permission: 'feedback' },
  'admin-announcements': { kind: 'permission', permission: 'announcements' },

  // 风控与治理 (shares / webhooks / audit)
  'admin-share-links': { kind: 'permission', permission: 'shares' },
  'admin-share-link-access-logs': { kind: 'permission', permission: 'shares' },
  'admin-webhooks': { kind: 'permission', permission: 'webhooks' },
  'admin-webhook-deliveries': { kind: 'permission', permission: 'webhooks' },
  'admin-audit-logs': { kind: 'permission', permission: 'audit' },

  // 站点设置 (root)
  'admin-oauth-providers': { kind: 'root' },
  'admin-registration-settings': { kind: 'root' },
  'admin-login-security': { kind: 'root' },
  'admin-login-settings': { kind: 'root' },
  'admin-quota-settings': { kind: 'root' },
  'admin-global-policies': { kind: 'root' },

  // 独立 Worker 运行态告警 (root)
  'admin-workers': { kind: 'root' },

  // 站点任务与管理通用导出 (business-union / exports-union)
  'admin-tasks': { kind: 'business-union' },
  'admin-exports': { kind: 'exports-union' },
  'admin-export-jobs': { kind: 'exports-union' },
};

export type UserAuthzSnapshot = {
  userId: number;
  enabled: boolean;
  role: User['role'];
  isRoot: boolean;
  authzRevision: number | null;
  permissions: readonly AdminPermission[];
  hasAdminAccess: boolean;
  signature: string;
};

export type AuthzChangeClassification =
  | 'initial'
  | 'unchanged'
  | 'signed-out'
  | 'account-switched'
  | 'full-revocation'
  | 'exports-only-revocation'
  | 'partial-revocation'
  | 'granted'
  | 'revision-only';

export type AuthzSyncResult = {
  classification: AuthzChangeClassification;
  generation: number;
  evictedRoots: string[];
  preservedAdminRoots: string[];
};

export type AuthzStateSnapshot = {
  generation: number;
  initialized: boolean;
  pendingRevalidation: boolean;
  snapshot: UserAuthzSnapshot | null;
};

type AuthzControllerState = {
  generation: number;
  initialized: boolean;
  pendingRevalidation: boolean;
  snapshot: UserAuthzSnapshot | null;
  publicView: AuthzStateSnapshot;
  /** 最近一次全量撤权/登出/换号/fail-closed 时的客户端代次，用于拦截飞行中的旧代次请求。 */
  allRevokedAtGen: number;
  /** 按权限项记录最近一次失权时的客户端代次，防止「快撤快授」漏放旧请求。 */
  revokedAtGen: Map<string, number>;
  fetchGenerations: WeakMap<object, number>;
  listeners: Set<() => void>;
  unsubscribeCache?: () => void;
  onAccountSwitch?: () => void;
};

const controllerByClient = new WeakMap<QueryClient, AuthzControllerState>();

function makePublicView(state: AuthzControllerState): AuthzStateSnapshot {
  return {
    generation: state.generation,
    initialized: state.initialized,
    pendingRevalidation: state.pendingRevalidation,
    snapshot: state.snapshot,
  };
}

function getOrCreateController(queryClient: QueryClient): AuthzControllerState {
  let state = controllerByClient.get(queryClient);
  if (!state) {
    state = {
      generation: 0,
      initialized: false,
      pendingRevalidation: false,
      snapshot: null,
      publicView: {
        generation: 0,
        initialized: false,
        pendingRevalidation: false,
        snapshot: null,
      },
      allRevokedAtGen: 0,
      revokedAtGen: new Map(),
      fetchGenerations: new WeakMap(),
      listeners: new Set(),
    };
    controllerByClient.set(queryClient, state);
  }
  return state;
}

function emitState(state: AuthzControllerState) {
  state.publicView = makePublicView(state);
  for (const listener of state.listeners) {
    listener();
  }
}

/** 判断 queryKey 是否归属管理后台或 DNS 管理缓存域。 */
export function isAdminQueryKey(queryKey: readonly unknown[]): boolean {
  const [root] = queryKey;
  if (typeof root !== 'string') return false;
  return (
    root.startsWith('admin-') ||
    root.startsWith('dns-') ||
    Object.prototype.hasOwnProperty.call(ADMIN_QUERY_PERMISSION_MAP, root)
  );
}

/** 查找某个管理端 queryKey 所需的权限要求；未映射的管理键保守按 root 处理。 */
export function getAdminQueryAccessRequirement(
  queryKey: readonly unknown[]
): AdminQueryAccessRequirement | null {
  if (!isAdminQueryKey(queryKey)) return null;
  const root = queryKey[0] as string;
  if (root === 'users' && queryKey[2] === 'api-keys') {
    return { kind: 'root' };
  }
  return ADMIN_QUERY_PERMISSION_MAP[root] ?? { kind: 'root' };
}

/** 按 user.id + enabled + role + is_root + authz_revision + sorted(admin_permissions) 构建规范授权快照。 */
export function buildUserAuthzSnapshot(user: User | null | undefined): UserAuthzSnapshot | null {
  if (!user) return null;
  const enabled = Boolean(user.enabled);
  const role: User['role'] = user.role === 'admin' ? 'admin' : 'user';
  const isRoot = Boolean(enabled && role === 'admin' && user.is_root === true);
  const uniquePermissions = new Set<AdminPermission>();
  for (const perm of user.admin_permissions ?? []) {
    if (isAdminPermission(perm)) uniquePermissions.add(perm);
  }
  const permissions = Array.from(uniquePermissions).sort();
  const authzRevision = typeof user.authz_revision === 'number' ? user.authz_revision : null;
  const hasAdminAccess =
    enabled && role === 'admin' && (isRoot || hasBusinessAdminPermission(permissions));

  return {
    userId: user.id,
    enabled,
    role,
    isRoot,
    authzRevision,
    permissions,
    hasAdminAccess,
    signature: `${user.id}|${enabled ? 1 : 0}|${role}|${isRoot ? 1 : 0}|${authzRevision ?? ''}|${permissions.join(',')}`,
  };
}

/** 判断指定授权快照是否仍有权读写某个管理端 queryKey。 */
export function canSnapshotAccessAdminQuery(
  snapshot: UserAuthzSnapshot | null,
  queryKey: readonly unknown[]
): boolean {
  const requirement = getAdminQueryAccessRequirement(queryKey);
  if (!requirement) return true;
  if (!snapshot || !snapshot.enabled || snapshot.role !== 'admin') return false;
  if (snapshot.isRoot) return true;
  if (!snapshot.hasAdminAccess) return false;
  if (requirement.kind === 'root') return false;
  if (requirement.kind === 'business-union') return snapshot.hasAdminAccess;
  if (requirement.kind === 'exports-union') {
    return snapshot.hasAdminAccess && snapshot.permissions.includes('exports');
  }
  return snapshot.permissions.includes(requirement.permission);
}

function isAuthProbeQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey.length === 1 && queryKey[0] === 'me';
}

function queryRootLabel(queryKey: readonly unknown[]): string {
  const [root] = queryKey;
  return typeof root === 'string' ? root : String(root ?? 'unknown');
}

function cancelAndRemoveQueries(
  queryClient: QueryClient,
  predicate: (query: Query) => boolean
): { evictedRoots: string[]; preservedAdminRoots: string[] } {
  const evictedRoots: string[] = [];
  const preservedAdminRoots: string[] = [];

  for (const query of queryClient.getQueryCache().getAll()) {
    if (predicate(query)) {
      evictedRoots.push(queryRootLabel(query.queryKey));
    } else if (isAdminQueryKey(query.queryKey)) {
      preservedAdminRoots.push(queryRootLabel(query.queryKey));
    }
  }

  // 先取消在途请求阻止迟到结果写回，再移除缓存项
  void queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });

  return {
    evictedRoots: Array.from(new Set(evictedRoots)),
    preservedAdminRoots: Array.from(new Set(preservedAdminRoots)),
  };
}

function requirementRevocationKey(requirement: AdminQueryAccessRequirement): string {
  return requirement.kind === 'permission' ? `permission:${requirement.permission}` : requirement.kind;
}

function wasRequirementRevokedSince(
  state: AuthzControllerState,
  requirement: AdminQueryAccessRequirement,
  startedGen: number
): boolean {
  if (state.allRevokedAtGen > startedGen) return true;
  const directGen = state.revokedAtGen.get(requirementRevocationKey(requirement)) ?? 0;
  if (directGen > startedGen) return true;
  if (requirement.kind === 'business-union' || requirement.kind === 'exports-union') {
    for (const [key, gen] of state.revokedAtGen.entries()) {
      if ((key === 'root' || key.startsWith('permission:')) && gen > startedGen) {
        return true;
      }
    }
  }
  if (requirement.kind === 'permission' && (state.revokedAtGen.get('root') ?? 0) > startedGen) {
    // 若管理员失去 Root 但仍显式拥有该具体权限，不误杀该权限正在进行的查询
    return !state.snapshot?.permissions.includes(requirement.permission);
  }
  return false;
}

function invalidateNotificationCaches(queryClient: QueryClient, clearDashboard = false): void {
  if (clearDashboard) {
    void queryClient.resetQueries({ queryKey: ['notifications-dashboard'] });
  }
  void queryClient.invalidateQueries({ queryKey: ['notifications'] });
  void queryClient.invalidateQueries({ queryKey: ['notifications-unread-count'] });
  void queryClient.invalidateQueries({ queryKey: ['notifications-dashboard'] });
}

/**
 * TanStack Query `behavior.onFetch` 授权代次拦截守卫：
 * 1. 发起前：重核期或当前快照无权访问该管理键时，直接抛出 CancelledError（零网络请求、不调用 queryFn）；
 * 2. 返回后、写入 query.state 前：若飞行期间发生重核、换号、失权或对应权限被撤，
 *    直接抛出 CancelledError，绝不写入 query.state.data、绝不通知 QueryObserver、绝不污染 keepPreviousData。
 */
export function createAuthzQueryBehavior(boundClient?: QueryClient): AppQueryBehavior {
  return {
    onFetch(context) {
      if (!isAdminQueryKey(context.queryKey)) return;
      const client = boundClient ?? context.client;
      const state = getOrCreateController(client);
      const requirement = getAdminQueryAccessRequirement(context.queryKey);

      const originalRetry = context.options.retry;
      context.options = {
        ...context.options,
        retry: (failureCount: number, error: Error) => {
          if (isCancelledError(error)) return false;
          if (typeof originalRetry === 'function') {
            return originalRetry(failureCount, error);
          }
          if (typeof originalRetry === 'number') {
            return failureCount < originalRetry;
          }
          if (typeof originalRetry === 'boolean') {
            return originalRetry;
          }
          return false;
        },
      };

      const originalFetchFn = context.fetchFn;
      context.fetchFn = async () => {
        if (
          state.pendingRevalidation ||
          (state.initialized && !canSnapshotAccessAdminQuery(state.snapshot, context.queryKey))
        ) {
          throw new CancelledError();
        }

        const startedGen = state.generation;
        const startedUserId = state.snapshot?.userId ?? null;

        const data = await originalFetchFn();

        const currentUserId = state.snapshot?.userId ?? null;
        const userChanged =
          startedUserId !== null
            ? currentUserId !== startedUserId
            : currentUserId !== null &&
              state.initialized &&
              !canSnapshotAccessAdminQuery(state.snapshot, context.queryKey);
        const unauthorizedNow =
          state.initialized && !canSnapshotAccessAdminQuery(state.snapshot, context.queryKey);
        const revokedDuringFlight =
          requirement !== null && wasRequirementRevokedSince(state, requirement, startedGen);

        if (
          state.pendingRevalidation ||
          userChanged ||
          unauthorizedNow ||
          revokedDuringFlight
        ) {
          throw new CancelledError();
        }

        return data;
      };
    },
  };
}

/**
 * 将授权代次拦截守卫绑定到 QueryClient：
 * 1. 记录每次管理查询发起时的客户端授权代次；
 * 2. 监听 ['me'] 查询成功并同步推进授权代次与细粒度缓存清理；
 * 3. 与 `createAuthzQueryBehavior` 纵深配合，拦截任何绕过 behavior 的迟到管理响应。
 */
export function attachAuthzQueryGuard(
  queryClient: QueryClient,
  options: { onAccountSwitch?: () => void } = {}
): () => void {
  const state = getOrCreateController(queryClient);
  if (options.onAccountSwitch) {
    state.onAccountSwitch = options.onAccountSwitch;
  }
  if (state.unsubscribeCache) {
    return state.unsubscribeCache;
  }

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') {
      state.fetchGenerations.delete(event.query);
      return;
    }

    if (event.type !== 'updated') return;

    if (event.action.type === 'fetch') {
      state.fetchGenerations.set(event.query, state.generation);
      return;
    }

    if (event.action.type === 'success') {
      if (isAuthProbeQueryKey(event.query.queryKey)) {
        const payload = event.query.state.data as MeResponse | undefined;
        syncAuthzUser(queryClient, payload?.user ?? null);
        return;
      }

      // 纵深防御：拦截未配置 behavior 或手动异步回写的失权响应
      if (isAdminQueryKey(event.query.queryKey) && !event.action.manual) {
        const startedGen = state.fetchGenerations.get(event.query);
        const startedBeforeCurrent = startedGen !== undefined && startedGen < state.generation;
        const unauthorizedNow =
          state.initialized && !canSnapshotAccessAdminQuery(state.snapshot, event.query.queryKey);
        const requirement = getAdminQueryAccessRequirement(event.query.queryKey);
        const revokedDuringFlight =
          startedGen !== undefined &&
          requirement !== null &&
          wasRequirementRevokedSince(state, requirement, startedGen);

        if (
          unauthorizedNow ||
          revokedDuringFlight ||
          (startedBeforeCurrent &&
            (state.pendingRevalidation ||
              (state.initialized &&
                !canSnapshotAccessAdminQuery(state.snapshot, event.query.queryKey))))
        ) {
          queryClient.removeQueries({ queryKey: event.query.queryKey, exact: true });
        }
      }
    }
  });

  state.unsubscribeCache = unsubscribe;
  return unsubscribe;
}

/**
 * 同步最新会话用户的授权快照，推进客户端单调授权代次并按变更类型执行细粒度失权清理：
 * - 仅撤 exports：保留所有仍有权访问的管理业务列表缓存，仅清 admin-exports*
 * - 局部模块撤权：精确取消并清除失权模块缓存，保留仍有权模块与个人工作台缓存
 * - 全部撤权 / 降级 / 停用：取消并清除全部管理与 DNS 缓存并刷新通知告警计数
 * - 换号：清理上一账号全部非公共缓存并重置外壳视角状态
 * - 重授 / 扩权：递增代次、不误清已有缓存，无需重新登录即可解锁管理视角与入口
 */
export function syncAuthzUser(
  queryClient: QueryClient,
  user: User | null | undefined,
  options: { clearNonPublicForAccountSwitch?: () => void } = {}
): AuthzSyncResult {
  const state = getOrCreateController(queryClient);
  const next = buildUserAuthzSnapshot(user);
  const prev = state.snapshot;

  if (!state.initialized) {
    state.initialized = true;
    state.snapshot = next;
    state.pendingRevalidation = false;
    state.generation += 1;
    emitState(state);
    return {
      classification: 'initial',
      generation: state.generation,
      evictedRoots: [],
      preservedAdminRoots: [],
    };
  }

  const sameSnapshot = prev?.signature === next?.signature;
  if (sameSnapshot && !state.pendingRevalidation) {
    return {
      classification: 'unchanged',
      generation: state.generation,
      evictedRoots: [],
      preservedAdminRoots: [],
    };
  }

  state.pendingRevalidation = false;
  state.snapshot = next;
  state.generation += 1;

  // 1. 登出 / 匿名态
  if (prev !== null && next === null) {
    state.allRevokedAtGen = state.generation;
    clearPendingGetRequests();
    const { evictedRoots, preservedAdminRoots } = cancelAndRemoveQueries(queryClient, (query) =>
      isAdminQueryKey(query.queryKey)
    );
    emitState(state);
    return {
      classification: 'signed-out',
      generation: state.generation,
      evictedRoots,
      preservedAdminRoots,
    };
  }

  // 2. 换号（不同 userId）
  if (prev !== null && next !== null && prev.userId !== next.userId) {
    state.allRevokedAtGen = state.generation;
    clearPendingGetRequests();
    const { evictedRoots } = cancelAndRemoveQueries(queryClient, (query) =>
      isAdminQueryKey(query.queryKey)
    );
    if (options.clearNonPublicForAccountSwitch) {
      options.clearNonPublicForAccountSwitch();
    } else if (state.onAccountSwitch) {
      state.onAccountSwitch();
    }
    emitState(state);
    return {
      classification: 'account-switched',
      generation: state.generation,
      evictedRoots,
      preservedAdminRoots: [],
    };
  }

  // 3. 首次从匿名态登录进入已登录态
  if (prev === null && next !== null) {
    emitState(state);
    return {
      classification: next.hasAdminAccess ? 'granted' : 'initial',
      generation: state.generation,
      evictedRoots: [],
      preservedAdminRoots: [],
    };
  }

  // 至此 prev 与 next 为同一 userId
  const prevUser = prev!;
  const nextUser = next!;

  // 4. 全撤 / 降级为普通用户 / 账号停用
  if (!nextUser.hasAdminAccess) {
    const hadAdminBefore = prevUser.hasAdminAccess || prevUser.role === 'admin' || prevUser.isRoot;
    if (hadAdminBefore) {
      state.allRevokedAtGen = state.generation;
      clearPendingGetRequests();
      const { evictedRoots, preservedAdminRoots } = cancelAndRemoveQueries(queryClient, (query) =>
        isAdminQueryKey(query.queryKey)
      );
      // 同步清理并刷新告警列表、未读计数与仪表盘告警卡片，避免残留管理级全局告警
      invalidateNotificationCaches(queryClient, true);
      emitState(state);
      return {
        classification: 'full-revocation',
        generation: state.generation,
        evictedRoots,
        preservedAdminRoots,
      };
    }
    emitState(state);
    return {
      classification: 'revision-only',
      generation: state.generation,
      evictedRoots: [],
      preservedAdminRoots: [],
    };
  }

  // 5. 同会话首次获得管理权或被撤权后重授管理权
  if (!prevUser.hasAdminAccess && nextUser.hasAdminAccess) {
    invalidateNotificationCaches(queryClient, false);
    emitState(state);
    return {
      classification: 'granted',
      generation: state.generation,
      evictedRoots: [],
      preservedAdminRoots: [],
    };
  }

  // 6. 仍是有效管理员：区分「仅撤 exports」「局部模块撤权」「扩权」「修订号变更」
  const revokedPermissions = prevUser.permissions.filter(
    (perm) => !nextUser.permissions.includes(perm)
  );
  const lostRoot = prevUser.isRoot && !nextUser.isRoot;
  const exportsOnlyRevoked =
    !lostRoot && revokedPermissions.length === 1 && revokedPermissions[0] === 'exports';
  const hasPermissionRevocation = lostRoot || revokedPermissions.length > 0;

  if (lostRoot) {
    state.revokedAtGen.set('root', state.generation);
  }
  for (const perm of revokedPermissions) {
    state.revokedAtGen.set(`permission:${perm}`, state.generation);
  }
  if (hasPermissionRevocation) {
    // 聚合型管理任务（business-union，如 admin-tasks）与管理端导出记录（exports-union，如 admin-exports*）
    // 随任意管理权限撤销同步失效，避免局部业务模块撤权后旧缓存滞留或迟到响应回写
    state.revokedAtGen.set('business-union', state.generation);
    state.revokedAtGen.set('exports-union', state.generation);
    clearPendingGetRequests();
  }

  // 精确取消并清除新快照不再允许访问的管理查询（以及发生任意撤权时的 business-union / exports-union 聚合缓存）；
  // 仍有权的单一业务模块与个人工作台缓存完整保留
  const { evictedRoots, preservedAdminRoots } = cancelAndRemoveQueries(
    queryClient,
    (query) => {
      if (!isAdminQueryKey(query.queryKey)) return false;
      if (!canSnapshotAccessAdminQuery(nextUser, query.queryKey)) return true;
      if (hasPermissionRevocation) {
        const requirement = getAdminQueryAccessRequirement(query.queryKey);
        if (
          requirement?.kind === 'business-union' ||
          requirement?.kind === 'exports-union'
        ) {
          return true;
        }
      }
      return false;
    }
  );

  // 若反馈或域名告警相关权限被撤，同步清理仪表盘告警缓存并刷新通知计数，避免残留失权告警
  if (
    lostRoot ||
    revokedPermissions.includes('feedback') ||
    revokedPermissions.includes('domains')
  ) {
    invalidateNotificationCaches(queryClient, true);
  }

  let classification: AuthzChangeClassification;
  if (exportsOnlyRevoked) {
    classification = 'exports-only-revocation';
  } else if (hasPermissionRevocation) {
    classification = 'partial-revocation';
  } else if (nextUser.permissions.some((perm) => !prevUser.permissions.includes(perm)) || (!prevUser.isRoot && nextUser.isRoot)) {
    classification = 'granted';
  } else {
    classification = 'revision-only';
  }

  emitState(state);
  return {
    classification,
    generation: state.generation,
    evictedRoots,
    preservedAdminRoots,
  };
}

/**
 * 收到 `authz_changed` 事件时进入受控重核流程：
 * 1. 立即推进客户端授权代次并标记 pendingRevalidation，取消所有在途管理请求防止旧响应写回；
 * 2. 触发 `['me']` 重新核验，若存在活跃 `['me']` 观察者则等新快照落地后执行精确细粒度差量清理；
 * 3. 若无活跃 `['me']` 观察者或重查失败，按 fail-closed 立即清空全部管理与 DNS 缓存。
 */
export async function handleAuthzChangedNotification(queryClient: QueryClient): Promise<void> {
  const state = getOrCreateController(queryClient);
  state.generation += 1;
  state.pendingRevalidation = true;
  clearPendingGetRequests();

  // 立即取消所有非 idle 态（含 fetching 与 paused）管理查询，阻止旧代次迟到响应在 /api/auth/me 返回前写入缓存
  void queryClient.cancelQueries({
    predicate: (query) =>
      isAdminQueryKey(query.queryKey) && query.state.fetchStatus !== 'idle',
  });
  emitState(state);

  const meQuery = queryClient.getQueryCache().find({ queryKey: ['me'], exact: true });
  const hasActiveMeObserver = Boolean(
    meQuery && meQuery.getObserversCount() > 0 && meQuery.options.queryFn
  );

  if (!hasActiveMeObserver) {
    // 无活跃 ['me'] 订阅者（例如独立组件上下文）：保守 fail-closed 清全部管理缓存并失效 ['me']
    state.allRevokedAtGen = state.generation;
    cancelAndRemoveQueries(queryClient, (query) => isAdminQueryKey(query.queryKey));
    state.pendingRevalidation = false;
    emitState(state);
    void queryClient.invalidateQueries({ queryKey: ['me'] });
    return;
  }

  try {
    await queryClient.invalidateQueries({ queryKey: ['me'] });
  } catch {
    // 交由下方 fail-closed 兜底检查处理
  }

  const refreshedMe = queryClient.getQueryCache().find({ queryKey: ['me'], exact: true });
  if (state.pendingRevalidation || refreshedMe?.state.status === 'error') {
    state.allRevokedAtGen = state.generation;
    cancelAndRemoveQueries(queryClient, (query) => isAdminQueryKey(query.queryKey));
    state.pendingRevalidation = false;
    emitState(state);
  }
}

/** 取消并移除全部管理与 DNS 缓存（用于登出、会话过期与 fail-closed 回退）。 */
export function evictAllAdminQueries(queryClient: QueryClient): void {
  const state = getOrCreateController(queryClient);
  state.generation += 1;
  state.allRevokedAtGen = state.generation;
  clearPendingGetRequests();
  cancelAndRemoveQueries(queryClient, (query) => isAdminQueryKey(query.queryKey));
  emitState(state);
}

/** 获取指定 QueryClient 当前客户端授权代次（单调递增）。 */
export function getAuthzGeneration(queryClient: QueryClient): number {
  return getOrCreateController(queryClient).generation;
}

/** 获取指定 QueryClient 当前授权状态只读快照（兼容 useSyncExternalStore）。 */
export function getAuthzStateSnapshot(queryClient: QueryClient): AuthzStateSnapshot {
  return getOrCreateController(queryClient).publicView;
}

/** 订阅指定 QueryClient 的授权代次变更。 */
export function subscribeAuthzGeneration(
  queryClient: QueryClient,
  listener: () => void
): () => void {
  const state = getOrCreateController(queryClient);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/** 校验发起异步操作时捕获的授权代次是否仍为当前有效代次。 */
export function isAuthzGenerationCurrent(
  queryClient: QueryClient,
  expectedGeneration: number
): boolean {
  const state = getOrCreateController(queryClient);
  return !state.pendingRevalidation && state.generation === expectedGeneration;
}

/**
 * 代次受控的手动缓存写入：若当前代次已前进、处于待重核态、或新快照不再允许访问该管理查询，
 * 则静默丢弃迟到回填并返回 false。
 */
export function guardedSetAdminQueryData<T>(
  queryClient: QueryClient,
  expectedGeneration: number,
  queryKey: readonly unknown[],
  updater: Updater<T | undefined, T | undefined>
): boolean {
  const state = getOrCreateController(queryClient);
  if (state.pendingRevalidation || state.generation !== expectedGeneration) {
    return false;
  }
  if (
    isAdminQueryKey(queryKey) &&
    state.initialized &&
    !canSnapshotAccessAdminQuery(state.snapshot, queryKey)
  ) {
    return false;
  }
  queryClient.setQueryData<T>(queryKey, updater);
  return true;
}

/** 登出或会话过期时推进代次并重置快照。 */
export function resetAuthzSession(queryClient: QueryClient): void {
  const state = getOrCreateController(queryClient);
  state.generation += 1;
  state.allRevokedAtGen = state.generation;
  state.pendingRevalidation = false;
  state.snapshot = null;
  state.initialized = true;
  emitState(state);
}
