import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../api';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore, type Page } from '../../store';
import { Sidebar } from './Sidebar';

vi.mock('framer-motion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('framer-motion')>()),
  useReducedMotion: () => true,
}));

const user: User = {
  id: 1,
  role: 'user',
  nickname: 'tester',
  email: 'tester@example.test',
  enabled: true,
  daily_limit: 100,
  total_limit: 1000,
  used_today: 0,
  total_used: 0,
  public_mailbox_created: 0,
  public_mailbox_today: 0,
  private_mailbox_created: 0,
  created_at: '2026-01-01T00:00:00Z',
};

function AdminSidebar({ dirty = false }: { dirty?: boolean }) {
  const page = useAppStore((state) => state.page);
  useDirtyNavigationGuard(dirty && page === 'admin-dns', 'Discard draft?');
  return <Sidebar user={{ ...user, role: 'admin', is_root: true }} visiblePage={page} />;
}

describe('Sidebar', () => {
  let root: Root;
  let container: HTMLElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient();
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true,
    });
    window.history.replaceState(null, '', '#/dashboard');
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      page: 'dashboard',
      language: 'zh-CN',
      sidebarCollapsed: false,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    window.history.replaceState(null, '', '/');
    useAppStore.setState(useAppStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderSidebar(element: React.ReactNode) {
    act(() => root.render(<QueryClientProvider client={client}>{element}</QueryClientProvider>));
  }

  function buttons(selector: string) {
    return Array.from(container.querySelectorAll<HTMLButtonElement>(selector));
  }

  function click(label: string) {
    const button = buttons('button').find(
      (item) => (item.getAttribute('aria-label') ?? item.textContent) === label
    );
    expect(button, label).toBeDefined();
    act(() => button!.click());
  }

  function expectActive(label: string, page: Page) {
    expect(useAppStore.getState().page).toBe(page);
    expect(buttons('.nav-item[aria-current="page"]').map((item) => item.textContent)).toEqual([
      label,
    ]);
    expect(container.querySelectorAll('.nav-active-pill')).toHaveLength(1);
  }

  it('uses the authorized page instead of an untrusted hash and keeps user shortcuts outside the scroller', () => {
    useAppStore.setState({ page: 'admin-dns' });
    renderSidebar(<Sidebar user={user} visiblePage="dashboard" />);
    expect(container.querySelector('.sidebar-mode-switcher')).toBeNull();
    // 5 个主静态分组（工作台/收件工作区/资产与连接/套餐与账单/开发集成），16 个已交付平铺主项 + 底栏 3 项（常见问题 + 意见反馈 + 账号设置）
    expect(container.querySelectorAll('.sidebar-nav-group')).toHaveLength(5);
    expect(buttons('.sidebar-nav .nav-item')).toHaveLength(16);
    expect(container.querySelector('.sidebar-nav .sidebar-footer')).toBeNull();
    expect(buttons('.sidebar-footer .nav-item').map((item) => item.textContent)).toEqual([
      '常见问题',
      '意见反馈',
      '账号设置',
    ]);
    expect(buttons('[aria-current="page"]')[0].textContent).toBe('仪表盘');
  });

  it('keeps the mobile drawer open when a draft blocks the FAQ link', () => {
    window.history.replaceState(null, '', '/#/dashboard');
    useAppStore.setState({ mobileSidebarOpen: true });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    function DraftSidebar() {
      useDirtyNavigationGuard(true, 'Discard draft?');
      return <Sidebar user={user} visiblePage="dashboard" />;
    }
    renderSidebar(<DraftSidebar />);
    click('常见问题');
    expect(window.location.hash).toBe('#/dashboard');
    expect(useAppStore.getState().mobileSidebarOpen).toBe(true);
    click('常见问题');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/faq');
    expect(useAppStore.getState().mobileSidebarOpen).toBe(false);
  });

  it('hides closed mail planes, not external accounts or flat billing entries', () => {
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: false,
      advanced_enabled: false,
    });
    renderSidebar(<Sidebar user={user} visiblePage="billing" />);
    expect(buttons('.sidebar-nav .nav-item')).toHaveLength(14);
    expect(container.textContent).toContain('外部邮箱');
    expect(container.textContent).toContain('套餐定价');
    expect(container.textContent).toContain('个人账单');
    expect(container.textContent).toContain('兑换中心');
    expect(container.textContent).not.toContain('域名邮箱');
    expect(container.textContent).not.toContain('高级邮箱');
    expect(buttons('.sidebar-nav [aria-current="page"]')[0].textContent).toBe('个人账单');
    click('套餐定价');
    expect(window.location.pathname).toBe('/app/pricing');
    expect(window.location.hash).toBe('');
  });

  it('switches between 16+3 flat workspace items and 10 delivered admin entries, restores each mode and highlights the hub for deep links', () => {
    renderSidebar(<AdminSidebar />);
    expect(buttons('.sidebar-mode-option[aria-pressed="true"]')[0].textContent).toBe('工作台');
    expect(buttons('.nav-item')).toHaveLength(19);
    act(() => useAppStore.getState().setPage('redeem'));
    expectActive('兑换中心', 'redeem');
    click('管理后台');
    expectActive('运营概览', 'admin-overview');
    // T15 交付 A02 任务中心后，Root 运行时展示全部 10 个管理入口（运营概览紧接任务中心）
    expect(buttons('.sidebar-nav .nav-item')).toHaveLength(10);
    expect(buttons('.sidebar-nav .nav-item').map((b) => b.textContent)).toEqual([
      '运营概览',
      '任务中心',
      '邮件供给',
      '域名与 DNS',
      '捐域激励',
      '用户与额度',
      '商业与计费',
      '用户沟通',
      '风控与治理',
      '站点设置',
    ]);
    expect(container.querySelector('.sidebar-footer, [aria-expanded], [aria-haspopup]')).toBeNull();
    click('域名与 DNS');
    expectActive('域名与 DNS', 'admin-site-domains');
    act(() => useAppStore.getState().setPage('dns-providers'));
    expectActive('域名与 DNS', 'dns-providers');
    click('工作台');
    expectActive('兑换中心', 'redeem');
    click('管理后台');
    expectActive('域名与 DNS', 'dns-providers');
  });

  it('exposes one localized mode shortcut on the collapsed rail and never opens a flyout', () => {
    useAppStore.setState({ language: 'en-US', sidebarCollapsed: true });
    renderSidebar(<AdminSidebar />);
    expect(buttons('.sidebar-mode-switcher button')).toHaveLength(1);
    expect(buttons('.sidebar-mode-quick')[0].title).toBe('Switch to Admin');
    expect(buttons('.nav-item[title][aria-label]')).toHaveLength(19);
    click('Switch to Admin');
    expect(buttons('.sidebar-mode-quick')[0].title).toBe('Switch to Workspace');
    expect(buttons('.nav-item[title][aria-label]')).toHaveLength(10);
    click('Domains & DNS');
    expectActive('Domains & DNS', 'admin-site-domains');
    expect(document.querySelector('[role="menu"], .sidebar-flyout')).toBeNull();
    click('Switch to Workspace');
    expectActive('Dashboard', 'dashboard');
  });

  it('renders Scheme A brand header with collapse toggle and single 36x36 collapsed expand button', () => {
    renderSidebar(<AdminSidebar />);
    expect(container.querySelector('.sidebar-header .sidebar-brand-name')?.textContent).toBe('JoveMail');
    expect(container.querySelector('.sidebar-collapse-btn')?.getAttribute('aria-label')).toBe('收起侧边栏');
    expect(container.querySelector('.sidebar-collapsed-toggle')).toBeNull();

    // 在非首页点击品牌区回到当前视角首页
    act(() => useAppStore.getState().setPage('domain-management'));
    click('JoveMail');
    expectActive('仪表盘', 'dashboard');

    // 点击折叠键收起侧栏，展开按钮替换品牌区成为唯一 36x36 槽位
    click('收起侧边栏');
    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
    expect(container.querySelector('.sidebar-brand')).toBeNull();
    expect(container.querySelector('.sidebar-collapsed-toggle')?.getAttribute('aria-label')).toBe('展开侧边栏');

    click('展开侧边栏');
    expect(useAppStore.getState().sidebarCollapsed).toBe(false);
    expect(container.querySelector('.sidebar-brand-name')?.textContent).toBe('JoveMail');
  });

  it('keeps a cancelled draft in the same drawer and closes after successful or same-page selections', () => {
    window.history.replaceState(null, '', '#/admin-dns');
    useAppStore.setState({ page: 'admin-dns', sidebarCollapsed: true, mobileSidebarOpen: true });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderSidebar(<AdminSidebar dirty />);
    expect(buttons('.sidebar-mode-option')).toHaveLength(2);
    click('工作台');
    click('邮件供给');
    expect(confirm).toHaveBeenCalledTimes(2);
    expectActive('域名与 DNS', 'admin-dns');
    expect(window.location.hash).toBe('#/admin-dns');
    expect(useAppStore.getState().mobileSidebarOpen).toBe(true);
    confirm.mockReturnValue(true);
    click('工作台');
    expectActive('仪表盘', 'dashboard');
    expect(useAppStore.getState().mobileSidebarOpen).toBe(false);
    act(() => useAppStore.getState().openMobileSidebar());
    click('仪表盘');
    expect(useAppStore.getState().mobileSidebarOpen).toBe(false);
    act(() => useAppStore.getState().openMobileSidebar());
    click('意见反馈');
    expectActive('意见反馈', 'feedback');
    expect(container.querySelector('.sidebar-overlay')).toBeNull();
  });

  it('T02-H3: returns to canonical parent list from D01-D04 and transitional sub-routes when clicking active sidebar item or brand logo', () => {
    // 1. D01 /app/batch-review/new -> 点击已高亮的「批量核对」应返回 /app/batch-review
    window.history.replaceState(null, '', '/app/batch-review/new');
    useAppStore.setState({ page: 'batch-review' });
    renderSidebar(<Sidebar user={user} visiblePage="batch-review" />);
    click('批量核对');
    expect(window.location.pathname).toBe('/app/batch-review');

    // 2. D02 /app/batch-review/123 -> 点击「批量核对」应返回 /app/batch-review
    window.history.replaceState(null, '', '/app/batch-review/123');
    click('批量核对');
    expect(window.location.pathname).toBe('/app/batch-review');

    // 3. 已交付主页面 /app/tasks：activePath="/app/tasks" 高亮「任务中心」，点击品牌 Logo 与「仪表盘」均可回到 /app/dashboard
    window.history.replaceState(null, '', '/app/tasks');
    useAppStore.setState({ page: 'dashboard' });
    renderSidebar(<Sidebar user={user} visiblePage="dashboard" activePath="/app/tasks" />);
    expect(buttons('.nav-item[aria-current="page"]').map((item) => item.textContent)).toEqual([
      '任务中心',
    ]);
    click('JoveMail');
    expect(window.location.pathname).toBe('/app/dashboard');

    window.history.replaceState(null, '', '/app/tasks');
    renderSidebar(<Sidebar user={user} visiblePage="dashboard" activePath="/app/tasks" />);
    click('仪表盘');
    expect(window.location.pathname).toBe('/app/dashboard');

    // 4. D03 /admin/dns-providers/9 -> 仅 dns 权限管理员点击侧栏「域名与 DNS」应返回 /admin/dns-providers
    const dnsAdmin: User = { ...user, role: 'admin', is_root: false, admin_permissions: ['dns'] };
    window.history.replaceState(null, '', '/admin/dns-providers/9');
    useAppStore.setState({ page: 'dns-providers', lastAdminPage: 'dns-providers' });
    renderSidebar(<Sidebar user={dnsAdmin} visiblePage="dns-providers" />);
    click('域名与 DNS');
    expect(window.location.pathname).toBe('/admin/dns-providers');
  });

  it('T02-H4: renders mode switcher for transactions-only admin and navigates via dirty guard between workspace and /admin/billing/transactions', () => {
    const txAdmin: User = {
      ...user,
      role: 'admin',
      is_root: false,
      admin_permissions: ['transactions'],
    };
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);

    function TxAdminSidebar({
      visiblePage,
      activePath,
      dirty = false,
    }: {
      visiblePage: Page;
      activePath?: string;
      dirty?: boolean;
    }) {
      useDirtyNavigationGuard(dirty, 'Discard draft?');
      return <Sidebar user={txAdmin} visiblePage={visiblePage} activePath={activePath} />;
    }

    // 工作台下：可见切换器，且点击「管理后台」走草稿守卫进入 /admin/billing/transactions
    window.history.replaceState(null, '', '/app/dashboard');
    useAppStore.setState({ page: 'dashboard', lastWorkspacePage: 'dashboard' });
    renderSidebar(<TxAdminSidebar visiblePage="dashboard" activePath="/app/dashboard" dirty />);
    expect(container.querySelector('.sidebar-mode-switcher')).not.toBeNull();

    click('管理后台');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/app/dashboard');

    click('管理后台');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/admin/billing/transactions');

    // 处于 /admin/billing/transactions（管理视角）时：展示「商业与计费」、高亮 aria-current="page" 且指向 /admin/billing/transactions（绝不误跳 orders）
    renderSidebar(
      <TxAdminSidebar visiblePage="admin-orders" activePath="/admin/billing/transactions" />
    );
    expect(container.querySelector('.sidebar-mode-switcher')).not.toBeNull();
    const txSidebarBtn = container.querySelector<HTMLButtonElement>(
      'button[data-nav-path="/admin/billing/transactions"]'
    );
    expect(txSidebarBtn).not.toBeNull();
    expect(txSidebarBtn?.textContent).toBe('商业与计费');
    expect(txSidebarBtn?.getAttribute('aria-current')).toBe('page');
    click('商业与计费');
    expect(window.location.pathname).toBe('/admin/billing/transactions');
    click('工作台');
    expect(window.location.pathname).toBe('/app/dashboard');
  });

  it('T04: falls back to firstPermittedAdminPath when remembered admin path is revoked and reveals mode switcher on live re-grant', () => {
    // 上次访问过 /admin/billing/orders，随后被撤掉 orders 仅保留 users
    useAppStore.setState({
      page: 'dashboard',
      lastWorkspacePage: 'dashboard',
      lastWorkspacePath: '/app/dashboard',
      lastAdminPage: 'admin-orders',
      lastAdminPath: '/admin/billing/orders',
    });
    const usersOnly: User = {
      ...user,
      role: 'admin',
      is_root: false,
      admin_permissions: ['users'],
    };
    renderSidebar(<Sidebar user={usersOnly} visiblePage="dashboard" activePath="/app/dashboard" />);
    click('管理后台');
    expect(window.location.pathname).toBe('/admin/users');

    // 普通用户无切换器 -> 同会话重授 announcements 后无需重载即恢复切换器并进入 /admin/announcements
    renderSidebar(<Sidebar user={user} visiblePage="dashboard" activePath="/app/dashboard" />);
    expect(container.querySelector('.sidebar-mode-switcher')).toBeNull();

    const grantedAnnouncements: User = {
      ...user,
      role: 'admin',
      is_root: false,
      admin_permissions: ['announcements'],
    };
    renderSidebar(
      <Sidebar user={grantedAnnouncements} visiblePage="dashboard" activePath="/app/dashboard" />
    );
    expect(container.querySelector('.sidebar-mode-switcher')).not.toBeNull();
    click('管理后台');
    expect(window.location.pathname).toBe('/admin/announcements');
  });
});
