import type { User } from '../api';
import { isSiteRoot, type BusinessAdminPermission } from '../features/admin/permissions';
import type { MailPlaneNavFlags } from '../components/layout/navArchitecture';
import type { Page } from '../store';

/**
 * 后台路由业务权限键集合（直接复用 T03 BusinessAdminPermission，排除仅导出 exports）。
 * 客户端仅用于入口守卫与界面显隐，所有敏感操作仍以服务端鉴权为准。
 */
export type RouteAdminPermission = BusinessAdminPermission;

/** 具备业务可见性的后台权限集合（不含仅导出 exports，确保仅导出权不产生空白入口）。 */
export const BUSINESS_ADMIN_PERMISSIONS: readonly RouteAdminPermission[] = [
  'overview',
  'supply',
  'inventory',
  'domains',
  'dns',
  'donations',
  'users',
  'plans',
  'orders',
  'transactions',
  'codes',
  'feedback',
  'announcements',
  'shares',
  'webhooks',
  'audit',
];

/**
 * 现行 34 个控制台 Page ID 到目标标准路径的唯一映射（15 个人 + 19 管理）。
 * 对应 target-routes.md 第二、三节。
 */
export const PAGE_TO_STANDARD_PATH: Record<Page, string> = {
  // 个人工作台（15 个既有 Page ID）
  dashboard: '/app/dashboard',
  inbox: '/app/inbox',
  'advanced-mailboxes': '/app/advanced-mailboxes',
  'batch-review': '/app/batch-review',
  'domain-management': '/app/domains',
  'external-accounts': '/app/external-accounts',
  'share-links': '/app/share-links',
  pricing: '/app/pricing',
  billing: '/app/billing',
  redeem: '/app/redeem',
  'api-keys': '/app/api-keys',
  'api-docs': '/app/api-debug',
  webhooks: '/app/webhooks',
  'extractor-rules': '/app/extractor-rules',
  feedback: '/app/feedback',

  // 管理后台（19 个既有 Page ID）
  'admin-overview': '/admin/overview',
  'admin-mail-planes': '/admin/mail/channels',
  'admin-remote-pools': '/admin/mail/inventory',
  'admin-site-domains': '/admin/domains/pool',
  'admin-domains': '/admin/domains/health',
  'admin-dns': '/admin/domains/inspections',
  'dns-providers': '/admin/dns-providers',
  'admin-domain-rewards': '/admin/domain-rewards/ledger',
  users: '/admin/users',
  'admin-quota-alerts': '/admin/quota-alerts',
  'admin-plans': '/admin/billing/plans',
  'admin-orders': '/admin/billing/orders',
  'admin-cdk': '/admin/billing/cdks',
  'admin-feedback': '/admin/feedback',
  announcements: '/admin/announcements',
  'admin-share-links': '/admin/share-links',
  'admin-webhooks': '/admin/webhooks',
  'admin-audit': '/admin/audit',
  'admin-oauth': '/admin/settings/oauth',
};

/** 7 个固定旧控制台别名（target-routes.md 第五节）。 */
export const LEGACY_CONSOLE_ALIASES: Record<string, { page: Page; path: string }> = {
  'domain-settings': { page: 'domain-management', path: '/app/domains' },
  domains: { page: 'domain-management', path: '/app/domains' },
  'gmail-mailboxes': { page: 'advanced-mailboxes', path: '/app/advanced-mailboxes' },
  'outlook-mailboxes': { page: 'advanced-mailboxes', path: '/app/advanced-mailboxes' },
  'remote-connections': { page: 'advanced-mailboxes', path: '/app/advanced-mailboxes' },
  orders: { page: 'billing', path: '/app/billing' },
  admin: { page: 'admin-overview', path: '/admin/overview' },
};

/** 8 个区分大小写的旧 `#/admin?tab=` 别名（target-routes.md 第五节）。 */
export const LEGACY_ADMIN_TAB_ALIASES: Record<string, { page: Page; path: string }> = {
  dns: { page: 'admin-dns', path: '/admin/domains/inspections' },
  domainHealth: { page: 'admin-domains', path: '/admin/domains/health' },
  quotaAlerts: { page: 'admin-quota-alerts', path: '/admin/quota-alerts' },
  plans: { page: 'admin-plans', path: '/admin/billing/plans' },
  orders: { page: 'admin-orders', path: '/admin/billing/orders' },
  shareLinks: { page: 'admin-share-links', path: '/admin/share-links' },
  webhooks: { page: 'admin-webhooks', path: '/admin/webhooks' },
  audit: { page: 'admin-audit', path: '/admin/audit' },
};

/** 全部 63 个标准路径模板清单（用于清点校验与回归测试）。 */
export const TARGET_STANDARD_ROUTE_TEMPLATES = [
  // P01-P13 (13)
  '/',
  '/pricing',
  '/docs',
  '/faq',
  '/blog',
  '/blog/$slug',
  '/stats',
  '/terms',
  '/privacy',
  '/login',
  '/register',
  '/install',
  '/share/$token',
  // W01-W18 (18)
  '/app/dashboard',
  '/app/tasks',
  '/app/inbox',
  '/app/advanced-mailboxes',
  '/app/batch-review',
  '/app/domains',
  '/app/donations',
  '/app/external-accounts',
  '/app/share-links',
  '/app/pricing',
  '/app/billing',
  '/app/redeem',
  '/app/api-keys',
  '/app/api-debug',
  '/app/webhooks',
  '/app/extractor-rules',
  '/app/account',
  '/app/feedback',
  // A01-A28 (28)
  '/admin/overview',
  '/admin/tasks',
  '/admin/mail/channels',
  '/admin/mail/inventory',
  '/admin/domains/pool',
  '/admin/domains/health',
  '/admin/domains/inspections',
  '/admin/domains/inspections/settings',
  '/admin/dns-providers',
  '/admin/domain-rewards/ledger',
  '/admin/domain-rewards/settings',
  '/admin/users',
  '/admin/quota-alerts',
  '/admin/billing/plans',
  '/admin/billing/orders',
  '/admin/billing/transactions',
  '/admin/billing/cdks',
  '/admin/billing/rules',
  '/admin/billing/payments',
  '/admin/feedback',
  '/admin/announcements',
  '/admin/share-links',
  '/admin/webhooks',
  '/admin/audit',
  '/admin/settings/registration',
  '/admin/settings/oauth',
  '/admin/settings/security',
  '/admin/settings/policies',
  // D01-D04 (4)
  '/app/batch-review/new',
  '/app/batch-review/$taskId',
  '/admin/dns-providers/$accountId',
  '/admin/dns-providers/$accountId/zones/$zoneRef/records',
] as const;

export const REDIRECTOR_PATHS = ['/app', '/admin'] as const;

const STANDARD_PATH_TO_PAGE = new Map<string, Page>(
  (Object.entries(PAGE_TO_STANDARD_PATH) as Array<[Page, string]>).map(([page, path]) => [path, page])
);

const STATIC_PUBLIC_PATHS = new Set<string>([
  '/',
  '/pricing',
  '/docs',
  '/faq',
  '/blog',
  '/stats',
  '/terms',
  '/privacy',
  '/login',
  '/register',
  '/install',
]);

const STATIC_WORKSPACE_PATHS = new Set<string>([
  '/app',
  '/app/dashboard',
  '/app/tasks',
  '/app/inbox',
  '/app/advanced-mailboxes',
  '/app/batch-review',
  '/app/batch-review/new',
  '/app/domains',
  '/app/donations',
  '/app/external-accounts',
  '/app/share-links',
  '/app/pricing',
  '/app/billing',
  '/app/redeem',
  '/app/api-keys',
  '/app/api-debug',
  '/app/webhooks',
  '/app/extractor-rules',
  '/app/account',
  '/app/feedback',
]);

export type AdminRouteAccessRule =
  | { kind: 'permission'; permission: RouteAdminPermission }
  | { kind: 'root' }
  | { kind: 'business-union' };

export const ADMIN_ROUTE_ACCESS_RULES: Record<string, AdminRouteAccessRule> = {
  '/admin/overview': { kind: 'permission', permission: 'overview' },
  '/admin/tasks': { kind: 'business-union' },
  '/admin/mail/channels': { kind: 'permission', permission: 'supply' },
  '/admin/mail/inventory': { kind: 'permission', permission: 'inventory' },
  '/admin/domains/pool': { kind: 'permission', permission: 'domains' },
  '/admin/domains/health': { kind: 'permission', permission: 'domains' },
  '/admin/domains/inspections': { kind: 'permission', permission: 'domains' },
  '/admin/domains/inspections/settings': { kind: 'permission', permission: 'domains' },
  '/admin/dns-providers': { kind: 'permission', permission: 'dns' },
  '/admin/domain-rewards/ledger': { kind: 'permission', permission: 'donations' },
  '/admin/domain-rewards/settings': { kind: 'permission', permission: 'donations' },
  '/admin/users': { kind: 'permission', permission: 'users' },
  '/admin/quota-alerts': { kind: 'permission', permission: 'overview' },
  '/admin/billing/plans': { kind: 'permission', permission: 'plans' },
  '/admin/billing/orders': { kind: 'permission', permission: 'orders' },
  '/admin/billing/transactions': { kind: 'permission', permission: 'transactions' },
  '/admin/billing/cdks': { kind: 'permission', permission: 'codes' },
  '/admin/billing/rules': { kind: 'root' },
  '/admin/billing/payments': { kind: 'root' },
  '/admin/feedback': { kind: 'permission', permission: 'feedback' },
  '/admin/announcements': { kind: 'permission', permission: 'announcements' },
  '/admin/share-links': { kind: 'permission', permission: 'shares' },
  '/admin/webhooks': { kind: 'permission', permission: 'webhooks' },
  '/admin/audit': { kind: 'permission', permission: 'audit' },
  '/admin/settings/registration': { kind: 'root' },
  '/admin/settings/oauth': { kind: 'root' },
  '/admin/settings/security': { kind: 'root' },
  '/admin/settings/policies': { kind: 'root' },
};

/**
 * 无目标 `/admin` 跳转器的首个有权入口顺序（按 target-routes.md 第三节顺序，
 * 排除 A02 避免空任务页抢占首个入口）。
 * 已交付入口优先；仅在没有任何已交付管理入口时，才回落到 sole-entry 未交付页（如仅 transactions 权限的 A16）。
 */
const ADMIN_LANDING_ORDER: ReadonlyArray<{
  path: string;
  page: Page;
  rule: AdminRouteAccessRule;
  delivered: boolean;
}> = [
  { path: '/admin/overview', page: 'admin-overview', rule: { kind: 'permission', permission: 'overview' }, delivered: true },
  { path: '/admin/mail/channels', page: 'admin-mail-planes', rule: { kind: 'permission', permission: 'supply' }, delivered: true },
  { path: '/admin/mail/inventory', page: 'admin-remote-pools', rule: { kind: 'permission', permission: 'inventory' }, delivered: true },
  { path: '/admin/domains/pool', page: 'admin-site-domains', rule: { kind: 'permission', permission: 'domains' }, delivered: true },
  { path: '/admin/dns-providers', page: 'dns-providers', rule: { kind: 'permission', permission: 'dns' }, delivered: true },
  { path: '/admin/domain-rewards/ledger', page: 'admin-domain-rewards', rule: { kind: 'permission', permission: 'donations' }, delivered: true },
  { path: '/admin/users', page: 'users', rule: { kind: 'permission', permission: 'users' }, delivered: true },
  { path: '/admin/quota-alerts', page: 'admin-quota-alerts', rule: { kind: 'permission', permission: 'overview' }, delivered: true },
  { path: '/admin/billing/plans', page: 'admin-plans', rule: { kind: 'permission', permission: 'plans' }, delivered: true },
  { path: '/admin/billing/orders', page: 'admin-orders', rule: { kind: 'permission', permission: 'orders' }, delivered: true },
  { path: '/admin/billing/transactions', page: 'admin-orders', rule: { kind: 'permission', permission: 'transactions' }, delivered: true },
  { path: '/admin/billing/cdks', page: 'admin-cdk', rule: { kind: 'permission', permission: 'codes' }, delivered: true },
  { path: '/admin/billing/rules', page: 'admin-orders', rule: { kind: 'root' }, delivered: true },
  { path: '/admin/billing/payments', page: 'admin-orders', rule: { kind: 'root' }, delivered: true },
  { path: '/admin/feedback', page: 'admin-feedback', rule: { kind: 'permission', permission: 'feedback' }, delivered: true },
  { path: '/admin/announcements', page: 'announcements', rule: { kind: 'permission', permission: 'announcements' }, delivered: true },
  { path: '/admin/share-links', page: 'admin-share-links', rule: { kind: 'permission', permission: 'shares' }, delivered: true },
  { path: '/admin/webhooks', page: 'admin-webhooks', rule: { kind: 'permission', permission: 'webhooks' }, delivered: true },
  { path: '/admin/audit', page: 'admin-audit', rule: { kind: 'permission', permission: 'audit' }, delivered: true },
  { path: '/admin/settings/registration', page: 'admin-oauth', rule: { kind: 'root' }, delivered: true },
  { path: '/admin/settings/oauth', page: 'admin-oauth', rule: { kind: 'root' }, delivered: true },
  { path: '/admin/settings/security', page: 'admin-oauth', rule: { kind: 'root' }, delivered: true },
  { path: '/admin/settings/policies', page: 'admin-oauth', rule: { kind: 'root' }, delivered: true },
];

/** 已交付的个人工作台主页面路径集合（不含未交付过渡页与对象子页，供 /app 跳转器与视角记忆校验）。 */
const DELIVERED_WORKSPACE_MAIN_PATHS = new Set<string>([
  '/app/dashboard',
  '/app/tasks',
  '/app/inbox',
  '/app/advanced-mailboxes',
  '/app/batch-review',
  '/app/domains',
  '/app/donations',
  '/app/external-accounts',
  '/app/share-links',
  '/app/pricing',
  '/app/billing',
  '/app/redeem',
  '/app/api-keys',
  '/app/api-debug',
  '/app/webhooks',
  '/app/extractor-rules',
  '/app/feedback',
  '/app/account',
]);

/** 归一化 pathname：移除尾斜杠（根 `/` 除外）。 */
export function normalizePathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (!trimmed || trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '') || '/';
}

/** 仅接受合法正整数路径参数（D02 taskId、D03/D04 accountId）。 */
export function isValidPositiveIntParam(raw: string): boolean {
  if (!/^[1-9]\d*$/.test(raw)) return false;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0;
}

export type ParamValidationOptions = {
  /** 调用方传入的参数已由路由器（如 TanStack Router `Route.useParams()`）完成单次解码，禁止二次 `decodeURIComponent`。 */
  alreadyDecoded?: boolean;
};

/**
 * 校验 D04 单段安全 zoneRef：
 * - raw 模式下要求单次解码成功；`alreadyDecoded: true` 时直接校验已解码值，避免含字面 `%` 的合法参数二次解码抛错
 * - 非空、不含路径分隔符或相对段、不含控制字符或空白
 * - 不携带凭据样式前缀
 */
export function isValidZoneRefParam(
  raw: string,
  options: ParamValidationOptions = {}
): boolean {
  if (!raw || raw.length > 255) return false;
  let decoded = raw;
  if (!options.alreadyDecoded) {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return false;
    }
  }
  if (!decoded || decoded.length > 255) return false;
  if (decoded === '.' || decoded === '..' || decoded.includes('..')) return false;
  if (/[\\/\s]/.test(decoded)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return false;
  if (/(?:^|[?&])(?:key|token|secret|password|api_key)=/i.test(decoded)) return false;
  return true;
}

/** 校验单段路径参数（如 blog slug、share token）。 */
export function isValidSingleSegmentParam(
  raw: string,
  options: ParamValidationOptions = {}
): boolean {
  if (!raw || raw.length > 255) return false;
  let decoded = raw;
  if (!options.alreadyDecoded) {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return false;
    }
  }
  if (
    !decoded ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('..') ||
    decoded.includes('/') ||
    decoded.includes('\\')
  ) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(decoded);
}

/** 将现行 Page ID 转为标准路径。 */
export function pageToStandardPath(page: Page): string {
  return PAGE_TO_STANDARD_PATH[page] ?? '/app/dashboard';
}

/**
 * 将标准路径反查为控制台兼容 Page ID（供 Sidebar/Topbar/store 投影使用）。
 * 对于对象子页或过渡新路径，回落到最相近的既有控制台页标识或 null。
 */
export function standardPathToPage(pathname: string): Page | null {
  const normalized = normalizePathname(pathname);
  const exact = STANDARD_PATH_TO_PAGE.get(normalized);
  if (exact) return exact;

  // 对象子页映射到所属工作台主页面标识
  if (normalized === '/app/batch-review/new' || /^\/app\/batch-review\/[^/]+$/.test(normalized)) {
    return 'batch-review';
  }
  if (
    /^\/admin\/dns-providers\/[^/]+$/.test(normalized) ||
    /^\/admin\/dns-providers\/[^/]+\/zones\/[^/]+\/records$/.test(normalized)
  ) {
    return 'dns-providers';
  }
  // 新拆分的二级叶子映射回过渡期的父/关联页面标识，便于外壳面包屑与视角判定
  if (normalized === '/admin/domains/inspections/settings') return 'admin-dns';
  if (normalized === '/admin/domain-rewards/settings') return 'admin-domain-rewards';
  if (
    normalized === '/admin/settings/registration' ||
    normalized === '/admin/settings/security' ||
    normalized === '/admin/settings/policies'
  ) {
    return 'admin-oauth';
  }
  if (normalized === '/admin/billing/transactions' || normalized === '/admin/billing/rules' || normalized === '/admin/billing/payments') {
    return 'admin-orders';
  }
  if (normalized === '/admin/tasks') return 'admin-overview';
  if (normalized === '/app/donations') return 'domain-management';
  if (normalized === '/app/tasks' || normalized === '/app/account') return 'dashboard';

  return null;
}

/** 判断标准路径是否属于 63 个标准模板或 2 个跳转器之一（严格校验动态参数）。 */
export function isKnownStandardPathname(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  if (STATIC_PUBLIC_PATHS.has(normalized)) return true;
  if (STATIC_WORKSPACE_PATHS.has(normalized)) return true;
  if (normalized === '/admin' || normalized in ADMIN_ROUTE_ACCESS_RULES) return true;

  const blogMatch = normalized.match(/^\/blog\/([^/]+)$/);
  if (blogMatch) return isValidSingleSegmentParam(blogMatch[1]);

  const shareMatch = normalized.match(/^\/share\/([^/]+)$/);
  if (shareMatch) return isValidSingleSegmentParam(shareMatch[1]);

  const batchTaskMatch = normalized.match(/^\/app\/batch-review\/([^/]+)$/);
  if (batchTaskMatch) {
    return batchTaskMatch[1] === 'new' || isValidPositiveIntParam(batchTaskMatch[1]);
  }

  const dnsAccountMatch = normalized.match(/^\/admin\/dns-providers\/([^/]+)$/);
  if (dnsAccountMatch) return isValidPositiveIntParam(dnsAccountMatch[1]);

  const dnsRecordsMatch = normalized.match(/^\/admin\/dns-providers\/([^/]+)\/zones\/([^/]+)\/records$/);
  if (dnsRecordsMatch) {
    return isValidPositiveIntParam(dnsRecordsMatch[1]) && isValidZoneRefParam(dnsRecordsMatch[2]);
  }

  return false;
}

/** 判断标准路径是否属于受保护的工作台或管理后台区域。 */
export function isProtectedStandardPathname(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return (
    normalized === '/app' ||
    normalized.startsWith('/app/') ||
    normalized === '/admin' ||
    normalized.startsWith('/admin/')
  );
}

/** 判断标准路径是否属于管理后台区域。 */
export function isAdminStandardPathname(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return normalized === '/admin' || normalized.startsWith('/admin/');
}

/** 判断管理员是否拥有某项路由权限。 */
export function hasRouteAdminPermission(
  user: User | null | undefined,
  permission: RouteAdminPermission
): boolean {
  if (!user || !user.enabled || user.role !== 'admin') return false;
  if (isSiteRoot(user)) return true;
  return Array.isArray(user.admin_permissions) && user.admin_permissions.includes(permission);
}

/** 判断用户是否满足指定管理路由访问规则。 */
export function satisfiesAdminRule(user: User | null | undefined, rule: AdminRouteAccessRule): boolean {
  if (!user || !user.enabled || user.role !== 'admin') return false;
  if (isSiteRoot(user)) return true;
  if (rule.kind === 'root') return false;
  if (rule.kind === 'business-union') {
    return BUSINESS_ADMIN_PERMISSIONS.some((perm) => hasRouteAdminPermission(user, perm));
  }
  return hasRouteAdminPermission(user, rule.permission);
}

/** 查找某个标准管理路径对应的授权规则（支持 D03/D04 对象子页）。 */
export function getAdminRouteAccessRule(pathname: string): AdminRouteAccessRule | null {
  const normalized = normalizePathname(pathname);
  if (normalized in ADMIN_ROUTE_ACCESS_RULES) {
    return ADMIN_ROUTE_ACCESS_RULES[normalized];
  }
  if (
    /^\/admin\/dns-providers\/[^/]+$/.test(normalized) ||
    /^\/admin\/dns-providers\/[^/]+\/zones\/[^/]+\/records$/.test(normalized)
  ) {
    return { kind: 'permission', permission: 'dns' };
  }
  return null;
}

/** 判断用户是否具备至少一项已交付的管理后台业务入口访问权。 */
export function hasDeliveredAdminAccess(user: User | null | undefined): boolean {
  if (!user || !user.enabled || user.role !== 'admin') return false;
  return ADMIN_LANDING_ORDER.some((item) => item.delivered && satisfiesAdminRule(user, item.rule));
}

/** 判断用户是否具备至少一项管理后台业务入口访问权（无管理权或仅 exports 均返回 false）。 */
export function hasAnyAdminAccess(user: User | null | undefined): boolean {
  return firstPermittedAdminPath(user) !== null;
}

/**
 * 返回用户在管理后台中的首个有权入口标准路径；无权则返回 null。
 * 优先返回首个已交付入口；仅当管理员没有任何已交付入口（如仅授予 transactions 权限）时，
 * 才回落至 sole-entry 未交付入口（如 `/admin/billing/transactions`），避免空白死胡同。
 */
export function firstPermittedAdminPath(user: User | null | undefined): string | null {
  if (!user || !user.enabled || user.role !== 'admin') return null;
  for (const item of ADMIN_LANDING_ORDER) {
    if (item.delivered && satisfiesAdminRule(user, item.rule)) return item.path;
  }
  for (const item of ADMIN_LANDING_ORDER) {
    if (!item.delivered && satisfiesAdminRule(user, item.rule)) return item.path;
  }
  return null;
}

/** 返回用户是否可访问指定标准管理路径（严格按 target-routes.md 授权矩阵，不再沿用旧库存页的 supply 例外）。 */
export function canAccessAdminPath(user: User | null | undefined, pathname: string): boolean {
  const rule = getAdminRouteAccessRule(pathname);
  if (!rule) return false;
  return satisfiesAdminRule(user, rule);
}

/**
 * 检测 target-routes.md §5.7 特殊场景：
 * 访问 `/admin/mail/inventory` 且管理员仅有 `supply` 权限、无 `inventory` 权限。
 */
export function isInventoryDeniedWithSupplyOnly(
  user: User | null | undefined,
  pathname: string
): boolean {
  if (normalizePathname(pathname) !== '/admin/mail/inventory') return false;
  if (!user || !user.enabled || user.role !== 'admin' || isSiteRoot(user)) return false;
  return hasRouteAdminPermission(user, 'supply') && !hasRouteAdminPermission(user, 'inventory');
}

/** 判断路径是否为已交付的个人工作台主页面（不含对象子页与未交付过渡页）。 */
export function isDeliveredWorkspaceMainPath(pathname: string): boolean {
  return DELIVERED_WORKSPACE_MAIN_PATHS.has(normalizePathname(pathname));
}

/**
 * 解析 `/app` 无目标跳转器与工作台视角切换的落点：
 * 兼容 Page ID 与标准路径输入，优先上次仍可访问且已交付的个人主页面，否则 `/app/dashboard`。
 */
export function resolveWorkspaceLandingPath(
  lastWorkspaceTarget: Page | string | null | undefined,
  planes: MailPlaneNavFlags = {}
): string {
  if (!lastWorkspaceTarget) return '/app/dashboard';
  const rawPath = lastWorkspaceTarget.startsWith('/')
    ? normalizePathname(lastWorkspaceTarget)
    : pageToStandardPath(lastWorkspaceTarget as Page);
  if (!DELIVERED_WORKSPACE_MAIN_PATHS.has(rawPath)) return '/app/dashboard';
  if (rawPath === '/app/inbox' && planes.domainEnabled === false) return '/app/dashboard';
  if (rawPath === '/app/advanced-mailboxes' && planes.advancedEnabled === false) return '/app/dashboard';
  return rawPath;
}
