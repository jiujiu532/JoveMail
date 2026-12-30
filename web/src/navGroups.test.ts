import { describe, expect, it } from 'vitest';
import type { User } from './api';
import {
  ADMIN_NAV_CATALOG,
  ADMIN_NAV_PAGES,
  WORKSPACE_NAV_CATALOG,
  findHubByPage,
  findHubByPath,
  firstAdminPage,
  getCommandPaletteEntries,
  getConsoleNavSections,
  getPageBreadcrumb,
  getPathBreadcrumb,
  isAdminConsolePage,
  isRememberableAdminMainPath,
  modeOfPage,
  shouldShowConsoleHubHeader,
  type MailPlaneNavFlags,
  type NavItem,
} from './components/layout/navArchitecture';
import { pageTitle, routeTitle } from './components/layout/navGroups';
import { adminPageIds } from './features/admin/pageIds';
import { mailPlaneNavFlags } from './hooks/useMailPlanes';
import {
  ADMIN_ROUTE_ACCESS_RULES,
  TARGET_STANDARD_ROUTE_TEMPLATES,
  firstPermittedAdminPath,
  hasAnyAdminAccess,
  normalizePathname,
  pageToStandardPath,
} from './lib/routeCatalog';
import { createMemoryHistory } from '@tanstack/history';
import { createRouter } from '@tanstack/react-router';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';
import { routeTree } from './routeTree.gen';
import type { Page } from './store';

function userOf(role: User['role'], overrides: Partial<User> = {}): User {
  return {
    id: 1,
    email: 'user@example.test',
    nickname: 'user',
    role,
    enabled: true,
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '',
    ...overrides,
  };
}

const user = userOf('user');
const admin = userOf('admin', { is_root: true });

function collectRouteTreePaths(): Set<string> {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return new Set(Object.keys(router.routesByPath).map((path) => normalizePathname(path)));
}

const workspaceMainGroupPages: Page[][] = [
  ['dashboard', 'dashboard'],
  ['inbox', 'advanced-mailboxes', 'batch-review'],
  ['domain-management', 'domain-management', 'external-accounts', 'share-links'],
  ['pricing', 'billing', 'redeem'],
  ['api-keys', 'api-docs', 'webhooks', 'extractor-rules'],
];

const workspaceDeliveredPaths: string[] = [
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
];

const workspaceDeliveredPages: Page[] = [
  'dashboard',
  'inbox',
  'advanced-mailboxes',
  'batch-review',
  'domain-management',
  'external-accounts',
  'share-links',
  'pricing',
  'billing',
  'redeem',
  'api-keys',
  'api-docs',
  'webhooks',
  'extractor-rules',
  'feedback',
];

const adminDeliveredPages: Page[] = [
  ...adminPageIds,
  'users',
  'admin-oauth',
  'announcements',
  'dns-providers',
];

function pages(items: NavItem[]) {
  return items.map((item) => item.page);
}

function paths(items: NavItem[]) {
  return items.map((item) => item.path);
}

describe('T04.1 full declarative navigation metadata catalog', () => {
  it('registers all 18 workspace main pages across 6 static non-route groups with zero duplicates or dead links', () => {
    const standardTemplates = new Set<string>(TARGET_STANDARD_ROUTE_TEMPLATES);
    const registeredRoutes = collectRouteTreePaths();

    expect(WORKSPACE_NAV_CATALOG).toHaveLength(18);
    expect(new Set(WORKSPACE_NAV_CATALOG.map((item) => item.code)).size).toBe(18);
    expect(new Set(WORKSPACE_NAV_CATALOG.map((item) => item.path)).size).toBe(18);

    // 校验 6 个静态分组与精确顺序（系统与支持固定顺序：W18 意见反馈 → W17 账号设置）
    const groupCounts = WORKSPACE_NAV_CATALOG.reduce<Record<string, number>>((acc, item) => {
      acc[item.group] = (acc[item.group] ?? 0) + 1;
      return acc;
    }, {});
    expect(groupCounts).toEqual({
      overview: 2,
      mailWorkspaces: 3,
      assets: 4,
      billing: 3,
      developer: 4,
      support: 2,
    });

    const supportEntries = WORKSPACE_NAV_CATALOG.filter((item) => item.group === 'support');
    expect(supportEntries.map((item) => [item.code, item.path, item.delivered])).toEqual([
      ['W18', '/app/feedback', true],
      ['W17', '/app/account', true],
    ]);

    // 全部 18 条路径必须同时存在于 TARGET_STANDARD_ROUTE_TEMPLATES 与 routeTree.gen.ts，且具备中英文标题
    for (const entry of WORKSPACE_NAV_CATALOG) {
      expect(standardTemplates.has(entry.path), `missing template: ${entry.path}`).toBe(true);
      expect(registeredRoutes.has(entry.path), `missing routeTree entry: ${entry.path}`).toBe(true);
      expect(routeTitle(entry.path, zhCN)).toBeTruthy();
      expect(routeTitle(entry.path, enUS)).not.toMatch(/\p{Script=Han}/u);
    }

    // T15 交付 W02（/app/tasks）后，个人工作台全部 18 个主页面均已交付
    expect(
      WORKSPACE_NAV_CATALOG.filter((item) => !item.delivered).map((item) => item.path)
    ).toEqual([]);
  });

  it('registers all 10 admin sidebar entries and 28 main pages in target-routes.md §3 order with zero dead links or rule drift', () => {
    const standardTemplates = new Set<string>(TARGET_STANDARD_ROUTE_TEMPLATES);
    const registeredRoutes = collectRouteTreePaths();

    expect(ADMIN_NAV_CATALOG).toHaveLength(10);
    expect(ADMIN_NAV_PAGES).toHaveLength(28);
    expect(new Set(ADMIN_NAV_PAGES.map((item) => item.code)).size).toBe(28);
    expect(new Set(ADMIN_NAV_PAGES.map((item) => item.path)).size).toBe(28);

    // 按入口校核 1 + 1 + 2 + 5 + 2 + 2 + 6 + 2 + 3 + 4 = 28
    expect(
      ADMIN_NAV_CATALOG.map((entry) => (entry.kind === 'standalone' ? 1 : entry.tabs.length))
    ).toEqual([1, 1, 2, 5, 2, 2, 6, 2, 3, 4]);

    // 精确校验公告通知位于「用户沟通」中心，而非「站点设置」
    const commHub = ADMIN_NAV_CATALOG.find(
      (entry) => entry.kind === 'hub' && entry.id === 'adminCommunication'
    );
    expect(commHub && commHub.kind === 'hub' ? commHub.tabs.map((t) => t.path) : []).toEqual([
      '/admin/feedback',
      '/admin/announcements',
    ]);
    const settingsHub = ADMIN_NAV_CATALOG.find(
      (entry) => entry.kind === 'hub' && entry.id === 'adminSiteSettings'
    );
    expect(settingsHub && settingsHub.kind === 'hub' ? settingsHub.tabs.map((t) => t.path) : []).toEqual([
      '/admin/settings/registration',
      '/admin/settings/oauth',
      '/admin/settings/security',
      '/admin/settings/policies',
    ]);

    // 校验每条管理路径都在 TARGET_STANDARD_ROUTE_TEMPLATES、routeTree.gen.ts 与 ADMIN_ROUTE_ACCESS_RULES 注册，且权限规则一致
    for (const entry of ADMIN_NAV_PAGES) {
      expect(standardTemplates.has(entry.path), `missing template: ${entry.path}`).toBe(true);
      expect(registeredRoutes.has(entry.path), `missing routeTree entry: ${entry.path}`).toBe(true);
      expect(entry.accessRule).toEqual(ADMIN_ROUTE_ACCESS_RULES[entry.path]);
      expect(routeTitle(entry.path, zhCN)).toBeTruthy();
      expect(routeTitle(entry.path, enUS)).not.toMatch(/\p{Script=Han}/u);
    }

    // T15 交付 A02（/admin/tasks）后，管理后台全部 28 个主页面均已交付
    expect(ADMIN_NAV_PAGES.filter((item) => !item.delivered).map((item) => item.path)).toEqual([]);
  });
});

describe('console navigation', () => {
  it('keeps 16 flat primary workspace destinations across 5 groups plus support footer for both roles without billing hub', () => {
    const workspace = getConsoleNavSections(user, 'workspace', zhCN);
    expect(getConsoleNavSections(admin, 'workspace', zhCN)).toEqual(workspace);
    expect(workspace.mainGroups.map(({ title }) => title)).toEqual([
      '工作台',
      '收件工作区',
      '资产与连接',
      '套餐与账单',
      '开发集成',
    ]);
    expect(workspace.mainGroups.map(({ items }) => pages(items))).toEqual(workspaceMainGroupPages);
    expect(workspace.footerItems).toMatchObject([
      { path: '/app/feedback', page: 'feedback', label: '意见反馈' },
      { path: '/app/account', page: 'dashboard', label: '账号设置' },
    ]);

    // W10/W11/W12 套餐与账单平铺展示，绝不渲染冗余中心页头
    for (const billingPath of ['/app/pricing', '/app/billing', '/app/redeem'] as const) {
      expect(findHubByPath(billingPath, zhCN, user)).toBeNull();
      expect(shouldShowConsoleHubHeader(billingPath, zhCN, user)).toBe(false);
    }
    expect(findHubByPage('pricing', zhCN)).toBeNull();
    expect(findHubByPage('billing', zhCN)).toBeNull();
    expect(findHubByPage('redeem', zhCN)).toBeNull();
  });

  it('keeps all admin routes out of the regular user sidebar and palette, including DNS providers', () => {
    expect(getConsoleNavSections(user, 'admin', zhCN)).toEqual({ mainGroups: [], footerItems: [] });
    const commands = getCommandPaletteEntries(user, zhCN);
    expect(paths(commands)).toEqual(workspaceDeliveredPaths);
    expect(commands).toHaveLength(18);
    for (const page of workspaceDeliveredPages) {
      expect(isAdminConsolePage(page)).toBe(false);
      expect(modeOfPage(page)).toBe('workspace');
    }
    for (const page of adminDeliveredPages) {
      expect(isAdminConsolePage(page)).toBe(true);
      expect(modeOfPage(page)).toBe('admin');
    }
    expect(isAdminConsolePage('admin-unknown')).toBe(false);
  });

  it('shows 10 delivered admin entries for Root in exact order with Task Center after Overview and User Communication separated from Governance and Site Settings', () => {
    const { mainGroups, footerItems } = getConsoleNavSections(admin, 'admin', zhCN);
    expect(footerItems).toEqual([]);
    expect(mainGroups).toHaveLength(1);
    expect(mainGroups[0].items).toMatchObject([
      { path: '/admin/overview', page: 'admin-overview', label: '运营概览' },
      { path: '/admin/tasks', page: 'admin-overview', label: '任务中心' },
      { path: '/admin/mail/channels', page: 'admin-mail-planes', label: '邮件供给' },
      { path: '/admin/domains/pool', page: 'admin-site-domains', label: '域名与 DNS' },
      { path: '/admin/domain-rewards/ledger', page: 'admin-domain-rewards', label: '捐域激励' },
      { path: '/admin/users', page: 'users', label: '用户与额度' },
      { path: '/admin/billing/plans', page: 'admin-plans', label: '商业与计费' },
      { path: '/admin/feedback', page: 'admin-feedback', label: '用户沟通' },
      { path: '/admin/share-links', page: 'admin-share-links', label: '风控与治理' },
      { path: '/admin/settings/registration', page: 'admin-oauth', label: '站点设置' },
    ]);
    expect(findHubByPath('/admin/overview', zhCN, admin)).toBeNull();
    expect(findHubByPath('/admin/tasks', zhCN, admin)).toBeNull();
    expect(shouldShowConsoleHubHeader('/admin/tasks', zhCN, admin)).toBe(false);
    expect(findHubByPath('/admin/mail/channels', zhCN, admin)?.label).toBe('邮件供给');
    // T12 交付 A10 与 A11 后，捐域激励中心包含两个页签并展示 ConsoleHubHeader
    expect(findHubByPath('/admin/domain-rewards/ledger', zhCN, admin)?.tabs.map((t) => t.path)).toEqual([
      '/admin/domain-rewards/ledger',
      '/admin/domain-rewards/settings',
    ]);
    expect(shouldShowConsoleHubHeader('/admin/domain-rewards/ledger', zhCN, admin)).toBe(true);
    expect(shouldShowConsoleHubHeader('/admin/domain-rewards/settings', zhCN, admin)).toBe(true);
    // T13：站点设置中心 4 页（A25/A26/A27/A28）全部独立交付，默认落 A25
    expect(findHubByPath('/admin/settings/registration', zhCN, admin)?.tabs.map((t) => t.path)).toEqual([
      '/admin/settings/registration',
      '/admin/settings/oauth',
      '/admin/settings/security',
      '/admin/settings/policies',
    ]);
  });

  it('maps all 8 admin hubs back to their visible delivered tabs in the specified order', () => {
    const hubs: [string, string[], string[]][] = [
      ['邮件供给', ['/admin/mail/channels', '/admin/mail/inventory'], ['渠道配置', '号池库存']],
      [
        '域名与 DNS',
        [
          '/admin/domains/pool',
          '/admin/domains/health',
          '/admin/domains/inspections',
          '/admin/domains/inspections/settings',
          '/admin/dns-providers',
        ],
        ['公开域池', '域名健康', '巡检记录', '巡检配置', 'DNS 服务商'],
      ],
      [
        '捐域激励',
        ['/admin/domain-rewards/ledger', '/admin/domain-rewards/settings'],
        ['奖励账本', '奖励配置'],
      ],
      ['用户与额度', ['/admin/users', '/admin/quota-alerts'], ['用户管理', '额度告警']],
      [
        '商业与计费',
        [
          '/admin/billing/plans',
          '/admin/billing/orders',
          '/admin/billing/transactions',
          '/admin/billing/cdks',
          '/admin/billing/rules',
          '/admin/billing/payments',
        ],
        ['套餐管理', '订单管理', '资金流水', 'CDK 管理', '计费规则', '支付配置'],
      ],
      ['用户沟通', ['/admin/feedback', '/admin/announcements'], ['反馈工单', '公告通知']],
      [
        '风控与治理',
        ['/admin/share-links', '/admin/webhooks', '/admin/audit'],
        ['分享链接治理', 'Webhook 治理', '审计日志'],
      ],
      [
        '站点设置',
        [
          '/admin/settings/registration',
          '/admin/settings/oauth',
          '/admin/settings/security',
          '/admin/settings/policies',
        ],
        ['注册与验证', '第三方登录', '登录安全', '全局策略'],
      ],
    ];
    const ids = new Set<string>();
    for (const [label, tabPaths, labels] of hubs) {
      const hub = findHubByPath(tabPaths[0], zhCN, admin);
      expect(hub?.label).toBe(label);
      expect(hub?.tabs.map((tab) => tab.path)).toEqual(tabPaths);
      expect(hub?.tabs.map((tab) => tab.label)).toEqual(labels);
      if (hub) ids.add(hub.id);
      for (const tabPath of tabPaths) {
        expect(findHubByPath(tabPath, zhCN, admin)).toEqual(hub);
      }
    }
    expect(ids.size).toBe(8);
  });

  it('enforces the full single-permission matrix including 6-page commerce isolation, exports-only denial, and empty hub hiding', () => {
    const matrix: Array<{
      label: string;
      perms: string[];
      expectedSidebarPaths: string[];
      expectedCommandPaths: string[];
      expectedLanding: string | null;
      expectedFirstAdminPage: Page | undefined;
    }> = [
      {
        label: 'plans-only (sees A02 + A14, lands on A14)',
        perms: ['plans'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/billing/plans'],
        expectedCommandPaths: ['/admin/tasks', '/admin/billing/plans'],
        expectedLanding: '/admin/billing/plans',
        expectedFirstAdminPage: 'admin-plans',
      },
      {
        label: 'orders-only (sees A02 + A15, never A16/A18/A19)',
        perms: ['orders'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/billing/orders'],
        expectedCommandPaths: ['/admin/tasks', '/admin/billing/orders'],
        expectedLanding: '/admin/billing/orders',
        expectedFirstAdminPage: 'admin-orders',
      },
      {
        label: 'transactions-only (sees A02 + delivered A16, lands on A16)',
        perms: ['transactions'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/billing/transactions'],
        expectedCommandPaths: ['/admin/tasks', '/admin/billing/transactions'],
        expectedLanding: '/admin/billing/transactions',
        expectedFirstAdminPage: undefined,
      },
      {
        label: 'codes-only (sees A02 + A17, never A14)',
        perms: ['codes'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/billing/cdks'],
        expectedCommandPaths: ['/admin/tasks', '/admin/billing/cdks'],
        expectedLanding: '/admin/billing/cdks',
        expectedFirstAdminPage: 'admin-cdk',
      },
      {
        label: 'transactions + orders (sees A02 + A15 & A16 in commerce hub)',
        perms: ['transactions', 'orders'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/billing/orders'],
        expectedCommandPaths: ['/admin/tasks', '/admin/billing/orders', '/admin/billing/transactions'],
        expectedLanding: '/admin/billing/orders',
        expectedFirstAdminPage: 'admin-orders',
      },
      {
        label: 'transactions + audit (sees A02 + delivered A16 and A24, lands on A16)',
        perms: ['transactions', 'audit'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/billing/transactions', '/admin/audit'],
        expectedCommandPaths: ['/admin/tasks', '/admin/billing/transactions', '/admin/audit'],
        expectedLanding: '/admin/billing/transactions',
        expectedFirstAdminPage: 'admin-audit',
      },
      {
        label: 'supply-only',
        perms: ['supply'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/mail/channels'],
        expectedCommandPaths: ['/admin/tasks', '/admin/mail/channels'],
        expectedLanding: '/admin/mail/channels',
        expectedFirstAdminPage: 'admin-mail-planes',
      },
      {
        label: 'inventory-only',
        perms: ['inventory'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/mail/inventory'],
        expectedCommandPaths: ['/admin/tasks', '/admin/mail/inventory'],
        expectedLanding: '/admin/mail/inventory',
        expectedFirstAdminPage: 'admin-remote-pools',
      },
      {
        label: 'dns-only',
        perms: ['dns'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/dns-providers'],
        expectedCommandPaths: ['/admin/tasks', '/admin/dns-providers'],
        expectedLanding: '/admin/dns-providers',
        expectedFirstAdminPage: 'dns-providers',
      },
      {
        label: 'feedback-only',
        perms: ['feedback'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/feedback'],
        expectedCommandPaths: ['/admin/tasks', '/admin/feedback'],
        expectedLanding: '/admin/feedback',
        expectedFirstAdminPage: 'admin-feedback',
      },
      {
        label: 'announcements-only',
        perms: ['announcements'],
        expectedSidebarPaths: ['/admin/tasks', '/admin/announcements'],
        expectedCommandPaths: ['/admin/tasks', '/admin/announcements'],
        expectedLanding: '/admin/announcements',
        expectedFirstAdminPage: 'announcements',
      },
      {
        label: 'exports-only (no admin entry)',
        perms: ['exports'],
        expectedSidebarPaths: [],
        expectedCommandPaths: [],
        expectedLanding: null,
        expectedFirstAdminPage: undefined,
      },
    ];

    for (const row of matrix) {
      const delegate = userOf('admin', { admin_permissions: row.perms });
      const adminSections = getConsoleNavSections(delegate, 'admin', zhCN);
      const sidebarPaths = adminSections.mainGroups.flatMap((g) => paths(g.items));
      const cmdAdminPaths = getCommandPaletteEntries(delegate, zhCN)
        .filter((item) => item.path.startsWith('/admin/'))
        .map((item) => item.path);

      expect(sidebarPaths, row.label).toEqual(row.expectedSidebarPaths);
      expect(cmdAdminPaths, row.label).toEqual(row.expectedCommandPaths);
      expect(firstPermittedAdminPath(delegate), row.label).toBe(row.expectedLanding);
      expect(firstAdminPage(delegate), row.label).toBe(row.expectedFirstAdminPage);
      expect(hasAnyAdminAccess(delegate), row.label).toBe(row.expectedLanding !== null);
    }

    // 停用管理员与普通用户即使带 is_root 也不展示任何管理入口
    expect(getConsoleNavSections(userOf('admin', { enabled: false, is_root: true }), 'admin', zhCN).mainGroups).toEqual([]);
    expect(getConsoleNavSections(userOf('admin'), 'admin', zhCN).mainGroups).toEqual([]);
    expect(getConsoleNavSections({ ...user, is_root: true }, 'admin', zhCN).mainGroups).toEqual([]);

    // T15：A02 /admin/tasks 交付后，有权管理员可记忆；仅 exports 无权不可记忆；对象子页仍不可记忆
    const txOnly = userOf('admin', { admin_permissions: ['transactions'] });
    const exportsOnly = userOf('admin', { admin_permissions: ['exports'] });
    expect(isRememberableAdminMainPath(txOnly, '/admin/billing/transactions')).toBe(true);
    expect(isRememberableAdminMainPath(txOnly, '/admin/billing/orders')).toBe(false);
    expect(isRememberableAdminMainPath(txOnly, '/admin/tasks')).toBe(true);
    expect(isRememberableAdminMainPath(exportsOnly, '/admin/tasks')).toBe(false);
    expect(isRememberableAdminMainPath(admin, '/admin/billing/transactions')).toBe(true);
    expect(isRememberableAdminMainPath(admin, '/admin/billing/rules')).toBe(true);
    expect(isRememberableAdminMainPath(admin, '/admin/billing/payments')).toBe(true);
    expect(isRememberableAdminMainPath(admin, '/admin/settings/policies')).toBe(true);
    expect(isRememberableAdminMainPath(admin, '/admin/tasks')).toBe(true);
    expect(isRememberableAdminMainPath(admin, '/admin/dns-providers/9')).toBe(false);
    expect(shouldShowConsoleHubHeader('/admin/billing/transactions', zhCN, txOnly)).toBe(false);
    expect(shouldShowConsoleHubHeader('/admin/billing/transactions', zhCN, admin)).toBe(true);
  });

  it('lists each of the 46 delivered destinations once for Root with matching localized titles and hub labels', () => {
    for (const text of [zhCN, enUS]) {
      const entries = getCommandPaletteEntries(admin, text);
      expect(entries).toHaveLength(46);
      expect(new Set(paths(entries)).size).toBe(46);
      expect(new Set(pages(entries))).toEqual(new Set([...workspaceDeliveredPages, ...adminDeliveredPages]));
      // 26 个管理中心页（28 已交付管理页 - 2 独立 A01/A02），工作台 18 页全部平铺无 hubLabel
      expect(entries.filter((entry) => entry.hubLabel)).toHaveLength(26);
      for (const entry of entries) {
        const hub = findHubByPath(entry.path, text, admin);
        const expectedLabel =
          pageToStandardPath(entry.page) === entry.path
            ? pageTitle(entry.page, text)
            : routeTitle(entry.path, text);
        expect(entry.label).toBe(expectedLabel);
        expect(entry.groupTitle).toBeTruthy();
        expect(entry.hubLabel).toBe(hub?.label);
        if (hub) {
          expect(hub.tabs).toContainEqual({
            path: entry.path,
            page: entry.page,
            label: entry.label,
            icon: entry.icon,
            code: entry.code,
          });
        }
        if (text === enUS) {
          expect([entry.label, entry.groupTitle, entry.hubLabel].join(' ')).not.toMatch(
            /\p{Script=Han}/u
          );
        }
      }
    }
    expect(findHubByPage('dns-providers', enUS)?.label).toBe('Domains & DNS');
    expect(pageTitle('dns-providers', enUS)).toBe('DNS Providers');
    expect(pageTitle('admin-orders', enUS)).toBe('Order Management');
  });

  it('gates each mail plane in the sidebar and palette without hiding batch review, external accounts, or admin pages', () => {
    const cases: [MailPlaneNavFlags, Page[]][] = [
      [{ domainEnabled: false }, ['inbox']],
      [{ advancedEnabled: false }, ['advanced-mailboxes']],
      [{ domainEnabled: false, advancedEnabled: false }, ['inbox', 'advanced-mailboxes']],
    ];
    for (const [planes, hidden] of cases) {
      const { mainGroups } = getConsoleNavSections(user, 'workspace', zhCN, planes);
      expect(mainGroups.every((group) => group.items.length > 0)).toBe(true);
      expect(pages(mainGroups.flatMap((group) => group.items))).toEqual(
        workspaceMainGroupPages.flat().filter((page) => !hidden.includes(page))
      );
      const commands = getCommandPaletteEntries(admin, zhCN, planes);
      expect(new Set(pages(commands))).toEqual(
        new Set([...workspaceDeliveredPages.filter((page) => !hidden.includes(page)), ...adminDeliveredPages])
      );
    }
  });

  it('builds path-driven breadcrumbs for flat workspace groups, admin hubs, D01–D04 sub-pages, and 403 forbidden routes', () => {
    expect(getPageBreadcrumb('dashboard', zhCN)).toEqual([
      { label: '工作台', path: undefined, page: undefined, kind: 'root' },
      { label: '仪表盘', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('domain-management', zhCN)).toEqual([
      { label: '工作台', path: '/app/dashboard', page: 'dashboard', kind: 'root' },
      { label: '资产与连接', kind: 'group' },
      { label: '我的域名', kind: 'current' },
    ]);
    // 套餐与账单为静态分组（非 hub），平铺三项均以 group 渲染
    expect(getPageBreadcrumb('pricing', zhCN)).toEqual([
      { label: '工作台', path: '/app/dashboard', page: 'dashboard', kind: 'root' },
      { label: '套餐与账单', kind: 'group' },
      { label: '套餐定价', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('redeem', zhCN)).toEqual([
      { label: '工作台', path: '/app/dashboard', page: 'dashboard', kind: 'root' },
      { label: '套餐与账单', kind: 'group' },
      { label: '兑换中心', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('feedback', zhCN)).toEqual([
      { label: '工作台', path: '/app/dashboard', page: 'dashboard', kind: 'root' },
      { label: '系统与支持', kind: 'group' },
      { label: '意见反馈', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('admin-overview', zhCN)).toEqual([
      { label: '管理后台', path: undefined, page: undefined, kind: 'root' },
      { label: '运营概览', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('announcements', zhCN, admin)).toEqual([
      { label: '管理后台', path: '/admin/overview', page: 'admin-overview', kind: 'root' },
      { label: '用户沟通', path: '/admin/feedback', page: 'admin-feedback', kind: 'hub' },
      { label: '公告通知', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('dns-providers', enUS, admin)).toEqual([
      { label: 'Admin', path: '/admin/overview', page: 'admin-overview', kind: 'root' },
      { label: 'Domains & DNS', path: '/admin/domains/pool', page: 'admin-site-domains', kind: 'hub' },
      { label: 'DNS Providers', kind: 'current' },
    ]);

    // D01–D04 对象子页携带直达返回主列表的父级面包屑
    expect(getPathBreadcrumb('/app/batch-review/new', zhCN, user)).toEqual([
      { label: '工作台', path: '/app/dashboard', page: 'dashboard', kind: 'root' },
      { label: '收件工作区', kind: 'group' },
      { label: '批量核对', path: '/app/batch-review', page: 'batch-review', kind: 'parent' },
      { label: '新建核对任务', kind: 'current' },
    ]);
    expect(getPathBreadcrumb('/app/batch-review/77', zhCN, user)).toEqual([
      { label: '工作台', path: '/app/dashboard', page: 'dashboard', kind: 'root' },
      { label: '收件工作区', kind: 'group' },
      { label: '批量核对', path: '/app/batch-review', page: 'batch-review', kind: 'parent' },
      { label: '任务 #77', kind: 'current' },
    ]);
    expect(getPathBreadcrumb('/admin/dns-providers/9', zhCN, admin)).toEqual([
      { label: '管理后台', path: '/admin/overview', page: 'admin-overview', kind: 'root' },
      { label: '域名与 DNS', path: '/admin/domains/pool', page: 'admin-site-domains', kind: 'hub' },
      { label: 'DNS 服务商', path: '/admin/dns-providers', page: 'dns-providers', kind: 'parent' },
      { label: '账号 #9', kind: 'current' },
    ]);
    expect(getPathBreadcrumb('/admin/dns-providers/9/zones/cf-zone-1/records', zhCN, admin)).toEqual([
      { label: '管理后台', path: '/admin/overview', page: 'admin-overview', kind: 'root' },
      { label: '域名与 DNS', path: '/admin/domains/pool', page: 'admin-site-domains', kind: 'hub' },
      { label: 'DNS 服务商', path: '/admin/dns-providers', page: 'dns-providers', kind: 'parent' },
      { label: '账号 #9', path: '/admin/dns-providers/9', page: 'dns-providers', kind: 'parent' },
      { label: '区域记录 · cf-zone-1', kind: 'current' },
    ]);

    // 403 无权管理页展示目标路径真实标题（绝不失真为投影旧 Page 标题），并提供可点击的有权入口
    const ordersOnly = userOf('admin', { admin_permissions: ['orders'] });
    expect(
      getPathBreadcrumb('/admin/billing/payments', zhCN, ordersOnly, { forbidden: true })
    ).toEqual([
      { label: '管理后台', path: '/admin/billing/orders', page: 'admin-orders', kind: 'root' },
      { label: '商业与计费', path: '/admin/billing/orders', page: 'admin-orders', kind: 'hub' },
      { label: '支付配置', kind: 'current' },
    ]);
  });

  it('preserves page titles, domain naming and existing product copy', () => {
    expect(zhCN.page['domain-management']).toBe('我的域名');
    expect(zhCN.page['admin-site-domains']).toBe('域名管理');
    expect(zhCN.page['admin-domains']).toBe('域名健康');
    expect(zhCN.domains.adminDesc).toContain('跨用户健康');
    expect(zhCN.domains.adminDesc).not.toMatch(/病情/);
    expect(zhCN.dashboard.messagesTotal).toBe('存储邮件数量');
    expect(zhCN.dashboard.messagesTotal).not.toMatch(/储存/);
    expect(zhCN.admin.plans.desc).not.toMatch(/QuotaJSON|后续会按/);
    expect(zhCN.admin.plans.fieldQuota).toBe('配额');
    expect(zhCN.admin.plans.fieldQuotaJson).toBe('配额明细');
    expect(zhCN.admin.plans.fieldQuotaJson).not.toMatch(/JSON/);
    expect(zhCN.admin.orders.desc).not.toMatch(/manual_review/);
    expect(zhCN.adminPlaceholders.inventoryEmpty).toBe('当前页暂无号池库存');
  });
});

describe('mailPlaneNavFlags', () => {
  it('defaults both planes to open when settings have not loaded', () => {
    expect(mailPlaneNavFlags(undefined)).toEqual({
      domainEnabled: true,
      advancedEnabled: true,
    });
  });

  it('keeps the domain inbox available when advanced mail is closed', () => {
    expect(
      mailPlaneNavFlags({
        domain_enabled: true,
        advanced_enabled: false,
        families: [],
      })
    ).toEqual({ domainEnabled: true, advancedEnabled: false });
  });
});
