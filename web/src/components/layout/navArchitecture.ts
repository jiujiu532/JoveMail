import {
  ArrowLeftRight,
  BookOpen,
  ClipboardList,
  CreditCard,
  Gift,
  Globe2,
  HeartHandshake,
  Inbox,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  Lock,
  LogIn,
  Mail,
  Megaphone,
  MessageSquare,
  Network,
  ReceiptText,
  ScanSearch,
  Settings,
  Share2,
  Shield,
  ShieldCheck,
  Sliders,
  SlidersHorizontal,
  Ticket,
  Unplug,
  UserCircle2,
  UserCog,
  UserPlus,
  Wallet,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import type { User } from '../../api';
import type { AdminPageId, ConsoleMode } from '../../features/admin/pageIds';
import { getAdminSection } from '../../features/admin/sectionRegistry';
import {
  ADMIN_ROUTE_ACCESS_RULES,
  canAccessAdminPath,
  firstPermittedAdminPath,
  hasAnyAdminAccess,
  hasDeliveredAdminAccess,
  isAdminStandardPathname,
  normalizePathname,
  pageToStandardPath,
  standardPathToPage,
  type AdminRouteAccessRule,
} from '../../lib/routeCatalog';
import type zhCN from '../../locales/zh-CN';
import type { Page } from '../../store';
import { pageTitle, routeTitle } from './navGroups';

export { isAdminConsolePage, modeOfPage, type ConsoleMode } from '../../features/admin/pageIds';

export type WorkspaceGroupId =
  | 'overview'
  | 'mailWorkspaces'
  | 'assets'
  | 'billing'
  | 'developer'
  | 'support';

export type AdminHubId =
  | 'adminSupply'
  | 'adminDomainsDns'
  | 'adminDomainRewards'
  | 'adminUsersQuota'
  | 'adminCommerce'
  | 'adminCommunication'
  | 'adminGovernance'
  | 'adminSiteSettings';

export type MailPlaneNavFlags = {
  domainEnabled?: boolean;
  advancedEnabled?: boolean;
};

export type WorkspaceNavEntry = {
  code: string;
  path: string;
  page: Page | null;
  group: WorkspaceGroupId;
  icon: LucideIcon;
  delivered: boolean;
  gate?: keyof MailPlaneNavFlags;
  footer?: boolean;
};

export type AdminNavLeafEntry = {
  code: string;
  path: string;
  page: Page | null;
  icon: LucideIcon;
  delivered: boolean;
  /** 仅当管理员没有任何已交付管理入口时作为唯一入口展示（A16 transactions）。 */
  soleEntryFallback?: boolean;
  hubId: AdminHubId | null;
  /** 复用 routeCatalog.ts 的唯一权限声明，绝不维护双份冲突规则。 */
  accessRule: AdminRouteAccessRule;
};

export type AdminNavEntry =
  | {
      kind: 'standalone';
      id: string;
      item: AdminNavLeafEntry;
    }
  | {
      kind: 'hub';
      id: AdminHubId;
      icon: LucideIcon;
      tabs: readonly [AdminNavLeafEntry, ...AdminNavLeafEntry[]];
    };

export type NavItem = {
  /** 规范标准路径（唯一导航身份，驱动高亮、跳转与面包屑）。 */
  path: string;
  /** 兼容既有 Page ID 投影。 */
  page: Page;
  label: string;
  icon: LucideIcon;
  code?: string;
};

export type NavHub = {
  id: AdminHubId;
  label: string;
  icon: LucideIcon;
  tabs: NavItem[];
};

export type BreadcrumbSegment = {
  label: string;
  path?: string;
  page?: Page;
  kind: 'root' | 'group' | 'hub' | 'parent' | 'current';
};

type LocaleText = typeof zhCN;
type NavSections = {
  mainGroups: { id: string; title: string; items: NavItem[] }[];
  footerItems: NavItem[];
};

const WORKSPACE_MAIN_GROUP_ORDER: readonly Exclude<WorkspaceGroupId, 'support'>[] = [
  'overview',
  'mailWorkspaces',
  'assets',
  'billing',
  'developer',
];

function adminSectionIcon(page: AdminPageId): LucideIcon {
  return getAdminSection(page)?.icon ?? Shield;
}

function adminRuleOf(path: string): AdminRouteAccessRule {
  const rule = ADMIN_ROUTE_ACCESS_RULES[path];
  if (!rule) {
    throw new Error(`Missing admin route access rule in routeCatalog.ts for ${path}`);
  }
  return rule;
}

/**
 * 个人工作台全量声明式导航目录（18 个主页面，6 个静态非路由分组，全部平铺）。
 * 对应 target-routes.md 第二节（W01–W18，系统与支持固定按 W18 意见反馈 → W17 账号设置排序）。
 */
export const WORKSPACE_NAV_CATALOG: readonly WorkspaceNavEntry[] = [
  // 1. 工作台 (2)
  { code: 'W01', path: '/app/dashboard', page: 'dashboard', group: 'overview', icon: LayoutDashboard, delivered: true },
  { code: 'W02', path: '/app/tasks', page: null, group: 'overview', icon: ClipboardList, delivered: false },

  // 2. 收件工作区 (3)
  { code: 'W03', path: '/app/inbox', page: 'inbox', group: 'mailWorkspaces', icon: Inbox, delivered: true, gate: 'domainEnabled' },
  { code: 'W04', path: '/app/advanced-mailboxes', page: 'advanced-mailboxes', group: 'mailWorkspaces', icon: Mail, delivered: true, gate: 'advancedEnabled' },
  { code: 'W05', path: '/app/batch-review', page: 'batch-review', group: 'mailWorkspaces', icon: ListChecks, delivered: true },

  // 3. 资产与连接 (4)
  { code: 'W06', path: '/app/domains', page: 'domain-management', group: 'assets', icon: Globe2, delivered: true },
  { code: 'W07', path: '/app/donations', page: null, group: 'assets', icon: HeartHandshake, delivered: false },
  { code: 'W08', path: '/app/external-accounts', page: 'external-accounts', group: 'assets', icon: Unplug, delivered: true },
  { code: 'W09', path: '/app/share-links', page: 'share-links', group: 'assets', icon: Share2, delivered: true },

  // 4. 套餐与账单 (3，平铺展示，不再折叠为 ConsoleHubHeader)
  { code: 'W10', path: '/app/pricing', page: 'pricing', group: 'billing', icon: Wallet, delivered: true },
  { code: 'W11', path: '/app/billing', page: 'billing', group: 'billing', icon: ReceiptText, delivered: true },
  { code: 'W12', path: '/app/redeem', page: 'redeem', group: 'billing', icon: Ticket, delivered: true },

  // 5. 开发集成 (4)
  { code: 'W13', path: '/app/api-keys', page: 'api-keys', group: 'developer', icon: KeyRound, delivered: true },
  { code: 'W14', path: '/app/api-debug', page: 'api-docs', group: 'developer', icon: BookOpen, delivered: true },
  { code: 'W15', path: '/app/webhooks', page: 'webhooks', group: 'developer', icon: Webhook, delivered: true },
  { code: 'W16', path: '/app/extractor-rules', page: 'extractor-rules', group: 'developer', icon: ScanSearch, delivered: true },

  // 6. 系统与支持 (2，固定顺序：意见反馈、账号设置)
  { code: 'W18', path: '/app/feedback', page: 'feedback', group: 'support', icon: MessageSquare, delivered: true, footer: true },
  { code: 'W17', path: '/app/account', page: null, group: 'support', icon: UserCircle2, delivered: false, footer: true },
] as const;

/**
 * 管理后台全量声明式导航目录（10 个侧栏入口、28 个主页面，按 target-routes.md 第三节精确顺序）。
 * 前两项为独立页面（A01、A02），后八项为中心（共 26 页）；每条路径的权限规则直接复用 routeCatalog.ts。
 */
export const ADMIN_NAV_CATALOG: readonly AdminNavEntry[] = [
  // 1. 独立：运营概览 (A01)
  {
    kind: 'standalone',
    id: 'adminOverview',
    item: {
      code: 'A01',
      path: '/admin/overview',
      page: 'admin-overview',
      icon: adminSectionIcon('admin-overview'),
      delivered: true,
      hubId: null,
      accessRule: adminRuleOf('/admin/overview'),
    },
  },
  // 2. 独立：任务中心 (A02)
  {
    kind: 'standalone',
    id: 'adminTasks',
    item: {
      code: 'A02',
      path: '/admin/tasks',
      page: null,
      icon: ClipboardList,
      delivered: false,
      hubId: null,
      accessRule: adminRuleOf('/admin/tasks'),
    },
  },
  // 3. 邮件供给 (2: A03, A04)
  {
    kind: 'hub',
    id: 'adminSupply',
    icon: Inbox,
    tabs: [
      {
        code: 'A03',
        path: '/admin/mail/channels',
        page: 'admin-mail-planes',
        icon: adminSectionIcon('admin-mail-planes'),
        delivered: true,
        hubId: 'adminSupply',
        accessRule: adminRuleOf('/admin/mail/channels'),
      },
      {
        code: 'A04',
        path: '/admin/mail/inventory',
        page: 'admin-remote-pools',
        icon: adminSectionIcon('admin-remote-pools'),
        delivered: true,
        hubId: 'adminSupply',
        accessRule: adminRuleOf('/admin/mail/inventory'),
      },
    ],
  },
  // 4. 域名与 DNS (5: A05, A06, A07, A08, A09)
  {
    kind: 'hub',
    id: 'adminDomainsDns',
    icon: Globe2,
    tabs: [
      {
        code: 'A05',
        path: '/admin/domains/pool',
        page: 'admin-site-domains',
        icon: adminSectionIcon('admin-site-domains'),
        delivered: true,
        hubId: 'adminDomainsDns',
        accessRule: adminRuleOf('/admin/domains/pool'),
      },
      {
        code: 'A06',
        path: '/admin/domains/health',
        page: 'admin-domains',
        icon: adminSectionIcon('admin-domains'),
        delivered: true,
        hubId: 'adminDomainsDns',
        accessRule: adminRuleOf('/admin/domains/health'),
      },
      {
        code: 'A07',
        path: '/admin/domains/inspections',
        page: 'admin-dns',
        icon: adminSectionIcon('admin-dns'),
        delivered: true,
        hubId: 'adminDomainsDns',
        accessRule: adminRuleOf('/admin/domains/inspections'),
      },
      {
        code: 'A08',
        path: '/admin/domains/inspections/settings',
        page: null,
        icon: SlidersHorizontal,
        delivered: false,
        hubId: 'adminDomainsDns',
        accessRule: adminRuleOf('/admin/domains/inspections/settings'),
      },
      {
        code: 'A09',
        path: '/admin/dns-providers',
        page: 'dns-providers',
        icon: Network,
        delivered: true,
        hubId: 'adminDomainsDns',
        accessRule: adminRuleOf('/admin/dns-providers'),
      },
    ],
  },
  // 5. 捐域激励 (2: A10, A11)
  {
    kind: 'hub',
    id: 'adminDomainRewards',
    icon: Gift,
    tabs: [
      {
        code: 'A10',
        path: '/admin/domain-rewards/ledger',
        page: 'admin-domain-rewards',
        icon: adminSectionIcon('admin-domain-rewards'),
        delivered: true,
        hubId: 'adminDomainRewards',
        accessRule: adminRuleOf('/admin/domain-rewards/ledger'),
      },
      {
        code: 'A11',
        path: '/admin/domain-rewards/settings',
        page: null,
        icon: Sliders,
        delivered: false,
        hubId: 'adminDomainRewards',
        accessRule: adminRuleOf('/admin/domain-rewards/settings'),
      },
    ],
  },
  // 6. 用户与额度 (2: A12, A13)
  {
    kind: 'hub',
    id: 'adminUsersQuota',
    icon: UserCog,
    tabs: [
      {
        code: 'A12',
        path: '/admin/users',
        page: 'users',
        icon: UserCog,
        delivered: true,
        hubId: 'adminUsersQuota',
        accessRule: adminRuleOf('/admin/users'),
      },
      {
        code: 'A13',
        path: '/admin/quota-alerts',
        page: 'admin-quota-alerts',
        icon: adminSectionIcon('admin-quota-alerts'),
        delivered: true,
        hubId: 'adminUsersQuota',
        accessRule: adminRuleOf('/admin/quota-alerts'),
      },
    ],
  },
  // 7. 商业与计费 (6: A14, A15, A16, A17, A18, A19)
  {
    kind: 'hub',
    id: 'adminCommerce',
    icon: ReceiptText,
    tabs: [
      {
        code: 'A14',
        path: '/admin/billing/plans',
        page: 'admin-plans',
        icon: adminSectionIcon('admin-plans'),
        delivered: true,
        hubId: 'adminCommerce',
        accessRule: adminRuleOf('/admin/billing/plans'),
      },
      {
        code: 'A15',
        path: '/admin/billing/orders',
        page: 'admin-orders',
        icon: adminSectionIcon('admin-orders'),
        delivered: true,
        hubId: 'adminCommerce',
        accessRule: adminRuleOf('/admin/billing/orders'),
      },
      {
        code: 'A16',
        path: '/admin/billing/transactions',
        page: null,
        icon: ArrowLeftRight,
        delivered: true,
        hubId: 'adminCommerce',
        accessRule: adminRuleOf('/admin/billing/transactions'),
      },
      {
        code: 'A17',
        path: '/admin/billing/cdks',
        page: 'admin-cdk',
        icon: adminSectionIcon('admin-cdk'),
        delivered: true,
        hubId: 'adminCommerce',
        accessRule: adminRuleOf('/admin/billing/cdks'),
      },
      {
        code: 'A18',
        path: '/admin/billing/rules',
        page: null,
        icon: Sliders,
        delivered: true,
        hubId: 'adminCommerce',
        accessRule: adminRuleOf('/admin/billing/rules'),
      },
      {
        code: 'A19',
        path: '/admin/billing/payments',
        page: null,
        icon: CreditCard,
        delivered: true,
        hubId: 'adminCommerce',
        accessRule: adminRuleOf('/admin/billing/payments'),
      },
    ],
  },
  // 8. 用户沟通 (2: A20, A21 — 公告通知从站点设置移入此处)
  {
    kind: 'hub',
    id: 'adminCommunication',
    icon: MessageSquare,
    tabs: [
      {
        code: 'A20',
        path: '/admin/feedback',
        page: 'admin-feedback',
        icon: adminSectionIcon('admin-feedback'),
        delivered: true,
        hubId: 'adminCommunication',
        accessRule: adminRuleOf('/admin/feedback'),
      },
      {
        code: 'A21',
        path: '/admin/announcements',
        page: 'announcements',
        icon: Megaphone,
        delivered: true,
        hubId: 'adminCommunication',
        accessRule: adminRuleOf('/admin/announcements'),
      },
    ],
  },
  // 9. 风控与治理 (3: A22, A23, A24)
  {
    kind: 'hub',
    id: 'adminGovernance',
    icon: ShieldCheck,
    tabs: [
      {
        code: 'A22',
        path: '/admin/share-links',
        page: 'admin-share-links',
        icon: adminSectionIcon('admin-share-links'),
        delivered: true,
        hubId: 'adminGovernance',
        accessRule: adminRuleOf('/admin/share-links'),
      },
      {
        code: 'A23',
        path: '/admin/webhooks',
        page: 'admin-webhooks',
        icon: adminSectionIcon('admin-webhooks'),
        delivered: true,
        hubId: 'adminGovernance',
        accessRule: adminRuleOf('/admin/webhooks'),
      },
      {
        code: 'A24',
        path: '/admin/audit',
        page: 'admin-audit',
        icon: adminSectionIcon('admin-audit'),
        delivered: true,
        hubId: 'adminGovernance',
        accessRule: adminRuleOf('/admin/audit'),
      },
    ],
  },
  // 10. 站点设置 (4: A25, A26, A27, A28)
  {
    kind: 'hub',
    id: 'adminSiteSettings',
    icon: Settings,
    tabs: [
      {
        code: 'A25',
        path: '/admin/settings/registration',
        page: null,
        icon: UserPlus,
        delivered: false,
        hubId: 'adminSiteSettings',
        accessRule: adminRuleOf('/admin/settings/registration'),
      },
      {
        code: 'A26',
        path: '/admin/settings/oauth',
        page: 'admin-oauth',
        icon: LogIn,
        delivered: true,
        hubId: 'adminSiteSettings',
        accessRule: adminRuleOf('/admin/settings/oauth'),
      },
      {
        code: 'A27',
        path: '/admin/settings/security',
        page: null,
        icon: Lock,
        delivered: false,
        hubId: 'adminSiteSettings',
        accessRule: adminRuleOf('/admin/settings/security'),
      },
      {
        code: 'A28',
        path: '/admin/settings/policies',
        page: null,
        icon: Sliders,
        delivered: false,
        hubId: 'adminSiteSettings',
        accessRule: adminRuleOf('/admin/settings/policies'),
      },
    ],
  },
] as const;

/** 全部 28 个管理后台主页面的扁平元数据列表。 */
export const ADMIN_NAV_PAGES: readonly AdminNavLeafEntry[] = ADMIN_NAV_CATALOG.flatMap((entry) =>
  entry.kind === 'standalone' ? [entry.item] : [...entry.tabs]
);

const workspaceEntryByPath = new Map<string, WorkspaceNavEntry>(
  WORKSPACE_NAV_CATALOG.map((entry) => [entry.path, entry])
);
const adminLeafByPath = new Map<string, AdminNavLeafEntry>(
  ADMIN_NAV_PAGES.map((entry) => [entry.path, entry])
);
const adminHubById = new Map<AdminHubId, Extract<AdminNavEntry, { kind: 'hub' }>>(
  ADMIN_NAV_CATALOG.filter((entry): entry is Extract<AdminNavEntry, { kind: 'hub' }> => entry.kind === 'hub')
    .map((hub) => [hub.id, hub])
);

/**
 * 仅剩 1 个可见页且该页本身已自带独立 `<h1>`/空态容器的管理页路径集合：
 * 单页时不外包冗余 `ConsoleHubHeader`。
 */
const SELF_HEADED_SINGLE_TAB_ADMIN_PATHS = new Set<string>([
  '/admin/domain-rewards/ledger',
  '/admin/billing/transactions',
]);

/** 将对象子页（D01–D04）规范化回其所属主列表路径，用于侧栏高亮与中心页签反查。 */
export function canonicalNavPath(pathname: string): string {
  const normalized = normalizePathname(pathname);
  if (normalized === '/app/batch-review/new' || /^\/app\/batch-review\/[^/]+$/.test(normalized)) {
    return '/app/batch-review';
  }
  if (
    /^\/admin\/dns-providers\/[^/]+$/.test(normalized) ||
    /^\/admin\/dns-providers\/[^/]+\/zones\/[^/]+\/records$/.test(normalized)
  ) {
    return '/admin/dns-providers';
  }
  return normalized;
}

/**
 * 为管理中心页签生成全局唯一且确定性的 DOM ID：
 * - 具备独立规范 Page ID 的页签保留 `console-hub-tab-${page}`（兼容现有 aria-labelledby 与选择器）；
 * - 共用回退 Page ID 的新拆分页签（如 A16/A18/A19）按规范 path 派生唯一 ID，彻底消除重复 ID。
 */
export function hubTabId(tab: Pick<NavItem, 'path' | 'page'>): string {
  const normalizedPath = canonicalNavPath(tab.path);
  if (pageToStandardPath(tab.page) === normalizedPath) {
    return `console-hub-tab-${tab.page}`;
  }
  const slug = normalizedPath.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
  return `console-hub-tab-${slug || tab.page}`;
}

/** 根据规范路径判定所属控制台视角（避免依赖易失真的旧 Page ID 投影）。 */
export function modeOfPath(pathname: string): ConsoleMode {
  return isAdminStandardPathname(pathname) ? 'admin' : 'workspace';
}

/** 判断某条管理页面元数据对当前用户是否应在导航/页签/命令面板中可见。 */
export function isAdminEntryVisible(
  entry: AdminNavLeafEntry,
  user: User | null | undefined,
  userHasDelivered?: boolean
): boolean {
  if (!canAccessAdminPath(user, entry.path)) return false;
  if (entry.delivered) return true;
  if (entry.soleEntryFallback) {
    return !(userHasDelivered ?? hasDeliveredAdminAccess(user));
  }
  return false;
}

function toWorkspaceNavItem(entry: WorkspaceNavEntry, text: LocaleText): NavItem {
  const page = entry.page ?? standardPathToPage(entry.path) ?? 'dashboard';
  return {
    path: entry.path,
    page,
    label: entry.page ? pageTitle(entry.page, text) : routeTitle(entry.path, text),
    icon: entry.icon,
    code: entry.code,
  };
}

function toAdminLeafNavItem(entry: AdminNavLeafEntry, text: LocaleText): NavItem {
  const page = entry.page ?? standardPathToPage(entry.path) ?? 'admin-overview';
  return {
    path: entry.path,
    page,
    label: entry.page ? pageTitle(entry.page, text) : routeTitle(entry.path, text),
    icon: entry.icon,
    code: entry.code,
  };
}

function visibleHubTabs(
  hub: Extract<AdminNavEntry, { kind: 'hub' }>,
  user?: User
): AdminNavLeafEntry[] {
  if (!user) {
    return hub.tabs.filter((tab) => tab.delivered);
  }
  const hasDelivered = hasDeliveredAdminAccess(user);
  return hub.tabs.filter((tab) => isAdminEntryVisible(tab, user, hasDelivered));
}

/** 按规范路径查找所属管理中心及当前用户可见页签；个人工作台恒返回 null。 */
export function findHubByPath(pathname: string, text: LocaleText, user?: User): NavHub | null {
  const canonical = canonicalNavPath(pathname);
  const leaf = adminLeafByPath.get(canonical);
  if (!leaf || !leaf.hubId) return null;
  const hub = adminHubById.get(leaf.hubId);
  if (!hub) return null;

  const tabs = visibleHubTabs(hub, user);
  if (tabs.length === 0 || !tabs.some((tab) => tab.path === canonical)) {
    return null;
  }

  return {
    id: hub.id,
    label: text.navHubs[hub.id],
    icon: hub.icon,
    tabs: tabs.map((tab) => toAdminLeafNavItem(tab, text)),
  };
}

/** 兼容旧调用：按 Page ID 反查所属管理中心（底层委托给 path 真源）。 */
export function findHubByPage(page: Page, text: LocaleText, user?: User): NavHub | null {
  return findHubByPath(pageToStandardPath(page), text, user);
}

/**
 * 决定当前路由是否需要渲染 `ConsoleHubHeader`：
 * - 个人工作台一律不渲染中心页头（W10/W11/W12 平铺无冗余页头）；
 * - 管理中心有 2+ 可见页时渲染页头与页签栏；
 * - 管理中心仅剩 1 个可见页时，自带 `<h1>` / 空态容器的页面不外包页头，其余页面由 ConsoleHubHeader 仅显示标题栏且不渲染冗余单页签。
 */
export function shouldShowConsoleHubHeader(
  pathname: string,
  text: LocaleText,
  user?: User
): boolean {
  if (!isAdminStandardPathname(pathname)) return false;
  const hub = findHubByPath(pathname, text, user);
  if (!hub) return false;
  if (hub.tabs.length > 1) return true;
  const onlyPath = hub.tabs[0]?.path;
  return Boolean(onlyPath && !SELF_HEADED_SINGLE_TAB_ADMIN_PATHS.has(onlyPath));
}

/** 判断某条管理路径是否为当前用户有权且可记忆的主页面（不含 403、对象子页及对当前用户隐藏的未交付页）。 */
export function isRememberableAdminMainPath(
  user: User | null | undefined,
  pathname: string
): boolean {
  const normalized = normalizePathname(pathname);
  const leaf = adminLeafByPath.get(normalized);
  if (!leaf) return false;
  return isAdminEntryVisible(leaf, user);
}

/** 返回管理员首个已交付且具备既有 Page ID 的后台入口（仅 transactions 权限返回 undefined）。 */
export function firstAdminPage(user: User): Page | undefined {
  if (!user || !user.enabled || user.role !== 'admin') return undefined;
  const hasDelivered = hasDeliveredAdminAccess(user);
  for (const entry of ADMIN_NAV_CATALOG) {
    const candidates = entry.kind === 'standalone' ? [entry.item] : entry.tabs;
    for (const tab of candidates) {
      if (tab.delivered && tab.page && isAdminEntryVisible(tab, user, hasDelivered)) {
        return tab.page;
      }
    }
  }
  return undefined;
}

/**
 * 基于规范路径生成面包屑（支持全部 18 个人、28 管理、D01–D04 对象子页及 403 无权页）：
 * - D01–D04 提供清晰父级层级与直达主列表按钮；
 * - 403 无权管理页展示目标路径的真实名称，绝不因旧 Page ID 投影而显示错位标题。
 */
export function getPathBreadcrumb(
  pathname: string,
  text: LocaleText,
  user?: User,
  options: { forbidden?: boolean } = {}
): BreadcrumbSegment[] {
  const normalized = normalizePathname(pathname);
  const mode = modeOfPath(normalized);

  if (mode === 'workspace') {
    const canonical = canonicalNavPath(normalized);
    const isSubPage = canonical !== normalized;
    const entry = workspaceEntryByPath.get(canonical);
    const segments: BreadcrumbSegment[] = [
      {
        label: text.navMode.workspace,
        path: normalized === '/app/dashboard' ? undefined : '/app/dashboard',
        page: normalized === '/app/dashboard' ? undefined : 'dashboard',
        kind: 'root',
      },
    ];

    if (entry && entry.group !== 'overview') {
      segments.push({
        label: text.navGroup[entry.group],
        kind: 'group',
      });
    }

    if (isSubPage) {
      const parentPage = standardPathToPage(canonical) ?? undefined;
      segments.push({
        label: routeTitle(canonical, text),
        path: canonical,
        page: parentPage,
        kind: 'parent',
      });
      segments.push({
        label: routeTitle(normalized, text),
        kind: 'current',
      });
      return segments;
    }

    segments.push({
      label: routeTitle(normalized, text),
      kind: 'current',
    });
    return segments;
  }

  // 管理后台面包屑
  const adminHomePath = user ? (firstPermittedAdminPath(user) ?? '/app/dashboard') : '/admin/overview';
  const adminHomePage = standardPathToPage(adminHomePath) ?? undefined;
  const canonical = canonicalNavPath(normalized);
  const leaf = adminLeafByPath.get(canonical);
  const hubDef = leaf?.hubId ? adminHubById.get(leaf.hubId) : undefined;
  const visibleTabs = hubDef ? visibleHubTabs(hubDef, user) : [];
  const hubLanding = visibleTabs[0];

  const segments: BreadcrumbSegment[] = [
    {
      label: text.navMode.admin,
      path: !options.forbidden && normalized === adminHomePath ? undefined : adminHomePath,
      page: !options.forbidden && normalized === adminHomePath ? undefined : adminHomePage,
      kind: 'root',
    },
  ];

  if (hubDef) {
    const canLinkHub = Boolean(hubLanding && (options.forbidden || hubLanding.path !== normalized));
    segments.push({
      label: text.navHubs[hubDef.id],
      path: canLinkHub ? hubLanding!.path : undefined,
      page: canLinkHub ? (hubLanding!.page ?? standardPathToPage(hubLanding!.path) ?? undefined) : undefined,
      kind: 'hub',
    });
  }

  // 403 或当前管理员无 dns 权限时，D03/D04 父级段仅渲染纯文本，不得提供指向无权路由的可点击链接
  const canLinkDnsParent =
    !options.forbidden && (!user || canAccessAdminPath(user, '/admin/dns-providers'));

  // D03: /admin/dns-providers/:accountId
  const dnsAccountMatch = normalized.match(/^\/admin\/dns-providers\/([^/]+)$/);
  if (dnsAccountMatch) {
    segments.push({
      label: routeTitle('/admin/dns-providers', text),
      ...(canLinkDnsParent ? { path: '/admin/dns-providers', page: 'dns-providers' as const } : {}),
      kind: 'parent',
    });
    segments.push({
      label: routeTitle(normalized, text),
      kind: 'current',
    });
    return segments;
  }

  // D04: /admin/dns-providers/:accountId/zones/:zoneRef/records
  const dnsZoneMatch = normalized.match(/^\/admin\/dns-providers\/([^/]+)\/zones\/([^/]+)\/records$/);
  if (dnsZoneMatch) {
    const accountPath = `/admin/dns-providers/${dnsZoneMatch[1]}`;
    segments.push({
      label: routeTitle('/admin/dns-providers', text),
      ...(canLinkDnsParent ? { path: '/admin/dns-providers', page: 'dns-providers' as const } : {}),
      kind: 'parent',
    });
    segments.push({
      label: routeTitle(accountPath, text),
      ...(canLinkDnsParent ? { path: accountPath, page: 'dns-providers' as const } : {}),
      kind: 'parent',
    });
    segments.push({
      label: routeTitle(normalized, text),
      kind: 'current',
    });
    return segments;
  }

  segments.push({
    label: routeTitle(normalized, text),
    kind: 'current',
  });
  return segments;
}

/** 兼容旧调用：按 Page ID 生成面包屑（委托给 path 真源）。 */
export function getPageBreadcrumb(page: Page, text: LocaleText, user?: User): BreadcrumbSegment[] {
  return getPathBreadcrumb(pageToStandardPath(page), text, user);
}

/**
 * 计算当前用户与视角下的侧栏导航分组与底栏条目：
 * - 个人工作台：5 个静态主分组 + 底栏「系统与支持」分组（全部平铺，仅展示已交付且平面开启的条目）；
 * - 管理后台：按 10 入口顺序输出当前用户有权且可见的条目；无可见页的中心整中心隐藏。
 */
export function getConsoleNavSections(
  user: User,
  mode: ConsoleMode,
  text: LocaleText,
  planes: MailPlaneNavFlags = {}
): NavSections {
  if (mode === 'admin') {
    if (!hasAnyAdminAccess(user)) return { mainGroups: [], footerItems: [] };
    const hasDelivered = hasDeliveredAdminAccess(user);
    const items: NavItem[] = [];
    for (const entry of ADMIN_NAV_CATALOG) {
      if (entry.kind === 'standalone') {
        if (isAdminEntryVisible(entry.item, user, hasDelivered)) {
          items.push(toAdminLeafNavItem(entry.item, text));
        }
        continue;
      }
      const tabs = entry.tabs.filter((tab) => isAdminEntryVisible(tab, user, hasDelivered));
      if (tabs.length === 0) continue;
      const firstTab = tabs[0];
      items.push({
        path: firstTab.path,
        page: firstTab.page ?? standardPathToPage(firstTab.path) ?? 'admin-overview',
        label: text.navHubs[entry.id],
        icon: entry.icon,
        code: firstTab.code,
      });
    }
    if (!items.length) return { mainGroups: [], footerItems: [] };
    return {
      mainGroups: [{ id: 'admin', title: text.navMode.admin, items }],
      footerItems: [],
    };
  }

  const mainGroups = WORKSPACE_MAIN_GROUP_ORDER.map((groupId) => ({
    id: groupId,
    title: text.navGroup[groupId],
    items: WORKSPACE_NAV_CATALOG.filter(
      (entry) =>
        entry.group === groupId &&
        entry.delivered &&
        (!entry.gate || planes[entry.gate] !== false)
    ).map((entry) => toWorkspaceNavItem(entry, text)),
  })).filter(({ items }) => items.length > 0);

  const footerItems = WORKSPACE_NAV_CATALOG.filter(
    (entry) => entry.footer && entry.delivered && (!entry.gate || planes[entry.gate] !== false)
  ).map((entry) => toWorkspaceNavItem(entry, text));

  return { mainGroups, footerItems };
}

/**
 * 生成全局命令面板直达条目（个人工作台全部平铺可见项 + 管理后台全部有权可见叶子，含单权唯一入口）。
 */
export function getCommandPaletteEntries(
  user: User,
  text: LocaleText,
  planes: MailPlaneNavFlags = {}
): Array<NavItem & { groupTitle: string; hubLabel?: string }> {
  const entries: Array<NavItem & { groupTitle: string; hubLabel?: string }> = [];
  const workspace = getConsoleNavSections(user, 'workspace', text, planes);

  for (const group of workspace.mainGroups) {
    for (const item of group.items) {
      entries.push({ ...item, groupTitle: group.title });
    }
  }
  for (const item of workspace.footerItems) {
    entries.push({ ...item, groupTitle: text.navGroup.support });
  }

  if (hasAnyAdminAccess(user)) {
    const hasDelivered = hasDeliveredAdminAccess(user);
    for (const entry of ADMIN_NAV_CATALOG) {
      if (entry.kind === 'standalone') {
        if (isAdminEntryVisible(entry.item, user, hasDelivered)) {
          entries.push({
            ...toAdminLeafNavItem(entry.item, text),
            groupTitle: text.navMode.admin,
          });
        }
        continue;
      }
      const tabs = entry.tabs.filter((tab) => isAdminEntryVisible(tab, user, hasDelivered));
      for (const tab of tabs) {
        entries.push({
          ...toAdminLeafNavItem(tab, text),
          groupTitle: text.navMode.admin,
          hubLabel: text.navHubs[entry.id],
        });
      }
    }
  }

  return entries;
}
