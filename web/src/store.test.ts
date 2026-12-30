import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';

const { toastInfo } = vi.hoisted(() => ({
  toastInfo: vi.fn()
}));

vi.mock('sonner', () => ({
  toast: {
    info: toastInfo
  }
}));

let destroyCurrentSync: (() => void) | undefined;

async function importFreshStore() {
  destroyCurrentSync?.();
  destroyCurrentSync = undefined;
  vi.resetModules();
  const mod = await import('./store');
  destroyCurrentSync = mod.destroyHashSync;
  return mod;
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  toastInfo.mockClear();
});

afterEach(() => {
  destroyCurrentSync?.();
  destroyCurrentSync = undefined;
  vi.restoreAllMocks();
});

describe('app store sidebar defaults', () => {
  it.each(['admin', 'user'] as const)('defaults to expanded for %s without writing a preference', async (role) => {
    const { useAppStore } = await importFreshStore();

    expect(useAppStore.getState().sidebarCollapsed).toBe(false);
    useAppStore.getState().applySidebarRoleDefault(role);
    expect(useAppStore.getState().sidebarCollapsed).toBe(false);
    expect(localStorage.getItem('jovemail.sidebarCollapsed')).toBeNull();
  });

  it.each([true, false])('respects and persists a manual sidebar preference (%s)', async (collapsed) => {
    localStorage.setItem('jovemail.sidebarCollapsed', String(collapsed));
    const { useAppStore } = await importFreshStore();

    useAppStore.getState().applySidebarRoleDefault('admin');
    expect(useAppStore.getState().sidebarCollapsed).toBe(collapsed);
    useAppStore.getState().toggleSidebar();
    useAppStore.getState().applySidebarRoleDefault('user');
    expect(useAppStore.getState().sidebarCollapsed).toBe(!collapsed);
    expect(localStorage.getItem('jovemail.sidebarCollapsed')).toBe(String(!collapsed));
  });
});

describe('public routes and console history', () => {
  it.each([
    '/#home-main', '/login#auth-panel', '/login#/faq', '/faq#getting-started', '/docs#authentication', '/blog/first#intro', '/share/sample#section',
    '/#/share/sample', '/#/faq', '/#/plans', '/#/blog/first', '/#/privacy', '/#/register', '/login#/billing'
  ])('preserves %s on cold start', async (location) => {
    window.history.replaceState(null, '', location);
    await importFreshStore();
    expect(window.location.pathname + window.location.hash).toBe(location);
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('keeps the billing target when a signed-in user opens the login redirect directly', async () => {
    window.history.replaceState(null, '', '/login#/billing');
    const { useAppStore } = await importFreshStore();
    expect(useAppStore.getState().page).toBe('billing');
  });

  it('synchronizes public pushState, console aliases, billing return and actual history traversal', async () => {
    window.history.replaceState(null, '', '/#/admin-dns');
    const { useAppStore } = await importFreshStore();
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const { navigatePublic } = await import('./lib/publicNav');
    const state = useAppStore.getState;
    navigatePublic('/home');
    expect(state().lastAdminPage).toBe('admin-dns');
    navigatePublic('/#/api-keys');
    expect(state().page).toBe('api-keys');
    navigatePublic('/login#/billing');
    navigatePublic('/#/billing');
    expect(state().page).toBe('billing');
    navigatePublic('/faq#getting-started');
    navigatePublic('/#/orders');
    expect(state().page).toBe('billing');
    window.history.back();
    await vi.waitFor(() => expect(window.location.pathname + window.location.hash).toBe('/faq#getting-started'));
    window.history.forward();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/app/billing'));
    expect(window.location.hash).toBe('');
    expect(state().page).toBe('billing');
    expect(toastInfo).not.toHaveBeenCalled();
  });
});

describe('console mode history', () => {
  it.each([
    ['users', '/admin/users'],
    ['announcements', '/admin/announcements'],
    ['admin-oauth', '/admin/settings/oauth'],
    ['dns-providers', '/admin/dns-providers'],
    ['admin-dns', '/admin/domains/inspections'],
  ] as const)(
    'remembers a direct admin entry at %s without changing the workspace default', async (page, expectedPath) => {
      window.history.replaceState(null, '', `#/${page}`);
      const { useAppStore } = await importFreshStore();
      const { switchConsoleMode } = useAppStore.getState();

      expect(useAppStore.getState()).toMatchObject({ page, lastAdminPage: page, lastWorkspacePage: 'dashboard' });
      switchConsoleMode('workspace');
      expect(window.location.pathname).toBe('/app/dashboard');
      expect(window.location.hash).toBe('');
      switchConsoleMode('admin');
      expect(window.location.pathname).toBe(expectedPath);
      expect(window.location.hash).toBe('');
    }
  );

  it('remembers canonical leaves from initial aliases, setPage and browser hash changes', async () => {
    window.history.replaceState(null, '', '#/orders');
    const { useAppStore } = await importFreshStore();
    const { switchConsoleMode, setPage } = useAppStore.getState();
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');
    switchConsoleMode('admin');
    expect(window.location.pathname).toBe('/admin/overview');
    expect(window.location.hash).toBe('');
    setPage('admin-plans');
    switchConsoleMode('workspace');
    expect(window.location.pathname).toBe('/app/billing');
    expect(window.location.hash).toBe('');
    setPage('redeem');
    switchConsoleMode('admin');
    expect(window.location.pathname).toBe('/admin/billing/plans');
    expect(window.location.hash).toBe('');

    window.history.replaceState(null, '', '/#/admin?tab=dns');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(useAppStore.getState()).toMatchObject({
      page: 'admin-dns', lastWorkspacePage: 'redeem', lastAdminPage: 'admin-dns'
    });
    window.history.replaceState(null, '', '/#/domains');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(useAppStore.getState().lastWorkspacePage).toBe('domain-management');
    switchConsoleMode('admin');
    expect(window.location.pathname).toBe('/admin/domains/inspections');
    expect(window.location.hash).toBe('');
  });

  it('tracks back and forward navigation without driving a second hash change', async () => {
    window.history.replaceState(null, '', '#/inbox');
    window.history.pushState(null, '', '#/users');
    const { useAppStore } = await importFreshStore();
    window.history.back();
    await vi.waitFor(() => expect(useAppStore.getState().page).toBe('inbox'));
    expect(useAppStore.getState()).toMatchObject({ lastWorkspacePage: 'inbox', lastAdminPage: 'users' });
    window.history.forward();
    await vi.waitFor(() => expect(useAppStore.getState().page).toBe('users'));
    expect(useAppStore.getState()).toMatchObject({ lastWorkspacePage: 'inbox', lastAdminPage: 'users' });
  });

  it('clears both destinations on logout without persisting them', async () => {
    const { useAppStore } = await importFreshStore();
    const { setPage, logout, switchConsoleMode } = useAppStore.getState();
    setPage('external-accounts');
    setPage('admin-audit');
    logout();
    expect(useAppStore.getState()).toMatchObject({ lastWorkspacePage: 'dashboard', lastAdminPage: 'admin-overview' });
    switchConsoleMode('workspace');
    expect(window.location.pathname).toBe('/app/dashboard');
    expect(window.location.hash).toBe('');
    switchConsoleMode('admin');
    expect(window.location.pathname).toBe('/admin/overview');
    expect(window.location.hash).toBe('');
    expect(localStorage.length).toBe(0);
  });
});

describe('page hash routing for mailbox modules', () => {
  it('aliases legacy remote-connections to advanced-mailboxes', async () => {
    window.location.hash = '#/remote-connections';
    const { pageFromHash } = await importFreshStore();
    expect(pageFromHash()).toBe('advanced-mailboxes');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('aliases legacy Gmail and Outlook hashes to advanced-mailboxes', async () => {
    window.location.hash = '#/gmail-mailboxes';
    const { pageFromHash: pageFromHashGmail } = await importFreshStore();
    expect(pageFromHashGmail()).toBe('advanced-mailboxes');
    expect(toastInfo).not.toHaveBeenCalled();

    window.location.hash = '#/outlook-mailboxes';
    const { pageFromHash: pageFromHashOutlook } = await importFreshStore();
    expect(pageFromHashOutlook()).toBe('advanced-mailboxes');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('keeps inbox as the domain-mail plane', async () => {
    window.location.hash = '#/inbox';
    const { pageFromHash } = await importFreshStore();
    expect(pageFromHash()).toBe('inbox');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('aliases #/orders to billing instead of silently falling to dashboard', async () => {
    window.location.hash = '#/orders';
    const { pageFromHash } = await importFreshStore();
    expect(pageFromHash()).toBe('billing');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it.each(['#/not-a-page', '#/public-mailboxes', '#/admin-temp-mail-sources'])('treats %s as an unknown page', async (hash) => {
    const { resolvePageFromHash } = await importFreshStore();
    expect(resolvePageFromHash(hash)).toEqual({ page: 'dashboard', unknown: true });
  });

  it('rewrites an unknown hash to /app/dashboard and toasts in zh-CN', async () => {
    window.location.hash = '#/not-a-page';
    const { pageFromHash, useAppStore } = await importFreshStore();

    expect(pageFromHash()).toBe('dashboard');
    expect(useAppStore.getState().page).toBe('dashboard');
    expect(window.location.pathname).toBe('/app/dashboard');
    expect(window.location.hash).toBe('');
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(zhCN.common.unknownPage);
  });

  it('toasts the en-US unknown page copy when that language is stored', async () => {
    localStorage.setItem('jovemail.language', 'en-US');
    window.location.hash = '#/not-a-page';
    await importFreshStore();

    expect(window.location.pathname).toBe('/app/dashboard');
    expect(window.location.hash).toBe('');
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(enUS.common.unknownPage);
  });

  it('does not toast empty hash or #/ landing', async () => {
    const { resolvePageFromHash, pageFromHash } = await importFreshStore();

    expect(resolvePageFromHash('')).toEqual({ page: 'dashboard', unknown: false });
    expect(resolvePageFromHash('#')).toEqual({ page: 'dashboard', unknown: false });
    expect(resolvePageFromHash('#/')).toEqual({ page: 'dashboard', unknown: false });
    expect(pageFromHash()).toBe('dashboard');
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('toasts once on later hashchange then ignores the dashboard rewrite', async () => {
    window.location.hash = '#/inbox';
    const { useAppStore } = await importFreshStore();
    toastInfo.mockClear();

    window.location.hash = '#/no-such-page';
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(useAppStore.getState().page).toBe('dashboard');
    expect(window.location.pathname).toBe('/app/dashboard');
    expect(window.location.hash).toBe('');
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(zhCN.common.unknownPage);
  });

  it('T02-M3: defers lastAdminPage writes under active router bridge and honors updateLastPage=false', async () => {
    const { useAppStore, syncProjectedPageFromRoute } = await importFreshStore();
    const { createMemoryHistory } = await import('@tanstack/history');
    const { registerAppRouterBridge } = await import('./lib/routerBridge');
    const memoryHistory = createMemoryHistory({ initialEntries: ['/admin/billing/orders'] });
    registerAppRouterBridge({
      history: memoryHistory,
      navigateHref: (href, opts) => {
        if (opts?.replace) memoryHistory.replace(href, opts.state, { ignoreBlocker: opts.ignoreBlocker });
        else memoryHistory.push(href, opts?.state, { ignoreBlocker: opts?.ignoreBlocker });
      },
    });

    try {
      useAppStore.setState({ page: 'admin-orders', lastAdminPage: 'admin-orders' });

      // 真实路由器下 setPage('users') 仅同步当前页用于 UI/守卫检查，不抢写 lastAdminPage
      useAppStore.getState().setPage('users');
      expect(useAppStore.getState().page).toBe('users');
      expect(useAppStore.getState().lastAdminPage).toBe('admin-orders');

      // 路由层确认无权更新记忆时（如非 overview 管理员进入 /admin/tasks），仅更新 page 不污染 lastAdminPage
      syncProjectedPageFromRoute('admin-overview', { updateLastPage: false });
      expect(useAppStore.getState().page).toBe('admin-overview');
      expect(useAppStore.getState().lastAdminPage).toBe('admin-orders');

      // 路由层确认有权后同步写回 lastAdminPage（即使 page 已相同也能更新）
      useAppStore.getState().setPage('users');
      syncProjectedPageFromRoute('users', { updateLastPage: true });
      expect(useAppStore.getState().lastAdminPage).toBe('users');
      expect(useAppStore.getState().lastAdminPath).toBe('/admin/users');

      // T04/T15: navigatePath 支持直接跳向无独立旧 Page ID 的规范路径（如 /admin/billing/transactions 与 /admin/tasks），
      // 路由确认后仅更新 lastAdminPath，保留既有 lastAdminPage 避免投影页污染
      expect(useAppStore.getState().navigatePath('/admin/billing/transactions')).toBe(true);
      expect(memoryHistory.location.pathname).toBe('/admin/billing/transactions');
      expect(useAppStore.getState().lastAdminPath).toBe('/admin/users');
      syncProjectedPageFromRoute('admin-orders', {
        routePath: '/admin/billing/transactions',
        updateLastPage: true,
      });
      expect(useAppStore.getState().lastAdminPath).toBe('/admin/billing/transactions');
      expect(useAppStore.getState().lastAdminPage).toBe('users');

      expect(useAppStore.getState().navigatePath('/admin/tasks')).toBe(true);
      expect(memoryHistory.location.pathname).toBe('/admin/tasks');
      syncProjectedPageFromRoute('admin-overview', {
        routePath: '/admin/tasks',
        updateLastPage: true,
      });
      expect(useAppStore.getState().lastAdminPath).toBe('/admin/tasks');
      expect(useAppStore.getState().lastAdminPage).toBe('users');

      // resetAccountScopedState 重置双视角路径与页面记忆
      useAppStore.getState().resetAccountScopedState();
      expect(useAppStore.getState().lastWorkspacePath).toBe('/app/dashboard');
      expect(useAppStore.getState().lastAdminPath).toBe('/admin/overview');

      // R2-H1/T15: 真实路由器激活时，navigatePath 跳转对象子页或 /app/tasks 均不抢写；
      // 路由层确认 /app/tasks 后仅更新 lastWorkspacePath 而不污染 lastWorkspacePage
      syncProjectedPageFromRoute('billing', { routePath: '/app/billing', updateLastPage: true });
      expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
      expect(useAppStore.getState().lastWorkspacePage).toBe('billing');

      expect(useAppStore.getState().navigatePath('/app/batch-review/42')).toBe(true);
      expect(memoryHistory.location.pathname).toBe('/app/batch-review/42');
      expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
      expect(useAppStore.getState().lastWorkspacePage).toBe('billing');

      expect(useAppStore.getState().navigatePath('/app/tasks')).toBe(true);
      expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
      expect(useAppStore.getState().lastWorkspacePage).toBe('billing');
      syncProjectedPageFromRoute('dashboard', { routePath: '/app/tasks', updateLastPage: true });
      expect(useAppStore.getState().lastWorkspacePath).toBe('/app/tasks');
      expect(useAppStore.getState().lastWorkspacePage).toBe('billing');
    } finally {
      registerAppRouterBridge(null);
    }
  });

  it('R2-H1/H2 & T15: remembers delivered /app/tasks and /admin/tasks while blocking object sub-pages from polluting path memory', async () => {
    const {
      useAppStore,
      resolveRememberedWorkspaceTarget,
      resolveRememberedAdminTarget,
    } = await importFreshStore();

    useAppStore.getState().navigatePath('/app/billing');
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');

    // 访问对象子页不污染工作台主路径记忆
    useAppStore.getState().navigatePath('/app/batch-review/42');
    useAppStore.getState().navigatePath('/app/batch-review/new');
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');

    // T15：已交付主页面 /app/tasks 可被精确记忆为 lastWorkspacePath，且不污染 lastWorkspacePage
    useAppStore.getState().navigatePath('/app/tasks');
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/tasks');
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');
    useAppStore.getState().navigatePath('/app/batch-review/42');
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/tasks');

    // 管理端访问 D03/D04 对象子页不污染管理主路径记忆；访问 /admin/tasks 记忆 lastAdminPath 且不污染 lastAdminPage
    useAppStore.getState().navigatePath('/admin/dns-providers');
    expect(useAppStore.getState().lastAdminPath).toBe('/admin/dns-providers');
    expect(useAppStore.getState().lastAdminPage).toBe('dns-providers');
    useAppStore.getState().navigatePath('/admin/dns-providers/9');
    useAppStore.getState().navigatePath('/admin/dns-providers/9/zones/z1/records');
    expect(useAppStore.getState().lastAdminPath).toBe('/admin/dns-providers');

    useAppStore.getState().navigatePath('/admin/tasks');
    expect(useAppStore.getState().lastAdminPath).toBe('/admin/tasks');
    expect(useAppStore.getState().lastAdminPage).toBe('dns-providers');

    // 双视角切换精准回到 /app/tasks 与 /admin/tasks
    useAppStore.getState().switchConsoleMode('workspace');
    expect(window.location.pathname).toBe('/app/tasks');
    useAppStore.getState().switchConsoleMode('admin');
    expect(window.location.pathname).toBe('/admin/tasks');

    // resolveRemembered* 优先路径并兼容旧 Page 写入
    expect(
      resolveRememberedWorkspaceTarget({
        lastWorkspacePath: '/app/tasks',
        lastWorkspacePage: 'billing',
      })
    ).toBe('/app/tasks');
    expect(
      resolveRememberedWorkspaceTarget({
        lastWorkspacePath: '/app/dashboard',
        lastWorkspacePage: 'billing',
      })
    ).toBe('/app/billing');
    expect(
      resolveRememberedAdminTarget({
        lastAdminPath: '/admin/tasks',
        lastAdminPage: 'dns-providers',
      })
    ).toBe('/admin/tasks');
    expect(
      resolveRememberedAdminTarget({
        lastAdminPath: '/admin/billing/transactions',
        lastAdminPage: 'admin-overview',
      })
    ).toBe('/admin/billing/transactions');
  });
});
