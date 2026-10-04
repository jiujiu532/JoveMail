import { describe, expect, it } from 'vitest';
import type { User } from './api';
import { isNavBranch, navGroups } from './components/layout/navGroups';
import { mailPlaneNavFlags } from './hooks/useMailPlanes';
import zhCN from './locales/zh-CN';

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
    created_at: ''
  };
}

function leafPages(groups: ReturnType<typeof navGroups>) {
  return groups.flatMap((group) =>
    group.items.flatMap((item) => (isNavBranch(item) ? item.items.map((child) => child.page) : [item.page]))
  );
}

describe('navGroups three mail planes', () => {
  it('shows the three planes, my domains, share links, external accounts, and feedback for a regular user', () => {
    const pages = leafPages(navGroups(userOf('user'), zhCN));
    expect(pages).toContain('inbox');
    expect(pages).toContain('advanced-mailboxes');
    expect(pages).toContain('public-mailboxes');
    expect(pages).toContain('domain-management');
    expect(pages).toContain('share-links');
    expect(pages).toContain('external-accounts');
    expect(pages).toContain('feedback');
    expect(pages).toContain('redeem');
    expect(pages).not.toContain('dns-providers');
    expect(pages).not.toContain('gmail-mailboxes');
    expect(pages).not.toContain('outlook-mailboxes');
    expect(pages).not.toContain('admin-mail-planes');
    expect(pages).not.toContain('admin-temp-mail-sources');
  });

  it('hides advanced and public when those planes are closed, but keeps external accounts', () => {
    const pages = leafPages(
      navGroups(userOf('user'), zhCN, { advancedEnabled: false, publicEnabled: false })
    );
    expect(pages).not.toContain('advanced-mailboxes');
    expect(pages).not.toContain('public-mailboxes');
    expect(pages).toContain('inbox');
    expect(pages).toContain('external-accounts');
  });

  it('hides domain mail when that plane is closed, but keeps dashboard', () => {
    const pages = leafPages(navGroups(userOf('user'), zhCN, { domainEnabled: false }));
    expect(pages).not.toContain('inbox');
    expect(pages).toContain('dashboard');
    expect(pages).toContain('advanced-mailboxes');
  });

  it('keeps admin mail-resource groups collapsed and names site inventory separately from my domains', () => {
    const groups = navGroups(userOf('admin'), zhCN);
    const adminGroup = groups.find((group) => group.title === zhCN.nav.admin);
    expect(adminGroup).toBeDefined();
    const mailResources = adminGroup?.items.find(
      (item) => isNavBranch(item) && item.label === zhCN.nav.adminMailResources
    );
    expect(mailResources && isNavBranch(mailResources) ? mailResources.defaultOpen : true).toBe(false);
    const pages = leafPages(groups);
    expect(pages).toContain('admin-mail-planes');
    expect(pages).toContain('admin-remote-pools');
    expect(pages).toContain('admin-site-domains');
    expect(pages).toContain('admin-domain-rewards');
    expect(pages).toContain('admin-temp-mail-sources');
    expect(pages).toContain('admin-cdk');
    expect(pages).toContain('admin-feedback');
    expect(pages).toContain('admin-domains');
    expect(pages).toContain('domain-management');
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
    expect(zhCN.adminPlaceholders.inventoryEmpty).toMatch(/Gmail/);
  });
});

describe('mailPlaneNavFlags', () => {
  it('defaults both planes to open when settings have not loaded', () => {
    expect(mailPlaneNavFlags(undefined)).toEqual({
      domainEnabled: true,
      advancedEnabled: true,
      publicEnabled: true
    });
  });

  it('hides advanced and public when the API reports them closed', () => {
    expect(mailPlaneNavFlags({
      domain_enabled: true,
      advanced_enabled: false,
      public_enabled: false,
      families: []
    })).toEqual({ domainEnabled: true, advancedEnabled: false, publicEnabled: false });
  });
});
