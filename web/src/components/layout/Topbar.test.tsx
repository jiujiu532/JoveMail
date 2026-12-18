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
vi.mock('../../pages/UserProfileDialog', () => ({ UserProfileDialog: () => null }));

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
    expect(items).toEqual(['管理后台', '域名与 DNS', 'DNS 检查']);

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
    expect(window.location.pathname).toBe('/home');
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
    expect(window.location.pathname).toBe('/home');
    window.history.replaceState(null, '', '/');
  });

  it('renders the account popover header card as static non-interactive block without duplicating profile button', () => {
    renderTopbar('dashboard');
    const trigger = container.querySelector<HTMLButtonElement>('.header-account-btn')!;
    act(() => trigger.click());

    const card = container.querySelector('.header-account-card');
    expect(card).not.toBeNull();
    expect(card?.tagName).toBe('DIV');
    expect(card?.getAttribute('role')).toBeNull();

    const menuItems = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const profileItems = menuItems.filter((btn) => btn.textContent?.includes('个人资料'));
    expect(profileItems).toHaveLength(1);
  });
});
