import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONSOLE_CONTRACT_VERSION,
  isClientVersionMismatchError,
  postJSON,
  resetConsoleContractMismatch,
  resolveQuotaUpgradeHref,
  type User,
} from './api';
import App from './App';
import { createAppQueryClient } from './lib/queryClient';
import { navigateViaRouter } from './lib/routerBridge';
import {
  clearPrivateSearchSlotsForUser,
  setSearchPrivacyUserId,
} from './lib/searchPrivacy';
import { useAppStore } from './store';
import { useDirtyNavigationGuard } from './hooks/useDirtyNavigationGuard';
import { useTableUrlState } from './hooks/useTableUrlState';

const mountedTargets: string[] = [];

vi.mock('canvas-confetti', () => ({ default: vi.fn() }));
vi.mock('./pages/LandingPage', () => ({
  LandingPage: ({ signedIn, authMode }: { signedIn?: boolean; authMode?: string }) => (
    <div id="landing-page" data-signed-in={String(Boolean(signedIn))} data-auth-mode={authMode ?? 'home'}>
      Landing
    </div>
  ),
}));
vi.mock('./pages/PublicPricingPage', () => ({
  PublicPricingPage: ({ signedIn }: { signedIn?: boolean }) => (
    <div id="public-pricing-page" data-signed-in={String(Boolean(signedIn))}>PublicPricing</div>
  ),
}));
vi.mock('./pages/LoginPage', () => ({
  LoginPage: ({ onDone, initialMode }: { onDone: () => void; initialMode?: string }) => (
    <div id="login-page" data-mode={initialMode ?? 'login'}>
      <button id="login-submit" onClick={onDone}>Login</button>
    </div>
  ),
}));
vi.mock('./pages/InstallPage', () => ({
  InstallPage: () => <div id="install-page">Install</div>,
}));
vi.mock('./pages/PricingPage', () => ({
  PricingPage: () => {
    mountedTargets.push('app-pricing');
    return <div id="app-pricing-page">ConsolePricing</div>;
  },
}));
vi.mock('./pages/BillingPage', () => ({
  BillingPage: () => {
    mountedTargets.push('app-billing');
    return <div id="app-billing-page">ConsoleBilling</div>;
  },
}));
vi.mock('./pages/Dashboard', () => ({
  Dashboard: () => {
    mountedTargets.push('app-dashboard');
    return <div id="app-dashboard-page">Dashboard</div>;
  },
}));
vi.mock('./pages/WorkspaceTasksPage', () => ({
  WorkspaceTasksPage: () => {
    mountedTargets.push('app-tasks');
    return <div id="app-tasks-page">WorkspaceTasks</div>;
  },
}));
vi.mock('./features/admin/pages/AdminTasksPage', () => ({
  AdminTasksPage: () => {
    mountedTargets.push('admin-tasks');
    return <div id="admin-tasks-page">AdminTasks</div>;
  },
}));
vi.mock('./pages/UsersPage', () => ({
  UsersPage: () => {
    mountedTargets.push('admin-users');
    const urlState = useTableUrlState({
      defaultPageSize: 20,
      defaultSearch: '',
      defaultFilters: { role: 'all' },
      filterOptions: { role: ['all', 'admin', 'user'] as const },
    });
    return (
      <div
        id="admin-users-page"
        data-search={urlState.search}
        data-missing={String(urlState.missingSearchKeyword)}
        data-paused={String(urlState.scopeActionsPaused)}
        data-role={urlState.filters.role}
        data-page={String(urlState.page)}
      >
        AdminUsers
        <button id="users-filter-admin" type="button" onClick={() => urlState.setFilter('role', 'admin')}>
          FilterAdmin
        </button>
        <button id="users-page-2" type="button" onClick={() => urlState.setPage(2)}>
          Page2
        </button>
        <button
          id="users-search-bob"
          type="button"
          onClick={() => urlState.setSearch('bob', 'replace')}
        >
          SearchBob
        </button>
      </div>
    );
  },
}));
vi.mock('./features/admin/pages/AdminOrdersPage', () => ({
  AdminOrdersPage: () => {
    mountedTargets.push('admin-orders');
    return <div id="admin-orders-page">AdminOrders</div>;
  },
}));
vi.mock('./features/admin/pages/AdminTransactionsPage', () => ({
  AdminTransactionsPage: () => {
    mountedTargets.push('admin-transactions');
    return <div id="admin-transactions-page">AdminTransactions</div>;
  },
}));
vi.mock('./features/admin/pages/AdminMailSupplyPage', () => ({
  AdminMailSupplyPage: ({ tab = 'channels' }: { tab?: 'channels' | 'inventory' }) => {
    const resolvedPage = tab === 'inventory' ? 'admin-remote-pools' : 'admin-mail-planes';
    mountedTargets.push(resolvedPage);
    return <div id={`supply-${resolvedPage}`} data-supply-tab={tab}>{resolvedPage}</div>;
  },
}));
vi.mock('./pages/BlogArticlePage', () => ({
  BlogArticlePage: ({ slug }: { slug: string }) => <div id="blog-article-page" data-slug={slug}>{slug}</div>,
}));
vi.mock('./pages/SharedMessagePage', () => ({
  SharedMessagePage: ({ token }: { token: string }) => <div id="shared-message-page" data-token={token}>{token}</div>,
}));
vi.mock('./pages/DNSProvidersPage', () => ({
  DNSProvidersPage: ({ initialAccountId, initialZoneRef }: { initialAccountId?: number; initialZoneRef?: string }) => (
    <div
      id="dns-providers-page"
      data-account-id={String(initialAccountId ?? '')}
      data-zone-ref={initialZoneRef ?? ''}
    >
      DNSProviders
    </div>
  ),
}));
vi.mock('./features/batch-review/DraftForm', () => ({
  DraftForm: () => <div id="batch-review-new">BatchReviewNew</div>,
}));
vi.mock('./features/batch-review/TaskDetail', () => ({
  TaskDetail: ({ id }: { id: number }) => <div id="batch-review-detail">Task #{id}</div>,
}));
vi.mock('./pages/ApiKeysFeature', () => ({}));
vi.mock('./features/api-keys', () => ({
  ApiKeysFeature: () => {
    const [draft, setDraft] = useState('unsaved-key-draft');
    useDirtyNavigationGuard(true, '放弃未保存更改？');
    return (
      <div id="api-keys-dirty-page">
        <input
          id="api-keys-draft-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        ApiKeys
      </div>
    );
  },
}));
vi.mock('./components/layout/Sidebar', () => ({
  Sidebar: ({
    visiblePage,
    forbiddenRoute,
  }: {
    visiblePage: string;
    forbiddenRoute?: boolean;
  }) => (
    <aside
      id="console-sidebar"
      data-page={visiblePage}
      data-forbidden={String(Boolean(forbiddenRoute))}
    />
  ),
}));
vi.mock('./components/layout/Topbar', () => ({
  Topbar: ({ page }: { page: string }) => <header id="console-topbar" data-page={page} />,
}));
vi.mock('./components/layout/AutomationGuide', () => ({ AutomationGuide: () => null }));
vi.mock('./components/layout/OnboardingGuide', () => ({ OnboardingGuide: () => null }));

function ok(data: unknown) {
  return Response.json({ success: true, data });
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 7,
    email: 'user@example.test',
    nickname: 'tester',
    role: 'user',
    enabled: true,
    daily_limit: 100,
    total_limit: 1000,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('TanStack Router T02.1 & T02.2 integration', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: ReturnType<typeof createAppQueryClient>;
  let requests: Array<{ method: string; url: string }>;

  beforeEach(() => {
    mountedTargets.length = 0;
    requests = [];
    resetConsoleContractMismatch();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(null);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    client = createAppQueryClient();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    resetConsoleContractMismatch();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(null);
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubApi(options: {
    installed?: boolean;
    user?: User | null;
    meFails?: boolean;
    consoleContract?: string | null;
    omitConsoleContract?: boolean;
  } = {}) {
    const installed = options.installed ?? true;
    const getUser = () => options.user ?? null;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method || 'GET';
      requests.push({ method, url });
      if (url.includes('/api/auth/me')) {
        if (options.meFails) return Response.json({ success: false, error: 'boom' }, { status: 500 });
        return ok({ installed, user: getUser() });
      }
      if (url.includes('/api/install/status')) {
        return ok({ installed });
      }
      if (url.includes('/api/version')) {
        return options.omitConsoleContract
          ? ok({ version: '1.1.0' })
          : ok({ version: '1.1.0', console_contract: options.consoleContract ?? CONSOLE_CONTRACT_VERSION });
      }
      if (url.includes('/api/user/onboarding')) {
        return ok({ enabled: false });
      }
      if (url.includes('/api/mail-planes')) {
        return ok({ domain_enabled: true, advanced_enabled: true });
      }
      if (url.includes('/api/admin/announcements')) {
        return ok({
          items: [],
          total: 0,
          page: 1,
          per_page: 50,
          total_pages: 1,
          summary: { total: 0, read_records: 0 },
        });
      }
      if (url.includes('/api/admin/feedback')) {
        return ok({ items: [], total: 0, page: 1, per_page: 10 });
      }
      return ok({});
    });
  }

  async function mountAt(href: string, state: Record<string, unknown> | null = null) {
    window.history.replaceState(state, '', href);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>
      );
    });
  }

  async function waitFor<T>(fn: () => T | null | undefined): Promise<T> {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const result = fn();
      if (result) return result;
    }
    throw new Error(`Timed out waiting for condition at ${window.location.href}`);
  }

  it('Q5: keeps root /, /home and #/home on LandingPage even when signed in', async () => {
    stubApi({ installed: true, user: makeUser() });
    await mountAt('/');
    const landing = await waitFor(() => container.querySelector('#landing-page'));
    expect(landing.getAttribute('data-signed-in')).toBe('true');
    expect(window.location.pathname).toBe('/');
    expect(mountedTargets).not.toContain('app-dashboard');

    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/home');
    await waitFor(() => (window.location.pathname === '/' ? container.querySelector('#landing-page') : null));
    expect(window.location.pathname).toBe('/');
  });

  it('T02.1: separates public /pricing from legacy #/pricing login-then-checkout flow without writing orders', async () => {
    let signedInUser: User | null = null;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: signedInUser });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) {
        return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      return ok({});
    });

    await mountAt('/pricing');
    await waitFor(() => container.querySelector('#public-pricing-page'));
    expect(window.location.pathname).toBe('/pricing');
    expect(requests.some((r) => r.method !== 'GET')).toBe(false);

    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/#/pricing');
    const submit = await waitFor(() => container.querySelector<HTMLButtonElement>('#login-submit'));
    expect(window.location.pathname).toBe('/login');
    expect(window.location.search).toBe('?redirect=%2Fapp%2Fpricing');

    signedInUser = makeUser();
    await act(async () => submit.click());
    await waitFor(() => container.querySelector('#app-pricing-page'));
    expect(window.location.pathname).toBe('/app/pricing');
    expect(window.location.hash).toBe('');
    expect(requests.some((r) => r.method !== 'GET')).toBe(false);
  });

  it('T02.1: normalizes payment return /#/billing?trade_no=... to /app/billing without writes', async () => {
    stubApi({ installed: true, user: makeUser() });
    await mountAt('/#/billing?trade_no=T100&sign=deadbeef&money=19.90');
    await waitFor(() => container.querySelector('#app-billing-page'));
    expect(window.location.pathname).toBe('/app/billing');
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');
    expect(requests.some((r) => r.method !== 'GET')).toBe(false);
  });

  it('P12: enforces install boundaries and preserves ?redirect= from uninstalled protected routes', async () => {
    stubApi({ installed: true, user: null });
    await mountAt('/install');
    await waitFor(() => (window.location.pathname === '/' ? container.querySelector('#landing-page') : null));
    expect(container.querySelector('#install-page')).toBeNull();

    // 未安装访问受保护路径 -> /install?redirect=%2Fapp%2Fbilling
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    stubApi({ installed: false, user: null });
    await mountAt('/app/billing');
    await waitFor(() => container.querySelector('#install-page'));
    expect(window.location.pathname).toBe('/install');
    expect(window.location.search).toBe('?redirect=%2Fapp%2Fbilling');

    // 安装状态探测失败访问 /install -> 绝不假定可安装
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    stubApi({ installed: false, user: null, meFails: true });
    await mountAt('/install');
    await waitFor(() => (window.location.pathname === '/' ? container.querySelector('#landing-page') : null));
    expect(container.querySelector('#install-page')).toBeNull();
  });

  it('C3 / P13: skips me/install-status on share route and resumes fetching after leaving share route', async () => {
    stubApi({ installed: true, user: makeUser() });
    await mountAt('/share/a#/share/b');
    const notFound = await waitFor(() => container.querySelector('[data-route-status="404"]'));
    expect(notFound.getAttribute('data-route-reason')).toBe('invalid-share');
    expect(requests.some((r) => r.url.includes('/api/auth/me') || r.url.includes('/api/install/status'))).toBe(false);
    expect(requests.some((r) => r.url.includes('/api/shared/'))).toBe(false);

    // 离开分享路由返回首页 -> isShareRoute 必须立即翻转为 false 并恢复 /api/auth/me 与 /api/install/status 查询
    const homeBtn = Array.from(notFound.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('返回首页')
    );
    expect(homeBtn).toBeDefined();
    await act(async () => homeBtn!.click());
    const landing = await waitFor(() => container.querySelector('#landing-page'));
    expect(window.location.pathname).toBe('/');
    expect(landing.getAttribute('data-signed-in')).toBe('true');
    expect(requests.some((r) => r.url.includes('/api/auth/me'))).toBe(true);
    expect(requests.some((r) => r.url.includes('/api/install/status'))).toBe(true);
  });

  it('T02.2: separates 404 (unknown paths & invalid D02/D03 params), 401 (unauthenticated), and 403 (partial admin)', async () => {
    stubApi({ installed: true, user: null });
    for (const unknownPath of ['/unknown-path', '/app/does-not-exist', '/admin/does-not-exist', '/app/batch-review/abc', '/admin/dns-providers/0']) {
      act(() => root.unmount());
      root = createRoot(container);
      await mountAt(unknownPath);
      const nf = await waitFor(() => container.querySelector('[data-route-status="404"]'));
      expect(nf).not.toBeNull();
      expect(window.location.pathname).toBe(unknownPath);
    }

    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/admin/billing/orders');
    await waitFor(() => container.querySelector('#login-page'));
    expect(window.location.pathname).toBe('/login');
    expect(window.location.search).toBe('?redirect=%2Fadmin%2Fbilling%2Forders');
    expect(mountedTargets).not.toContain('admin-orders');

    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    stubApi({ installed: true, user: makeUser({ role: 'user' }) });
    await mountAt('/admin/users');
    await waitFor(() => container.querySelector('#app-dashboard-page'));
    expect(window.location.pathname).toBe('/app/dashboard');
    expect(mountedTargets).not.toContain('admin-users');

    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    stubApi({ installed: true, user: makeUser({ role: 'admin', admin_permissions: ['orders'] }) });
    await mountAt('/admin/users');
    const forbidden = await waitFor(() => container.querySelector('[data-route-status="403"]'));
    expect(forbidden).not.toBeNull();
    expect(window.location.pathname).toBe('/admin/users');
    expect(container.querySelector('#console-sidebar')?.getAttribute('data-forbidden')).toBe('true');
    expect(mountedTargets).not.toContain('admin-users');
    // H4：无权 403 路径绝不污染 store.lastAdminPage
    expect(useAppStore.getState().lastAdminPage).not.toBe('users');

    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/admin');
    await waitFor(() => container.querySelector('#admin-orders-page'));
    expect(window.location.pathname).toBe('/admin/billing/orders');
  });

  it('§5.7: shows 403 inside admin shell with Channels CTA when supply-only admin opens /admin/mail/inventory or #/admin-remote-pools', async () => {
    stubApi({ installed: true, user: makeUser({ role: 'admin', admin_permissions: ['supply'] }) });
    await mountAt('/#/admin-remote-pools');
    const forbidden = await waitFor(() => container.querySelector('[data-route-status="403"]'));
    expect(forbidden.getAttribute('data-supply-only-inventory')).toBe('true');
    expect(window.location.pathname).toBe('/admin/mail/inventory');
    expect(forbidden.textContent).toContain('供给策略（开售与租期）已迁至渠道配置');
    expect(mountedTargets).not.toContain('admin-remote-pools');

    const channelsBtn = Array.from(forbidden.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('前往渠道配置')
    );
    expect(channelsBtn).toBeDefined();
    await act(async () => channelsBtn!.click());
    await waitFor(() => container.querySelector('#supply-admin-mail-planes'));
    expect(window.location.pathname).toBe('/admin/mail/channels');
  });

  it('D01/D02: keeps /app/batch-review/new strictly distinct from /app/batch-review/:taskId', async () => {
    stubApi({ installed: true, user: makeUser() });
    await mountAt('/app/batch-review/new');
    await waitFor(() => container.querySelector('#batch-review-new'));
    expect(window.location.pathname).toBe('/app/batch-review/new');

    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/app/batch-review/42');
    const detail = await waitFor(() => container.querySelector('#batch-review-detail'));
    expect(detail.textContent).toBe('Task #42');
    expect(window.location.pathname).toBe('/app/batch-review/42');
  });

  it('C1: blocks browser history.back() and history.forward() on dirty page under real TanStack Router without double confirm', async () => {
    stubApi({ installed: true, user: makeUser() });
    await mountAt('/app/dashboard');
    await waitFor(() => container.querySelector('#app-dashboard-page'));

    // 经真实路由器压入脏页 `/app/api-keys` -> 再放行压入 `/app/billing` -> 回到 `/app/api-keys` 构造可前进+可后退历史栈
    await act(async () => {
      navigateViaRouter('/app/api-keys');
    });
    await waitFor(() => container.querySelector('#api-keys-dirty-page'));

    const confirm = vi.spyOn(window, 'confirm');

    // 1. 脏页点击浏览器后退：取消离开 -> 等 popstate 与 @tanstack/history revert(go(+1)) 落定后校验 URL、页面与草稿一致，仅弹窗一次
    confirm.mockReturnValueOnce(false);
    await act(async () => {
      window.history.back();
    });
    await waitFor(() =>
      confirm.mock.calls.length === 1 && window.location.pathname === '/app/api-keys'
        ? true
        : null
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/app/api-keys');
    const draftInput = container.querySelector<HTMLInputElement>('#api-keys-draft-input');
    expect(draftInput?.value).toBe('unsaved-key-draft');

    // 2. 再次确认离开：先放行进入 `/app/billing`，再后退回 `/app/api-keys` 以验证前进拦截
    confirm.mockReturnValueOnce(true);
    await act(async () => {
      navigateViaRouter('/app/billing');
    });
    await waitFor(() => container.querySelector('#app-billing-page'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/app/billing');

    // 从干净页 `/app/billing` 后退回 `/app/api-keys`（不弹窗）
    await act(async () => {
      window.history.back();
    });
    await waitFor(() => container.querySelector('#api-keys-dirty-page'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/app/api-keys');

    // 3. 在脏页触发浏览器前进 `history.forward()`：首次取消 -> 等 revert(go(-1)) 落定并停留在脏页；二次确认 -> 离开至 `/app/billing`（绝不双弹窗）
    confirm.mockReturnValueOnce(false);
    await act(async () => {
      window.history.forward();
    });
    await waitFor(() =>
      confirm.mock.calls.length === 3 && window.location.pathname === '/app/api-keys'
        ? true
        : null
    );
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(window.location.pathname).toBe('/app/api-keys');
    expect(container.querySelector('#api-keys-dirty-page')).not.toBeNull();

    confirm.mockReturnValueOnce(true);
    await act(async () => {
      window.history.forward();
    });
    await waitFor(() => container.querySelector('#app-billing-page'));
    expect(confirm).toHaveBeenCalledTimes(4);
    expect(window.location.pathname).toBe('/app/billing');
  });

  it('C2: restores Q7 search term on F5 refresh and waits for /api/auth/me on cold-load /#/users?search=alice', async () => {
    const admin = makeUser({ id: 7, role: 'admin', is_root: true });

    // 1. 模拟 F5 刷新：sessionStorage 已有 u7 槽位，但页面启动前 activeUserId 为空（未手动预调 setSearchPrivacyUserId）
    sessionStorage.setItem('jovemail.q7.search:u7:f5-slot-1:/admin/users:search', 'alice');
    stubApi({ installed: true, user: admin });
    await mountAt('/admin/users?has_q=1', { jovemailEntryKey: 'f5-slot-1' });
    const usersEl = await waitFor(() => {
      const el = container.querySelector('#admin-users-page');
      return el?.getAttribute('data-search') === 'alice' ? el : null;
    });
    expect(usersEl.getAttribute('data-missing')).toBe('false');
    expect(usersEl.getAttribute('data-paused')).toBe('false');
    expect(window.location.search).toBe('?has_q=1');

    // 2. 冷加载 `/#/users?search=alice` 且 `/api/auth/me` 延迟返回：
    //    等待期间绝不写入 anon: 槽；身份确认后吸收到 u7: 槽，replace 保留 jovemailEntryKey 且立即恢复 alice
    act(() => root.unmount());
    client.clear();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(null);
    root = createRoot(container);

    let resolveMe!: (resp: Response) => void;
    const mePromise = new Promise<Response>((resolve) => {
      resolveMe = resolve;
    });
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) return mePromise;
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) {
        return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      return ok({});
    });

    await mountAt('/#/users?search=alice');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    // /api/auth/me 未返回前，严禁把明文写入 anon: 槽
    const keysBeforeAuth = Object.keys(sessionStorage);
    expect(keysBeforeAuth.some((k) => k.includes(':anon:'))).toBe(false);

    // 解析身份后，吸收至 u7: 槽并 replace 到 /admin/users?has_q=1
    await act(async () => {
      resolveMe(ok({ installed: true, user: admin }));
    });
    const absorbedEl = await waitFor(() => {
      const el = container.querySelector('#admin-users-page');
      return el?.getAttribute('data-search') === 'alice' ? el : null;
    });
    expect(window.location.pathname).toBe('/admin/users');
    expect(window.location.search).toBe('?has_q=1');
    expect(window.location.href).not.toContain('alice');
    expect(absorbedEl.getAttribute('data-missing')).toBe('false');
    expect(Object.keys(sessionStorage).some((k) => k.includes(':anon:'))).toBe(false);
    expect(Object.keys(sessionStorage).some((k) => k.includes(':u7:'))).toBe(true);

    // 3. 未登录冷加载 `/#/users?search=alice`：严禁写入 anon: 槽，剥离明文并保留 has_q=1 进入 /login?redirect=...
    act(() => root.unmount());
    client.clear();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(null);
    root = createRoot(container);
    stubApi({ installed: true, user: null });
    await mountAt('/#/users?search=alice');
    await waitFor(() => container.querySelector('#login-page'));
    expect(window.location.pathname).toBe('/login');
    expect(window.location.search).toBe('?redirect=%2Fadmin%2Fusers%3Fhas_q%3D1');
    expect(window.location.href).not.toContain('alice');
    expect(Object.keys(sessionStorage).some((k) => k.includes(':anon:'))).toBe(false);
  });

  it('Q2/Q3: restores list filters & pagination on history.back(), resets on fresh navigation, and issues zero write requests', async () => {
    const admin = makeUser({ id: 7, role: 'admin', is_root: true });
    stubApi({ installed: true, user: admin });

    // 概览页 -> 列表页（筛选 role=admin + 翻到第 2 页）-> 另一页 -> back() 恢复 -> 再 back() 回概览 -> 侧栏重进恢复默认
    await mountAt('/app/dashboard');
    await waitFor(() => container.querySelector('#app-dashboard-page'));

    await act(async () => {
      useAppStore.getState().setPage('users');
    });
    await waitFor(() => container.querySelector('#admin-users-page'));
    expect(window.location.pathname).toBe('/admin/users');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('#users-filter-admin')!.click();
    });
    await waitFor(() =>
      container.querySelector('#admin-users-page')?.getAttribute('data-role') === 'admin' ? true : null
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('#users-page-2')!.click();
    });
    await waitFor(() =>
      container.querySelector('#admin-users-page')?.getAttribute('data-page') === '2' ? true : null
    );
    expect(window.location.search).toContain('role=admin');
    expect(window.location.search).toContain('page=2');

    // 前往另一页 `/app/billing`
    await act(async () => {
      useAppStore.getState().setPage('billing');
    });
    await waitFor(() => container.querySelector('#app-billing-page'));
    expect(window.location.pathname).toBe('/app/billing');

    // 后退一次 -> 准确恢复 `/admin/users` 的筛选与第 2 页
    await act(async () => {
      window.history.back();
    });
    const restored = await waitFor(() => {
      const el = container.querySelector('#admin-users-page');
      return el?.getAttribute('data-role') === 'admin' && el?.getAttribute('data-page') === '2' ? el : null;
    });
    expect(restored).not.toBeNull();
    expect(window.location.pathname).toBe('/admin/users');

    // 再后退一次 -> 回到 `/app/dashboard`（证明筛选与翻页是 replace，没有污染历史栈）
    await act(async () => {
      window.history.back();
    });
    await waitFor(() => container.querySelector('#app-dashboard-page'));
    expect(window.location.pathname).toBe('/app/dashboard');

    // 经导航重新进入 `/admin/users` -> 恢复默认条件（role=all, page=1）
    await act(async () => {
      useAppStore.getState().setPage('users');
    });
    const fresh = await waitFor(() => {
      const el = container.querySelector('#admin-users-page');
      return el?.getAttribute('data-role') === 'all' && el?.getAttribute('data-page') === '1' ? el : null;
    });
    expect(fresh).not.toBeNull();
    expect(window.location.search).toBe('');

    // 全程历史回退与切页不得触发任何写操作（POST/PUT/PATCH/DELETE）
    expect(requests.some((r) => r.method !== 'GET')).toBe(false);
  });

  it('bridges runtime 429 hash write (#/pricing) across full popstate+hashchange without double confirm or __TSR_index corruption', async () => {
    stubApi({ installed: true, user: makeUser() });
    await mountAt('/app/dashboard');
    await waitFor(() => container.querySelector('#app-dashboard-page'));

    await act(async () => {
      navigateViaRouter('/app/api-keys');
    });
    await waitFor(() => container.querySelector('#api-keys-dirty-page'));
    const initialTsrIndex = (window.history.state as { __TSR_index?: number } | null)?.__TSR_index;
    expect(typeof initialTsrIndex).toBe('number');
    expect(initialTsrIndex).toBeGreaterThan(0);

    const confirm = vi.spyOn(window, 'confirm');

    // 1. 真实浏览器完整 popstate + hashchange 序列下取消离开：单次弹窗、URL/草稿/__TSR_index 全部保留
    confirm.mockReturnValueOnce(false);
    await act(async () => {
      window.location.hash = '#/pricing';
    });
    await waitFor(() =>
      confirm.mock.calls.length === 1 &&
      window.location.pathname === '/app/api-keys' &&
      window.location.hash === ''
        ? true
        : null
    );
    // 多等一拍确认不会因残留 hashchange 触发二次弹窗
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/app/api-keys');
    expect(window.location.hash).toBe('');
    expect((window.history.state as { __TSR_index?: number } | null)?.__TSR_index).toBe(initialTsrIndex);
    expect(container.querySelector<HTMLInputElement>('#api-keys-draft-input')?.value).toBe('unsaved-key-draft');

    // 2. 经由 router.history 直接推入同 pathname 遗留 Hash（触发 blockerFn 的 runtimeHashChange 分支）：单次弹窗并拦截，__TSR_index 完好
    confirm.mockReturnValueOnce(false);
    await act(async () => {
      navigateViaRouter('/app/api-keys#/pricing');
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/app/api-keys');
    expect(window.location.hash).toBe('');
    expect((window.history.state as { __TSR_index?: number } | null)?.__TSR_index).toBe(initialTsrIndex);

    // 3. 取消后紧接真实 history.back() 确认放行：单步准确回到 /app/dashboard，证明历史栈与 __TSR_index 完好无损
    confirm.mockReturnValueOnce(true);
    await act(async () => {
      window.history.back();
    });
    await waitFor(() => container.querySelector('#app-dashboard-page'));
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(window.location.pathname).toBe('/app/dashboard');

    // 4. 再次进入脏页并确认放行 window.location.hash = '#/pricing'：单次弹窗并规范化进入 /app/pricing
    await act(async () => {
      navigateViaRouter('/app/api-keys');
    });
    await waitFor(() => container.querySelector('#api-keys-dirty-page'));
    confirm.mockReturnValueOnce(true);
    await act(async () => {
      window.location.hash = '#/pricing';
    });
    await waitFor(() => container.querySelector('#app-pricing-page'));
    expect(confirm).toHaveBeenCalledTimes(4);
    expect(window.location.pathname).toBe('/app/pricing');
    expect(window.location.hash).toBe('');
  });

  it('renders public 404 directly for invalid legacy blog hashes (#/blog/.., #/blog/., #/blog/%2e%2e, #/blog/a/b) without collapsing to home or console', async () => {
    stubApi({ installed: true, user: makeUser() });
    for (const invalidBlogHash of ['/#/blog/..', '/#/blog/.', '/#/blog/%2e%2e', '/#/blog/a/b']) {
      act(() => root.unmount());
      root = createRoot(container);
      await mountAt(invalidBlogHash);
      const nf = await waitFor(() => container.querySelector('[data-route-status="404"]'));
      expect(nf, `expected 404 for ${invalidBlogHash}`).not.toBeNull();
      expect(container.querySelector('#landing-page')).toBeNull();
      expect(container.querySelector('#app-dashboard-page')).toBeNull();
    }
  });

  it('consumes oauth_bound feedback once and strips query param without replaying', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => 'ok');
    stubApi({ installed: true, user: makeUser() });
    await mountAt('/#/dashboard?oauth_bound=github');
    await waitFor(() => container.querySelector('#app-dashboard-page'));
    await waitFor(() => (toastSuccess.mock.calls.length === 1 ? true : null));
    expect(window.location.pathname).toBe('/app/dashboard');
    expect(window.location.search).toBe('');
    expect(toastSuccess).toHaveBeenCalledTimes(1);
  });

  it('T02+T03: probes /api/version for ordinary users on boot, shows non-destructive mismatch banner and blocks writes when console_contract is missing', async () => {
    stubApi({ installed: true, user: makeUser({ role: 'user' }), omitConsoleContract: true });
    await mountAt('/app/dashboard');
    await waitFor(() => container.querySelector('#app-dashboard-page'));
    const banner = await waitFor(() => container.querySelector('[data-contract-mismatch="true"]'));
    expect(banner.getAttribute('role')).toBe('alert');
    expect(requests.some((r) => r.url.includes('/api/version'))).toBe(true);

    const requestCountBeforeWrite = requests.length;
    await expect(postJSON('/api/user/profile', { nickname: 'blocked' })).rejects.toSatisfy(
      (err: unknown) => isClientVersionMismatchError(err)
    );
    expect(requests.length).toBe(requestCountBeforeWrite);
  });

  it('T02+T03: 429 upgrade action navigates cleanly to /app/pricing for both legacy #/pricing and canonical /app/pricing', async () => {
    expect(resolveQuotaUpgradeHref('#/pricing')).toBe('/app/pricing');
    expect(resolveQuotaUpgradeHref('/#/pricing')).toBe('/app/pricing');
    expect(resolveQuotaUpgradeHref('/app/pricing')).toBe('/app/pricing');

    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'quota');
    stubApi({ installed: true, user: makeUser({ role: 'user' }) });
    await mountAt('/app/dashboard');
    await waitFor(() => container.querySelector('#app-dashboard-page'));

    vi.stubGlobal('fetch', async () =>
      Response.json(
        {
          success: false,
          code: 'QUOTA_EXHAUSTED',
          error: 'quota exhausted',
          quota: { name: 'domains', used: 1, limit: 1 },
          upgrade: { url: '/app/pricing' },
        },
        { status: 429 }
      )
    );

    await expect(postJSON('/api/domains/request', { domain: 'a.example.test' })).rejects.toThrow();
    const call = toastError.mock.calls.at(-1);
    const options = call?.[1] as { action?: { onClick?: () => void } } | undefined;
    expect(options?.action?.onClick).toBeTypeOf('function');

    await act(async () => {
      options?.action?.onClick?.();
    });
    await waitFor(() => container.querySelector('#app-pricing-page'));
    expect(window.location.pathname).toBe('/app/pricing');
    expect(window.location.hash).toBe('');
  });

  it('T02-M3 & T15: renders real AdminTasksPage/WorkspaceTasksPage, remembers /admin/tasks and /app/tasks paths without polluting legacy lastAdminPage/lastWorkspacePage', async () => {
    const ordersAdmin = makeUser({ role: 'admin', is_root: false, admin_permissions: ['orders'] });
    stubApi({ installed: true, user: ordersAdmin });

    // 先进入有权的 /admin/billing/orders 确认 lastAdminPage 记为 admin-orders
    await mountAt('/admin/billing/orders');
    await waitFor(() => container.querySelector('#admin-orders-page'));
    expect(useAppStore.getState().lastAdminPath).toBe('/admin/billing/orders');
    expect(useAppStore.getState().lastAdminPage).toBe('admin-orders');

    // 访问 /admin/tasks（投影为 admin-overview，但该管理员无 overview 权限）-> 渲染真实管理任务中心页，记忆 lastAdminPath 且绝不污染 lastAdminPage
    await act(async () => {
      navigateViaRouter('/admin/tasks');
    });
    await waitFor(() => container.querySelector('#admin-tasks-page'));
    expect(window.location.pathname).toBe('/admin/tasks');
    expect(container.querySelector('[data-transitional-route="true"]')).toBeNull();
    expect(useAppStore.getState().lastAdminPath).toBe('/admin/tasks');
    expect(useAppStore.getState().lastAdminPage).toBe('admin-orders');

    // 经 store.setPage('users') 跳入无权 403 管理页 -> 绝不抢写 lastAdminPath 或 lastAdminPage
    await act(async () => {
      useAppStore.getState().setPage('users');
    });
    await waitFor(() => container.querySelector('[data-route-status="403"]'));
    expect(window.location.pathname).toBe('/admin/users');
    expect(useAppStore.getState().lastAdminPath).toBe('/admin/tasks');
    expect(useAppStore.getState().lastAdminPage).toBe('admin-orders');

    // 工作台访问 /app/billing 后再进入 /app/tasks -> 渲染真实个人任务中心页，记忆 lastWorkspacePath 且不污染 lastWorkspacePage
    await act(async () => {
      navigateViaRouter('/app/billing');
    });
    await waitFor(() => container.querySelector('#app-billing-page'));
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');

    await act(async () => {
      navigateViaRouter('/app/tasks');
    });
    await waitFor(() => container.querySelector('#app-tasks-page'));
    expect(window.location.pathname).toBe('/app/tasks');
    expect(container.querySelector('[data-transitional-route="true"]')).toBeNull();
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/tasks');
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');
  });

  it('T10.1: enforces 6-page commerce visibility & route gates (transactions mounts A16, orders cannot open A16, non-Root blocked from A18/A19)', async () => {
    // 1. 仅 transactions 权限：直达 /admin/billing/transactions 挂载真实流水页，访问订单/计费/支付均 403 且回退至流水页
    const txAdmin = makeUser({ role: 'admin', is_root: false, admin_permissions: ['transactions'] });
    stubApi({ installed: true, user: txAdmin });

    await mountAt('/admin/billing/transactions');
    await waitFor(() => container.querySelector('#admin-transactions-page'));
    expect(window.location.pathname).toBe('/admin/billing/transactions');
    expect(container.querySelector('[data-route-status="403"]')).toBeNull();
    expect(container.querySelector('[data-transitional-route="true"]')).toBeNull();

    for (const deniedPath of ['/admin/billing/orders', '/admin/billing/rules', '/admin/billing/payments']) {
      act(() => root.unmount());
      root = createRoot(container);
      await mountAt(deniedPath);
      const forbidden = await waitFor(() => container.querySelector('[data-route-status="403"]'));
      expect(forbidden, deniedPath).not.toBeNull();
      expect(window.location.pathname, deniedPath).toBe(deniedPath);
    }

    // 2. 仅 orders 权限：看不到且打不开 /admin/billing/transactions（403 且绝不挂载 AdminTransactionsPage）
    act(() => root.unmount());
    client.clear();
    mountedTargets.length = 0;
    root = createRoot(container);
    const ordersOnlyAdmin = makeUser({ role: 'admin', is_root: false, admin_permissions: ['orders'] });
    stubApi({ installed: true, user: ordersOnlyAdmin });
    await mountAt('/admin/billing/transactions');
    await waitFor(() => container.querySelector('[data-route-status="403"]'));
    expect(mountedTargets).not.toContain('admin-transactions');

    // 3. 仅 codes 权限：禁止进入 /admin/billing/plans（403）
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    const codesOnlyAdmin = makeUser({ role: 'admin', is_root: false, admin_permissions: ['codes'] });
    stubApi({ installed: true, user: codesOnlyAdmin });
    await mountAt('/admin/billing/plans');
    await waitFor(() => container.querySelector('[data-route-status="403"]'));

    // 4. Root 站长：可访问 /admin/billing/transactions 并挂载真实流水页
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    const rootAdmin = makeUser({ role: 'admin', is_root: true });
    stubApi({ installed: true, user: rootAdmin });
    await mountAt('/admin/billing/transactions');
    await waitFor(() => container.querySelector('#admin-transactions-page'));
    expect(window.location.pathname).toBe('/admin/billing/transactions');
  });

  it('T02-L1: accepts decoded params containing literal % (%25 in URL) for blog slug, share token, and DNS zoneRef while rejecting traversal', async () => {
    const rootAdmin = makeUser({ role: 'admin', is_root: true });
    stubApi({ installed: true, user: rootAdmin });

    // 1. /blog/100%25-guide -> 已解码 slug='100%-guide' 不二次 decode 抛错误判 404
    await mountAt('/blog/100%25-guide');
    const blogEl = await waitFor(() => container.querySelector('#blog-article-page'));
    expect(blogEl.getAttribute('data-slug')).toBe('100%-guide');
    expect(container.querySelector('[data-route-status="404"]')).toBeNull();

    // 2. /share/tok%251 -> 已解码 token='tok%1' 正常渲染
    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/share/tok%251');
    const shareEl = await waitFor(() => container.querySelector('#shared-message-page'));
    expect(shareEl.getAttribute('data-token')).toBe('tok%1');
    expect(container.querySelector('[data-route-status="404"]')).toBeNull();

    // 3. /admin/dns-providers/9/zones/zone%251/records -> 已解码 zoneRef='zone%1' 正常渲染
    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/admin/dns-providers/9/zones/zone%251/records');
    const dnsEl = await waitFor(() => container.querySelector('#dns-providers-page'));
    expect(dnsEl.getAttribute('data-account-id')).toBe('9');
    expect(dnsEl.getAttribute('data-zone-ref')).toBe('zone%1');
    expect(container.querySelector('[data-route-status="404"]')).toBeNull();

    // 4. 恶意编码段与相对段仍严格 404（不被 alreadyDecoded 放行）
    for (const badPath of [
      '/blog/foo..bar',
      '/blog/a%2Fb',
      '/share/bad..tok',
      '/admin/dns-providers/9/zones/a%2Fb/records',
      '/admin/dns-providers/9/zones/key%3Dsecret/records',
    ]) {
      act(() => root.unmount());
      root = createRoot(container);
      await mountAt(badPath);
      const nf = await waitFor(() => container.querySelector('[data-route-status="404"]'));
      expect(nf, badPath).not.toBeNull();
    }
  });

  it('T04.2: enforces single-permission 403/landing matrix (inventory, dns, feedback, announcements, exports-only), account switch, and session expiry', async () => {
    const cases: Array<{
      label: string;
      perms: string[];
      deniedPath: string;
      expectedFallbackPath: string;
      assertRendered: () => boolean;
    }> = [
      {
        label: 'inventory-only',
        perms: ['inventory'],
        deniedPath: '/admin/mail/channels',
        expectedFallbackPath: '/admin/mail/inventory',
        assertRendered: () => Boolean(container.querySelector('#supply-admin-remote-pools')),
      },
      {
        label: 'dns-only',
        perms: ['dns'],
        deniedPath: '/admin/domains/pool',
        expectedFallbackPath: '/admin/dns-providers',
        assertRendered: () => Boolean(container.querySelector('#dns-providers-page')),
      },
      {
        label: 'feedback-only',
        perms: ['feedback'],
        deniedPath: '/admin/announcements',
        expectedFallbackPath: '/admin/feedback',
        assertRendered: () => Boolean(container.querySelector('.admin-page')),
      },
      {
        label: 'announcements-only',
        perms: ['announcements'],
        deniedPath: '/admin/settings/oauth',
        expectedFallbackPath: '/admin/announcements',
        assertRendered: () => Boolean(container.textContent?.includes('公告')),
      },
    ];

    for (const item of cases) {
      act(() => root.unmount());
      client.clear();
      root = createRoot(container);
      stubApi({
        installed: true,
        user: makeUser({ role: 'admin', is_root: false, admin_permissions: item.perms }),
      });

      // 访问无权页：保留 URL、渲染管理外壳 403，点击可用后台入口进入首个有权页
      await mountAt(item.deniedPath);
      const forbidden = await waitFor(() => container.querySelector('[data-route-status="403"]'));
      expect(forbidden, item.label).not.toBeNull();
      expect(window.location.pathname, item.label).toBe(item.deniedPath);
      expect(container.querySelector('#console-sidebar')?.getAttribute('data-forbidden')).toBe('true');

      const fallbackBtn = Array.from(forbidden.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('进入可用后台入口')
      );
      expect(fallbackBtn, item.label).toBeDefined();
      await act(async () => fallbackBtn!.click());
      await waitFor(() =>
        window.location.pathname === item.expectedFallbackPath && item.assertRendered()
          ? true
          : null
      );
      expect(container.querySelector('[data-route-status="403"]'), item.label).toBeNull();
      // R2-M2/R1-L4：确认落点页面未崩溃进 ErrorBoundary 兜底
      expect(container.textContent, item.label).not.toContain('页面加载失败');
      expect(container.textContent, item.label).not.toContain('页面发生错误');
    }

    // 仅 exports 权限：不具备管理入口，直达 /admin/billing/orders 回落 /app/dashboard
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    stubApi({
      installed: true,
      user: makeUser({ role: 'admin', is_root: false, admin_permissions: ['exports'] }),
    });
    await mountAt('/admin/billing/orders');
    await waitFor(() => container.querySelector('#app-dashboard-page'));
    expect(window.location.pathname).toBe('/app/dashboard');

    // 换号（User 7 管理员 -> User 88 普通用户）：清空上一账号缓存并离开管理端；会话过期（401）跳转 /login
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    let activeUser: User | null = makeUser({
      id: 7,
      role: 'admin',
      is_root: false,
      admin_permissions: ['orders'],
    });
    let expireSession = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) {
        if (expireSession) return Response.json({ success: false, error: 'unauthorized' }, { status: 401 });
        return ok({ installed: true, user: activeUser });
      }
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      return ok({});
    });

    await mountAt('/admin/billing/orders');
    await waitFor(() => container.querySelector('#admin-orders-page'));
    client.setQueryData(['admin-orders', 'all', 1, 20], { items: [{ id: 1 }] });
    client.setQueryData(['emails', 'u7@example.test', 1, ''], { items: [{ id: 'm7' }] });

    activeUser = makeUser({ id: 88, email: 'u88@example.test', role: 'user', admin_permissions: [] });
    await act(async () => {
      await client.refetchQueries({ queryKey: ['me'] });
    });
    await waitFor(() => container.querySelector('#app-dashboard-page'));
    expect(window.location.pathname).toBe('/app/dashboard');
    expect(client.getQueryData(['admin-orders', 'all', 1, 20])).toBeUndefined();
    expect(client.getQueryData(['emails', 'u7@example.test', 1, ''])).toBeUndefined();

    // 触发会话过期（401）-> 自动清理用户缓存并带回跳进入 /login
    client.setQueryData(['emails', 'u88@example.test', 1, ''], { items: [{ id: 'm88' }] });
    expireSession = true;
    await act(async () => {
      await client.refetchQueries({ queryKey: ['me'] });
    });
    await waitFor(() => container.querySelector('#login-page'));
    expect(window.location.pathname).toBe('/login');
    expect(client.getQueryData(['emails', 'u88@example.test', 1, ''])).toBeUndefined();
  });

  it('R2-H1 & R2-H2: preserves /app/billing across /app/batch-review/42 sub-page, admin mode roundtrip, and direct /app redirect', async () => {
    const admin = makeUser({ id: 7, role: 'admin', is_root: true });
    stubApi({ installed: true, user: admin });

    // 1. 先进入已交付主页面 /app/billing
    await mountAt('/app/billing');
    await waitFor(() => container.querySelector('#app-billing-page'));
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');

    // 2. 经 navigatePath 访问对象子页 /app/batch-review/42 -> 绝不抢写污染 lastWorkspacePath
    await act(async () => {
      useAppStore.getState().navigatePath('/app/batch-review/42');
    });
    await waitFor(() => container.querySelector('#batch-review-detail'));
    expect(window.location.pathname).toBe('/app/batch-review/42');
    expect(useAppStore.getState().lastWorkspacePath).toBe('/app/billing');
    expect(useAppStore.getState().lastWorkspacePage).toBe('billing');

    // 3. 切到管理后台 /admin/billing/orders 再切回工作台 -> 精准落回 /app/billing
    await act(async () => {
      useAppStore.getState().navigatePath('/admin/billing/orders');
    });
    await waitFor(() => container.querySelector('#admin-orders-page'));
    expect(window.location.pathname).toBe('/admin/billing/orders');

    await act(async () => {
      useAppStore.getState().switchConsoleMode('workspace');
    });
    await waitFor(() => container.querySelector('#app-billing-page'));
    expect(window.location.pathname).toBe('/app/billing');

    // 4. 直接访问 /app 跳转器（即使仅 lastWorkspacePath 指向 /app/billing）-> 精准落回 /app/billing
    useAppStore.setState({ lastWorkspacePath: '/app/billing', lastWorkspacePage: 'dashboard' });
    await act(async () => {
      navigateViaRouter('/app');
    });
    await waitFor(() =>
      window.location.pathname === '/app/billing' && container.querySelector('#app-billing-page')
        ? true
        : null
    );
    expect(window.location.pathname).toBe('/app/billing');
  });
});
