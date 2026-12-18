import { describe, expect, it } from 'vitest';
import type { User } from './api';
import {
  findHubByPage,
  getCommandPaletteEntries,
  getConsoleNavSections,
  getPageBreadcrumb,
  isAdminConsolePage,
  modeOfPage,
  type MailPlaneNavFlags,
  type NavItem,
} from './components/layout/navArchitecture';
import { pageTitle } from './components/layout/navGroups';
import { adminPageIds } from './features/admin/pageIds';
import { mailPlaneNavFlags } from './hooks/useMailPlanes';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';
import type { Page } from './store';

function userOf(role: User['role']): User {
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
  };
}

const user = userOf('user');
const admin = { ...userOf('admin'), is_root: true };

it('limits delegated navigation to granted leaves, including secondary tabs', () => {
  const delegate = { ...userOf('admin'), admin_permissions: ['inventory', 'orders'] };
  const sections = getConsoleNavSections(delegate, 'admin', zhCN);
  const allowed = ['admin-remote-pools', 'admin-orders'];
  expect(sections.mainGroups.flatMap((group) => group.items.map((item) => item.page))).toEqual(allowed);
  expect(getCommandPaletteEntries(delegate, zhCN).filter((item) => isAdminConsolePage(item.page)).map((item) => item.page)).toEqual(allowed);
  expect(findHubByPage('admin-orders', zhCN, delegate)?.tabs.map((tab) => tab.page)).toEqual(['admin-orders']);
  expect(findHubByPage('admin-plans', zhCN, delegate)).toBeNull();
  expect(getConsoleNavSections(userOf('admin'), 'admin', zhCN).mainGroups).toEqual([]);
  expect(getConsoleNavSections({ ...user, is_root: true }, 'admin', zhCN).mainGroups).toEqual([]);
});
const workspaceGroups: Page[][] = [
  ['dashboard'],
  ['inbox', 'advanced-mailboxes', 'batch-review'],
  ['domain-management', 'external-accounts', 'share-links', 'pricing'],
  ['api-keys', 'webhooks', 'extractor-rules', 'api-docs'],
];
const workspacePages: Page[] = [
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
  'webhooks',
  'extractor-rules',
  'api-docs',
  'feedback',
];
const adminPages: Page[] = [
  ...adminPageIds,
  'users',
  'admin-oauth',
  'announcements',
  'dns-providers',
];

function pages(items: NavItem[]) {
  return items.map((item) => item.page);
}

describe('console navigation', () => {
  it('keeps twelve primary workspace destinations (with billing in assets) and one footer shortcut for both roles', () => {
    const workspace = getConsoleNavSections(user, 'workspace', zhCN);
    expect(getConsoleNavSections(admin, 'workspace', zhCN)).toEqual(workspace);
    expect(workspace.mainGroups.map(({ title }) => title)).toEqual([
      '总览',
      '收件工作区',
      '资产与连接',
      '开发集成',
    ]);
    expect(workspace.mainGroups.map(({ items }) => pages(items))).toEqual(workspaceGroups);
    expect(workspace.footerItems).toMatchObject([
      { page: 'feedback', label: '反馈与支持' },
    ]);
  });

  it('keeps all admin routes out of the user sidebar and palette, including DNS providers', () => {
    expect(getConsoleNavSections(user, 'admin', zhCN)).toEqual({ mainGroups: [], footerItems: [] });
    const commands = getCommandPaletteEntries(user, zhCN);
    expect(pages(commands)).toEqual(workspacePages);
    expect(commands).toHaveLength(15);
    for (const page of workspacePages) {
      expect(isAdminConsolePage(page)).toBe(false);
      expect(modeOfPage(page)).toBe('workspace');
    }
    for (const page of adminPages) {
      expect(isAdminConsolePage(page)).toBe(true);
      expect(modeOfPage(page)).toBe('admin');
    }
    expect(isAdminConsolePage('admin-unknown')).toBe(false);
  });

  it('shows eight flat admin destinations pointing to the first tab or standalone page', () => {
    const { mainGroups, footerItems } = getConsoleNavSections(admin, 'admin', zhCN);
    expect(footerItems).toEqual([]);
    expect(mainGroups).toHaveLength(1);
    expect(mainGroups[0].items).toMatchObject([
      { page: 'admin-overview', label: '运营概览' },
      { page: 'admin-mail-planes', label: '邮件供给' },
      { page: 'admin-site-domains', label: '域名与 DNS' },
      { page: 'admin-domain-rewards', label: '捐域激励' },
      { page: 'users', label: '用户与额度' },
      { page: 'admin-plans', label: '商业与计费' },
      { page: 'admin-feedback', label: '风控与治理' },
      { page: 'admin-oauth', label: '站点设置' },
    ]);
    for (const item of mainGroups[0].items) expect(item).not.toHaveProperty('items');
    expect(findHubByPage('admin-overview', zhCN)).toBeNull();
    expect(findHubByPage('admin-mail-planes', zhCN)?.label).toBe('邮件供给');
    expect(findHubByPage('admin-domain-rewards', zhCN)).toBeNull();
  });

  it('maps all 20 tabs back to their hub in the specified order', () => {
    const hubs: [string, Page[], string[]][] = [
      ['套餐与账单', ['pricing', 'billing', 'redeem'], ['套餐定价', '订单与余额', 'CDK 兑换']],
      ['邮件供给', ['admin-mail-planes', 'admin-remote-pools'], ['渠道配置', '号池库存']],
      [
        '域名与 DNS',
        ['admin-site-domains', 'admin-domains', 'admin-dns', 'dns-providers'],
        ['公开域池', '域名健康', 'DNS 检查', 'DNS 服务商'],
      ],
      ['用户与额度', ['users', 'admin-quota-alerts'], ['用户管理', '额度告警']],
      [
        '商业与计费',
        ['admin-plans', 'admin-orders', 'admin-cdk'],
        ['套餐配置', '订单核销', 'CDK 管理'],
      ],
      [
        '风控与治理',
        ['admin-feedback', 'admin-share-links', 'admin-webhooks', 'admin-audit'],
        ['反馈处理', '分享链接治理', 'Webhook 治理', '审计日志'],
      ],
      ['站点设置', ['admin-oauth', 'announcements'], ['登录设置', '公告通知']],
    ];
    const ids = new Set<string>();
    for (const [label, tabs, labels] of hubs) {
      const hub = findHubByPage(tabs[0], zhCN);
      expect(hub?.label).toBe(label);
      expect(hub?.tabs.map((tab) => tab.page)).toEqual(tabs);
      expect(hub?.tabs.map((tab) => tab.label)).toEqual(labels);
      if (hub) ids.add(hub.id);
      for (const tab of tabs) expect(findHubByPage(tab, zhCN)).toEqual(hub);
    }
    expect(ids.size).toBe(7);
  });

  it('lists each of the 34 destinations once with matching localized titles and hub labels', () => {
    for (const text of [zhCN, enUS]) {
      const entries = getCommandPaletteEntries(admin, text);
      expect(entries).toHaveLength(34);
      expect(new Set(pages(entries))).toEqual(new Set([...workspacePages, ...adminPages]));
      expect(entries.filter((entry) => entry.hubLabel)).toHaveLength(20);
      for (const entry of entries) {
        const hub = findHubByPage(entry.page, text);
        expect(entry.label).toBe(pageTitle(entry.page, text));
        expect(entry.groupTitle).toBeTruthy();
        expect(entry.hubLabel).toBe(hub?.label);
        if (hub)
          expect(hub.tabs).toContainEqual({
            page: entry.page,
            label: entry.label,
            icon: entry.icon,
          });
        if (text === enUS) {
          expect([entry.label, entry.groupTitle, entry.hubLabel].join(' ')).not.toMatch(
            /\p{Script=Han}/u
          );
        }
      }
    }
    expect(findHubByPage('dns-providers', enUS)?.label).toBe('Domains & DNS');
    expect(pageTitle('dns-providers', enUS)).toBe('DNS Providers');
    expect(pageTitle('admin-orders', enUS)).toBe('Order Review');
  });

  it('gates each mail plane in the sidebar and palette without hiding assets or admin pages', () => {
    const cases: [MailPlaneNavFlags, Page[]][] = [
      [{ domainEnabled: false }, ['inbox']],
      [{ advancedEnabled: false }, ['advanced-mailboxes']],
      [{ domainEnabled: false, advancedEnabled: false }, ['inbox', 'advanced-mailboxes']],
    ];
    for (const [planes, hidden] of cases) {
      const { mainGroups } = getConsoleNavSections(user, 'workspace', zhCN, planes);
      expect(mainGroups.every((group) => group.items.length > 0)).toBe(true);
      expect(pages(mainGroups.flatMap((group) => group.items))).toEqual(
        workspaceGroups.flat().filter((page) => !hidden.includes(page))
      );
      const commands = getCommandPaletteEntries(admin, zhCN, planes);
      expect(new Set(pages(commands))).toEqual(
        new Set([...workspacePages.filter((page) => !hidden.includes(page)), ...adminPages])
      );
    }
  });

  it('builds structured 2-to-3 level breadcrumbs for workspace, hubs, and admin pages', () => {
    expect(getPageBreadcrumb('dashboard', zhCN)).toEqual([
      { label: '工作台', page: undefined, kind: 'root' },
      { label: '仪表盘', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('domain-management', zhCN)).toEqual([
      { label: '工作台', page: 'dashboard', kind: 'root' },
      { label: '资产与连接', kind: 'group' },
      { label: '我的域名', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('pricing', zhCN)).toEqual([
      { label: '工作台', page: 'dashboard', kind: 'root' },
      { label: '套餐与账单', page: undefined, kind: 'hub' },
      { label: '套餐定价', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('redeem', zhCN)).toEqual([
      { label: '工作台', page: 'dashboard', kind: 'root' },
      { label: '套餐与账单', page: 'pricing', kind: 'hub' },
      { label: 'CDK 兑换', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('feedback', zhCN)).toEqual([
      { label: '工作台', page: 'dashboard', kind: 'root' },
      { label: '反馈与支持', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('admin-overview', zhCN)).toEqual([
      { label: '管理后台', page: undefined, kind: 'root' },
      { label: '运营概览', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('dns-providers', zhCN)).toEqual([
      { label: '管理后台', page: 'admin-overview', kind: 'root' },
      { label: '域名与 DNS', page: 'admin-site-domains', kind: 'hub' },
      { label: 'DNS 服务商', kind: 'current' },
    ]);
    expect(getPageBreadcrumb('dns-providers', enUS)).toEqual([
      { label: 'Admin', page: 'admin-overview', kind: 'root' },
      { label: 'Domains & DNS', page: 'admin-site-domains', kind: 'hub' },
      { label: 'DNS Providers', kind: 'current' },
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
