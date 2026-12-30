import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../api';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { useAppStore, type Page } from '../../store';
import { Topbar } from './Topbar';

vi.mock('./NotificationBell', () => ({ NotificationBell: () => null }));
vi.mock('./PublicHeaderTools', () => ({ PublicHeaderTools: () => null }));
vi.mock('./HeaderVersionCheck', () => ({ HeaderVersionCheck: () => null }));

const adminUser: User = {
  id: 1,
  role: 'admin', is_root: true,
  nickname: 'admin',
  email: 'admin@example.test',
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

function TopbarHarness({ dirty = false }: { dirty?: boolean }) {
  const page = useAppStore((state) => state.page);
  useDirtyNavigationGuard(dirty && page === 'admin-dns', 'Discard draft?');
  return <Topbar user={adminUser} page={page} />;
}

describe('Topbar breadcrumb', () => {
  let root: Root;
  let container: HTMLElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient();
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      page: 'domain-management',
      language: 'zh-CN',
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    useAppStore.setState(useAppStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderTopbar(page: Page, dirty = false) {
    useAppStore.setState({ page });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <TopbarHarness dirty={dirty} />
        </QueryClientProvider>
      );
    });
  }

  it('renders clean workspace group breadcrumb without duplicating the brand name', () => {
    renderTopbar('domain-management');
    expect(container.querySelector('.app-header-brand')).toBeNull();
    const items = Array.from(container.querySelectorAll('.app-header-breadcrumb-item')).map(
      (node) => node.textContent
    );
    expect(items).toEqual(['工作台', '资产与连接', '我的域名']);
    expect(container.querySelector('.app-header-breadcrumb-current')?.getAttribute('aria-current')).toBe('page');
    // 静态分组段不可点击，根段可点回仪表盘
    expect(container.querySelector('.app-header-breadcrumb-item-group button')).toBeNull();
    const rootBtn = container.querySelector<HTMLButtonElement>('.app-header-breadcrumb-item-root button')!;
    act(() => rootBtn.click());
    expect(useAppStore.getState().page).toBe('dashboard');
  });

  it('navigates via root and hub breadcrumb links and respects dirty draft guard', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderTopbar('admin-dns', true);
    const items = Array.from(container.querySelectorAll('.app-header-breadcrumb-item')).map(
      (node) => node.textContent
    );
    expect(items).toEqual(['管理后台', '域名与 DNS', '巡检记录']);

    const hubBtn = container.querySelector<HTMLButtonElement>('.app-header-breadcrumb-item-hub button')!;
    const rootBtn = container.querySelector<HTMLButtonElement>('.app-header-breadcrumb-item-root button')!;
    act(() => hubBtn.click());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().page).toBe('admin-dns');

    confirm.mockReturnValue(true);
    act(() => hubBtn.click());
    expect(useAppStore.getState().page).toBe('admin-site-domains');

    act(() => rootBtn.click());
    expect(useAppStore.getState().page).toBe('admin-overview');
  });

  it('T04.1: renders clickable parent return breadcrumbs on D01–D04 sub-pages and real titles on 403 admin routes', () => {
    // D02 /app/batch-review/77 -> 点击父级「批量核对」直达返回 /app/batch-review
    window.history.replaceState(null, '', '/app/batch-review/77');
    useAppStore.setState({ page: 'batch-review', language: 'zh-CN' });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <Topbar user={adminUser} page="batch-review" activeRoutePath="/app/batch-review/77" />
        </QueryClientProvider>
      );
    });
    expect(
      Array.from(container.querySelectorAll('.app-header-breadcrumb-item')).map((n) => n.textContent)
    ).toEqual(['工作台', '收件工作区', '批量核对', '任务 #77']);
    const parentBtn = container.querySelector<HTMLButtonElement>(
      '.app-header-breadcrumb-item-parent button'
    )!;
    act(() => parentBtn.click());
    expect(window.location.pathname).toBe('/app/batch-review');

    // D04 /admin/dns-providers/9/zones/cf-zone-1/records -> 可返回账号与服务商列表
    window.history.replaceState(null, '', '/admin/dns-providers/9/zones/cf-zone-1/records');
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <Topbar
            user={adminUser}
            page="dns-providers"
            activeRoutePath="/admin/dns-providers/9/zones/cf-zone-1/records"
          />
        </QueryClientProvider>
      );
    });
    expect(
      Array.from(container.querySelectorAll('.app-header-breadcrumb-item')).map((n) => n.textContent)
    ).toEqual(['管理后台', '域名与 DNS', 'DNS 服务商', '账号 #9', '区域记录 · cf-zone-1']);
    const dnsParents = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.app-header-breadcrumb-item-parent button')
    );
    expect(dnsParents).toHaveLength(2);
    act(() => dnsParents[1].click());
    expect(window.location.pathname).toBe('/admin/dns-providers/9');
    act(() => dnsParents[0].click());
    expect(window.location.pathname).toBe('/admin/dns-providers');

    // 403 /admin/billing/payments（仅 orders 管理员）：展示真实目标名称「支付配置」，点击「商业与计费」直达 /admin/billing/orders
    const ordersOnly: User = { ...adminUser, is_root: false, admin_permissions: ['orders'] };
    window.history.replaceState(null, '', '/admin/billing/payments');
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <Topbar
            user={ordersOnly}
            page="admin-orders"
            activeRoutePath="/admin/billing/payments"
            forbiddenRoute
          />
        </QueryClientProvider>
      );
    });
    expect(
      Array.from(container.querySelectorAll('.app-header-breadcrumb-item')).map((n) => n.textContent)
    ).toEqual(['管理后台', '商业与计费', '支付配置']);
    const hubLink = container.querySelector<HTMLButtonElement>(
      '.app-header-breadcrumb-item-hub button'
    )!;
    act(() => hubLink.click());
    expect(window.location.pathname).toBe('/admin/billing/orders');

    // R2-H3: 仅 orders 管理员访问 403 D04 /admin/dns-providers/9/zones/z1/records 时，
    // 「域名与 DNS」「DNS 服务商」「账号 #9」均不可点击，仅「管理后台」根段可点回 /admin/billing/orders
    window.history.replaceState(null, '', '/admin/dns-providers/9/zones/z1/records');
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <Topbar
            user={ordersOnly}
            page="dns-providers"
            activeRoutePath="/admin/dns-providers/9/zones/z1/records"
            forbiddenRoute
          />
        </QueryClientProvider>
      );
    });
    expect(
      Array.from(container.querySelectorAll('.app-header-breadcrumb-item')).map((n) => n.textContent)
    ).toEqual(['管理后台', '域名与 DNS', 'DNS 服务商', '账号 #9', '区域记录 · z1']);
    expect(container.querySelector('.app-header-breadcrumb-item-hub button')).toBeNull();
    expect(container.querySelectorAll('.app-header-breadcrumb-item-parent button')).toHaveLength(0);
    const adminRootLink = container.querySelector<HTMLButtonElement>(
      '.app-header-breadcrumb-item-root button'
    )!;
    act(() => adminRootLink.click());
    expect(window.location.pathname).toBe('/admin/billing/orders');
    window.history.replaceState(null, '', '/');
  });

  it('asks before leaving a dirty page through the avatar menu', () => {
    window.history.replaceState(null, '', '/#/admin-dns');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderTopbar('admin-dns', true);
    act(() => container.querySelector<HTMLButtonElement>('.header-account-btn')!.click());
    const home = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find(item => item.textContent === '首页')!;
    act(() => home().click());
    expect(confirm).toHaveBeenCalledOnce();
    expect(window.location.hash).toBe('#/admin-dns');
    expect(useAppStore.getState().page).toBe('admin-dns');
    act(() => home().click());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/');
    window.history.replaceState(null, '', '/');
  });

  it('checks the draft before logout and does not ask again after the session ends', async () => {
    window.history.replaceState(null, '', '/#/admin-dns');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const fetcher = vi.fn(async (_url: string) => Response.json({ success: true, data: {} }));
    const logoutRequests = () => fetcher.mock.calls.filter(([url]) => url === '/api/auth/logout');
    vi.stubGlobal('fetch', fetcher);
    renderTopbar('admin-dns', true);
    act(() => container.querySelector<HTMLButtonElement>('.header-account-btn')!.click());
    const logout = container.querySelector<HTMLButtonElement>('.header-account-logout')!;
    act(() => logout.click());
    expect(logoutRequests()).toHaveLength(0);
    await act(async () => logout.click());
    expect(logoutRequests()).toHaveLength(1);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/');
    window.history.replaceState(null, '', '/');
  });

  it('renders the account popover header card as static non-interactive block and routes account settings item to /app/account', () => {
    window.history.replaceState(null, '', '/app/dashboard');
    renderTopbar('dashboard');
    const trigger = container.querySelector<HTMLButtonElement>('.header-account-btn')!;
    act(() => trigger.click());

    const card = container.querySelector('.header-account-card');
    expect(card).not.toBeNull();
    expect(card?.tagName).toBe('DIV');
    expect(card?.getAttribute('role')).toBeNull();

    const menuItems = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const accountItems = menuItems.filter((btn) => btn.textContent?.includes('账号设置'));
    expect(accountItems).toHaveLength(1);

    // 点击头像菜单中的「账号设置」直达 W17 /app/account，不再打开旧弹窗
    act(() => accountItems[0].click());
    expect(window.location.pathname).toBe('/app/account');
    expect(container.querySelector('.header-account-popover')).toBeNull();
    window.history.replaceState(null, '', '/');
  });

  it('respects dirty draft guard when clicking account settings in the avatar menu', () => {
    window.history.replaceState(null, '', '/admin/domains/inspections');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderTopbar('admin-dns', true);
    act(() => container.querySelector<HTMLButtonElement>('.header-account-btn')!.click());
    const accountItem = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((item) =>
        item.textContent?.includes('账号设置')
      )!;
    act(() => accountItem().click());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/admin/domains/inspections');
    expect(container.querySelector('.header-account-popover')).not.toBeNull();

    act(() => accountItem().click());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/app/account');
    expect(container.querySelector('.header-account-popover')).toBeNull();
    window.history.replaceState(null, '', '/');
  });
});
