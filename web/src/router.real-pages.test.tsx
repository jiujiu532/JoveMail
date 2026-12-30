import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONSOLE_CONTRACT_VERSION,
  resetConsoleContractMismatch,
  type User,
} from './api';
import App from './App';
import { createAppQueryClient } from './lib/queryClient';
import { navigateViaRouter } from './lib/routerBridge';
import { clearPrivateSearchSlotsForUser, setSearchPrivacyUserId } from './lib/searchPrivacy';
import { useAppStore } from './store';

vi.mock('canvas-confetti', () => ({ default: vi.fn() }));
vi.mock('./components/layout/NotificationBell', () => ({ NotificationBell: () => null }));
vi.mock('./components/layout/HeaderVersionCheck', () => ({ HeaderVersionCheck: () => null }));
vi.mock('./components/layout/AutomationGuide', () => ({ AutomationGuide: () => null }));
vi.mock('./components/layout/OnboardingGuide', () => ({ OnboardingGuide: () => null }));
vi.mock('./pages/landing/LandingMailStage', () => ({ LandingMailStage: () => null }));

function ok(data: unknown) {
  return Response.json({ success: true, data });
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 21,
    email: 'operator@example.test',
    nickname: 'operator',
    role: 'admin',
    is_root: false,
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

describe('Real-component T02 regressions (Sidebar 403, Install restart_required, OAuth, Share 410, D01-D04, Q7 table pages)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: ReturnType<typeof createAppQueryClient>;
  let requests: Array<{ method: string; url: string }>;

  beforeEach(() => {
    requests = [];
    resetConsoleContractMismatch();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(null);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        media: '',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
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

  async function mountAt(href: string) {
    window.history.replaceState(null, '', href);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>
      );
    });
  }

  async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 3000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      const value = fn();
      if (value) return value;
    }
    throw new Error(`Timed out waiting at ${window.location.href}`);
  }

  it('H1/H4 (Q6): orders-only admin on /admin/billing/payments sees 403, zero target requests, and can click real Sidebar Orders item', async () => {
    const ordersAdmin = makeUser({ role: 'admin', is_root: false, admin_permissions: ['orders'] });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: ordersAdmin });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/admin/orders')) {
        return ok({ items: [], total: 0, page: 1, page_size: 20, total_pages: 1 });
      }
      return ok({});
    });

    useAppStore.setState({ lastAdminPage: 'admin-overview' });
    await mountAt('/admin/billing/payments');

    const forbidden = await waitFor(() => container.querySelector('[data-route-status="403"]'));
    expect(forbidden).not.toBeNull();
    expect(window.location.pathname).toBe('/admin/billing/payments');
    // 无权 403 路径绝不污染 lastAdminPage，且绝不触发目标页面业务请求
    expect(useAppStore.getState().lastAdminPage).toBe('admin-overview');
    expect(requests.some((r) => r.url.includes('/api/admin/payment'))).toBe(false);
    expect(requests.some((r) => r.url.includes('/api/admin/orders'))).toBe(false);

    // 真实侧栏在 403 状态下不高亮受限项，点击「订单管理」可顺畅进入 /admin/billing/orders
    const ordersBtn = await waitFor(() =>
      container.querySelector<HTMLButtonElement>('button[data-nav-page="admin-orders"]')
    );
    expect(ordersBtn.getAttribute('aria-current')).toBeNull();

    await act(async () => {
      ordersBtn.click();
    });
    await waitFor(() => (window.location.pathname === '/admin/billing/orders' ? true : null));
    await waitFor(() => (requests.some((r) => r.url.includes('/api/admin/orders')) ? true : null));
    expect(container.querySelector('[data-route-status="403"]')).toBeNull();
    expect(useAppStore.getState().lastAdminPage).toBe('admin-orders');
  });

  it('H3/M3/M5: real LandingPage preserves ?redirect= on mode switch, appends redirect to OAuth URL, and uses canonical links', async () => {
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: null });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/auth/login-settings')) {
        return ok({
          registration_open: true,
          email_registration_enabled: true,
          oauth_registration_open: true,
          turnstile_enabled: false,
          passkey_enabled: false,
          oauth_providers: [
            { provider: 'github', name: 'GitHub', auth_url: '/api/oauth/github/login', enabled: true },
          ],
        });
      }
      return ok({});
    });

    await mountAt('/login?redirect=%2Fapp%2Fpricing');
    await waitFor(() =>
      container.querySelector<HTMLButtonElement>('.oauth-login-button')
    );

    // 切换注册模式时使用 router replace 且保留合法 ?redirect=
    const registerSwitch = Array.from(container.querySelectorAll<HTMLButtonElement>('.auth-footer-link')).find(
      (btn) => btn.textContent?.includes('注册')
    );
    expect(registerSwitch).toBeDefined();
    await act(async () => {
      registerSwitch!.click();
    });
    await waitFor(() => (window.location.pathname === '/register' ? true : null));
    expect(window.location.search).toBe('?redirect=%2Fapp%2Fpricing');

    const oauthBtn = await waitFor(() =>
      container.querySelector<HTMLButtonElement>('.oauth-login-button')
    );

    // 验证 OAuth 按钮点击构造的 auth_url 携带净化后的 redirect 参数（不依赖 jsdom 真实整页跳转）
    const origLocation = window.location;
    let assignedHref = '';
    const locationProxy = Object.create(Object.getPrototypeOf(origLocation), {
      href: {
        get: () => origLocation.href,
        set: (value: string) => {
          assignedHref = value;
        },
      },
      origin: { get: () => origLocation.origin },
      pathname: { get: () => origLocation.pathname },
      search: { get: () => origLocation.search },
      hash: { get: () => origLocation.hash },
    });
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: locationProxy,
    });
    try {
      await act(async () => {
        oauthBtn.click();
      });
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: origLocation,
      });
    }
    expect(assignedHref).toBe('/api/oauth/github/login?redirect=%2Fapp%2Fpricing');

    // 已登录访问首页 `/`：PublicSiteHeader 与 LandingPage 均指向标准路径 `/`, `/app/dashboard`, `/app/api-keys`
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    const signedUser = makeUser({ role: 'user' });
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: signedUser });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/auth/login-settings')) return ok({ registration_open: true, providers: [] });
      return ok({});
    });
    await mountAt('/');
    const headerCta = await waitFor(() =>
      container.querySelector<HTMLAnchorElement>('.landing-header-cta')
    );
    expect(headerCta.getAttribute('href')).toBe('/app/dashboard');
    expect(container.querySelector<HTMLAnchorElement>('.landing-brand')?.getAttribute('href')).toBe('/');
    expect(container.querySelector('a[href="/home"]')).toBeNull();
    expect(container.querySelector('a[href="/#/dashboard"]')).toBeNull();
    expect(container.querySelector('a[href="/#/api-keys"]')).toBeNull();
    expect(container.querySelector('a[href="/app/api-keys"]')).not.toBeNull();
  });

  it('H4-R1/M4-R2 (P12): real InstallPage keeps restart_required completion view mounted until user confirms', async () => {
    let installed = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method || 'GET';
      requests.push({ method, url });
      if (url.includes('/api/install/status')) {
        return ok({
          installed,
          deployment: { kind: 'docker', config_locked: true },
          config: { public_base_url: 'http://localhost:3000', mail_hostname: 'mail.example.com' },
        });
      }
      if (url.includes('/api/auth/me')) {
        return ok({ installed, user: null });
      }
      if (url.includes('/api/install') && method === 'POST') {
        installed = true;
        return ok({
          installed: true,
          restart_required: true,
          env_written: true,
          env_path: '/data/.env',
          deployment_kind: 'docker',
        });
      }
      return ok({});
    });

    await mountAt('/app/billing');
    const emailInput = await waitFor(() =>
      container.querySelector<HTMLInputElement>('#admin-email')
    );
    expect(window.location.pathname).toBe('/install');
    expect(window.location.search).toBe('?redirect=%2Fapp%2Fbilling');

    const passwordInput = container.querySelector<HTMLInputElement>('#admin-password')!;
    const setReactInput = (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      setReactInput(emailInput, 'root@example.com');
      setReactInput(passwordInput, 'StrongPass123!');
    });

    const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submitBtn.click();
    });

    // 提交成功后必须停留在完成页并展示重启提示，绝不被秒踢卸载！
    const completePanel = await waitFor(() => container.querySelector('.install-complete-panel'));
    expect(completePanel).not.toBeNull();
    expect(container.querySelector('.install-warning-text')).not.toBeNull();
    expect(window.location.pathname).toBe('/install');
    expect(window.location.search).toBe('?redirect=%2Fapp%2Fbilling');

    // 点击「确认并进入」后才刷新状态并重定向至目标（未登录时顺接 /login?redirect=%2Fapp%2Fbilling）
    const confirmBtn = completePanel.querySelector<HTMLButtonElement>('button.btn-primary')!;
    await act(async () => {
      confirmBtn.click();
    });
    await waitFor(() => (window.location.pathname === '/login' ? true : null));
    expect(window.location.search).toBe('?redirect=%2Fapp%2Fbilling');
  });

  it('M1: real SharedMessagePage strips #key=... from URL even on 410/404 error response', async () => {
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/shared/expired-tok')) {
        return Response.json({ success: false, error: 'share link expired' }, { status: 410 });
      }
      return ok({});
    });

    await mountAt('/share/expired-tok#key=topsecret');
    await waitFor(() => (window.location.hash === '' ? true : null));
    expect(window.location.pathname).toBe('/share/expired-tok');
    expect(window.location.hash).toBe('');
  });

  it('H5/H1-R2: real DNSProvidersPage consumes D03/D04 accountId & zoneRef and split admin routes activate matching initialTab', async () => {
    const rootUser = makeUser({ role: 'admin', is_root: true });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: rootUser });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/dns-providers/9/zones')) {
        return ok([{ id: 'cf-zone-1', name: 'mail.example.com' }]);
      }
      if (url.includes('/api/dns-providers/9/records')) {
        return ok([{ id: 'r1', type: 'MX', name: '@', content: 'mx.example.com', ttl: 300, priority: 10 }]);
      }
      if (url.includes('/api/dns-providers')) {
        return ok([{ id: 9, provider: 'cloudflare', display_name: 'CF Main', enabled: true }]);
      }
      if (url.includes('/api/dns-change-sets')) return ok([]);
      if (url.includes('/api/admin/donate-rewards/settings')) {
        return ok({ enabled: false, min_days: 7, bonus_calls: 100 });
      }
      if (url.includes('/api/admin/donate-rewards/ledgers')) {
        return ok({ items: [], total: 0, page: 1, per_page: 20, total_pages: 1 });
      }
      if (url.includes('/api/admin/oauth/providers')) return ok([]);
      if (url.includes('/api/admin/login-security')) {
        return ok({
          version: 1,
          turnstile_enabled: false,
          turnstile_site_key: '',
          turnstile_secret_key_set: false,
          passkey_enabled: false,
          updated_at: '2026-05-01T00:00:00Z',
        });
      }
      if (url.includes('/api/admin/registration-settings')) {
        return ok({
          version: 1,
          registration_open: true,
          email_registration_enabled: true,
          email_verification_mode: 'internal',
          internal_sender_prefix: 'noreply',
          smtp_port: 587,
          smtp_security: 'starttls',
          email_delivery_ready: true,
        });
      }
      return ok({});
    });

    // D04: /admin/dns-providers/9/zones/cf-zone-1/records 自动选中账号 9 并查询对应 zone 记录
    await mountAt('/admin/dns-providers/9/zones/cf-zone-1/records');
    await waitFor(() =>
      requests.some((r) => r.url.includes('/api/dns-providers/9/records') && r.url.includes('zone_id=cf-zone-1'))
        ? true
        : null
    );
    expect(requests.some((r) => r.url.includes('/api/dns-providers/9/zones'))).toBe(true);

    // /admin/domain-rewards/ledger 默认选中奖励账本页签
    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/admin/domain-rewards/ledger');
    const selectedRewardTab = await waitFor(() =>
      container.querySelector('[role="tab"][aria-selected="true"]')
    );
    expect(selectedRewardTab.textContent).toMatch(/账本|Ledger/i);

    // T13：/admin/settings/security 渲染独立登录安全页（无嵌套 segmented-tabs，顶栏选中安全页签）
    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/admin/settings/security');
    const selectedSecurityHubTab = await waitFor(() =>
      container.querySelector('[role="tab"][data-hub-path="/admin/settings/security"][aria-selected="true"]')
    );
    expect(selectedSecurityHubTab.textContent).toMatch(/登录安全|Login Security/i);
    await waitFor(() => container.querySelector('[data-settings-field="passkey_enabled"]'));
    expect(container.querySelector('.segmented-tabs-surface')).toBeNull();
  });

  it('H6/C3-R2 (Q7): real AdminDomainsPage & UsersPage render SearchScopeNotice and pause bulk actions on missing keyword until confirmed or re-entered', async () => {
    const rootUser = makeUser({ id: 99, role: 'admin', is_root: true });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: rootUser });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/admin/stats')) {
        return ok({ total_domains: 2, verified_domains: 2, failed_domains: 0, stale_domains: 0 });
      }
      if (url.includes('/api/admin/domain-health')) {
        return ok({
          items: [
            {
              id: 101,
              name: 'alpha.example.com',
              mode: 'public',
              active: true,
              severity: 'ok',
              mx_status: 'verified',
              mailbox_count: 3,
              message_count: 10,
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
          total_pages: 1,
        });
      }
      if (url.includes('/api/admin/users')) {
        return ok({
          items: [],
          total: 0,
          page: 1,
          per_page: 50,
          total_pages: 1,
          plan_options: [],
          summary: { total: 0, enabled: 0, disabled: 0, admin: 0, user: 0 },
        });
      }
      if (url.includes('/api/admin/plans')) return ok({ plans: [] });
      if (url.includes('/api/admin/quota-settings')) {
        return ok({ default_daily_limit: 50, default_total_limit: 500, storage_warn_percent: 80 });
      }
      return ok({});
    });

    // 1. 打开带 has_q=1 但无本标签页私密槽的 AdminDomainsPage -> 展示警示条并禁用全选批量入口
    await mountAt('/admin/domains/health?has_q=1');
    const notice = await waitFor(() =>
      container.querySelector('[data-search-scope-notice="true"]')
    );
    expect(notice).not.toBeNull();
    const selectAllCheckbox = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[aria-label="全选本页域名"]')
    );
    expect(selectAllCheckbox.disabled).toBe(true);

    // 点击「确认放宽范围」 -> 警示条消失、has_q 移除、全选批量入口恢复可用
    const confirmBtn = notice.querySelector<HTMLButtonElement>('[data-confirm-broadened-scope="true"]')!;
    await act(async () => {
      confirmBtn.click();
    });
    await waitFor(() => (container.querySelector('[data-search-scope-notice="true"]') === null ? true : null));
    expect(window.location.search).not.toContain('has_q=1');
    expect(selectAllCheckbox.disabled).toBe(false);

    // 2. 再次打开缺词链接并直接补输入搜索词 -> 警示条消失且批量入口恢复可用
    act(() => root.unmount());
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    root = createRoot(container);
    await mountAt('/admin/domains/health?has_q=1');
    await waitFor(() => container.querySelector('[data-search-scope-notice="true"]'));
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const selectAllAgain = container.querySelector<HTMLInputElement>('input[aria-label="全选本页域名"]')!;
    expect(selectAllAgain.disabled).toBe(true);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'alpha');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await waitFor(() => (container.querySelector('[data-search-scope-notice="true"]') === null ? true : null));
    expect(selectAllAgain.disabled).toBe(false);
    expect(window.location.href).not.toContain('alpha');

    // 3. Real UsersPage 同样在缺词时展示 SearchScopeNotice 并标记 data-scope-actions-paused="true"
    act(() => root.unmount());
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    root = createRoot(container);
    await mountAt('/admin/users?has_q=1');
    const usersNotice = await waitFor(() =>
      container.querySelector('[data-search-scope-notice="true"]')
    );
    expect(usersNotice).not.toBeNull();
    expect(container.querySelector('[data-scope-actions-paused="true"]')).not.toBeNull();
    await act(async () => {
      usersNotice.querySelector<HTMLButtonElement>('[data-confirm-broadened-scope="true"]')!.click();
    });
    await waitFor(() => (container.querySelector('[data-search-scope-notice="true"]') === null ? true : null));
    expect(container.querySelector('[data-scope-actions-paused="true"]')).toBeNull();
  });

  it('H5: real BatchReviewPage navigates to D01 (/app/batch-review/new) and D02 (/app/batch-review/:taskId) via router', async () => {
    const user = makeUser({ id: 33, role: 'user' });
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) return ok({ installed: true, user });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/app/batch-tasks/77/items')) {
        return ok({
          items: [],
          total: 0,
          page: 1,
          per_page: 50,
          total_pages: 1,
          summary: {
            total: 0,
            pending: 0,
            waiting: 0,
            review: 0,
            confirmed: 0,
            missed: 0,
            incomplete: 0,
            stopped: 0,
            corrected: 0,
          },
        });
      }
      if (url.includes('/api/app/batch-tasks')) {
        return ok({
          items: [
            {
              id: 77,
              name: '核对任务 77',
              mode: 'precise',
              status: 'draft',
              duration_minutes: 15,
              total: 2,
              confirmed: 0,
              pending: 2,
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
          total: 1,
          page: 1,
          per_page: 50,
          total_pages: 1,
          summary: {
            total: 1,
            draft: 1,
            running: 0,
            checking: 0,
            partial: 0,
            completed: 0,
            stopped: 0,
          },
        });
      }
      if (url.includes('/api/batch-tasks/77')) {
        return ok({
          id: 77,
          name: '核对任务 77',
          mode: 'precise',
          status: 'draft',
          duration_minutes: 15,
          total: 2,
          confirmed: 0,
          pending: 2,
          created_at: '2026-01-01T00:00:00Z',
          targets: [],
        });
      }
      if (url.includes('/api/batch-tasks')) {
        return ok([
          {
            id: 77,
            name: '核对任务 77',
            mode: 'precise',
            status: 'draft',
            duration_minutes: 15,
            total: 2,
            confirmed: 0,
            pending: 2,
            created_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }
      return ok({});
    });

    await mountAt('/app/batch-review');
    const taskBtn = await waitFor(() =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('核对任务 77')
      )
    );
    expect(container.textContent).not.toContain('NaN');
    await act(async () => {
      taskBtn.click();
    });
    await waitFor(() => (window.location.pathname === '/app/batch-review/77' ? true : null));
    expect(window.location.pathname).toBe('/app/batch-review/77');
    expect(container.textContent).not.toContain('NaN');

    // 返回列表页点击「新建」进入 /app/batch-review/new
    await act(async () => {
      window.history.back();
    });
    const newBtn = await waitFor(() =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        /新建|New/i.test(b.textContent || '')
      )
    );
    await act(async () => {
      newBtn.click();
    });
    await waitFor(() => (window.location.pathname === '/app/batch-review/new' ? true : null));
    expect(window.location.pathname).toBe('/app/batch-review/new');
  });

  it('T02-M1/T02-H1: disables row checkboxes on AdminDomainsPage during scope pause while keeping WebhooksTable single-row controls enabled', async () => {
    const rootUser = makeUser({ id: 55, role: 'admin', is_root: true });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: rootUser });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/admin/stats')) {
        return ok({ total_domains: 40, verified_domains: 40, failed_domains: 0, stale_domains: 0 });
      }
      if (url.includes('/api/admin/domain-health')) {
        return ok({
          items: [
            {
              id: 201,
              domain: 'alpha.example.com',
              mode: 'public',
              active: true,
              severity: 'ok',
              mx_status: 'verified',
              mailbox_count: 3,
              message_count: 10,
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
          total: 40,
          page: 1,
          page_size: 20,
          total_pages: 2,
        });
      }
      if (url.includes('/api/webhooks')) {
        return ok({
          items: [
            {
              id: 301,
              name: 'Hook Alpha',
              url: 'https://example.test/hook',
              scope: 'all',
              enabled: true,
              failure_count: 0,
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
          total: 1,
          page: 1,
          page_size: 10,
          total_pages: 1,
        });
      }
      return ok({});
    });

    // 1. AdminDomainsPage 缺词暂停态：全选与行级复选框均禁用，且翻页不抹掉 has_q=1
    await mountAt('/admin/domains/health?has_q=1');
    const rowCheckbox = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[aria-label="选择域名 alpha.example.com"]')
    );
    expect(rowCheckbox.disabled).toBe(true);
    const nextPageBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.getAttribute('aria-label')?.includes('下一页') || btn.textContent?.includes('下一页')
    );
    expect(nextPageBtn).toBeDefined();
    await act(async () => {
      nextPageBtn!.click();
    });
    await waitFor(() => (window.location.search.includes('healthPage=2') ? true : null));
    expect(window.location.search).toContain('has_q=1');
    expect(container.querySelector('[data-search-scope-notice="true"]')).not.toBeNull();
    expect(rowCheckbox.disabled).toBe(true);

    // 2. WebhooksTable 缺词暂停态：仅禁用勾选与批量动作，不误禁单行开关、编辑、测试、轮换与删除
    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/app/webhooks?has_q=1');
    const hookRowCheckbox = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[aria-label="选择 Webhook Hook Alpha"]')
    );
    expect(hookRowCheckbox.disabled).toBe(true);
    const hookSelectAll = container.querySelector<HTMLInputElement>('input[aria-label="全选 Webhook 端点"]')!;
    expect(hookSelectAll.disabled).toBe(true);

    const rowSwitch = container.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(rowSwitch.disabled).toBe(false);
    const actionBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('.table-actions button'));
    expect(actionBtns.length).toBeGreaterThanOrEqual(4);
    expect(actionBtns.every((btn) => !btn.disabled)).toBe(true);

    // 3. WebhooksFeature 批量删除确认弹窗已打开后进入缺词暂停态：确认按钮必须禁用，点击不得发起 DELETE 请求
    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/app/webhooks');
    const selectableCheckbox = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[aria-label="选择 Webhook Hook Alpha"]')
    );
    expect(selectableCheckbox.disabled).toBe(false);
    await act(async () => {
      selectableCheckbox.click();
    });
    const dockDeleteBtn = await waitFor(() =>
      container.querySelector<HTMLButtonElement>('.bulk-dock-btn.is-danger')
    );
    await act(async () => {
      dockDeleteBtn.click();
    });
    const confirmDialog = await waitFor(() =>
      document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    );
    const confirmBtn = confirmDialog.querySelector<HTMLButtonElement>('.confirm-dialog-btn.btn-danger')!;
    expect(confirmBtn.disabled).toBe(false);

    // 弹窗开启期间 URL 进入缺词暂停态（/app/webhooks?has_q=1）-> 立即禁用确认按钮并阻断批量删除
    await act(async () => {
      navigateViaRouter('/app/webhooks?has_q=1', { replace: true, ignoreBlocker: true });
    });
    await waitFor(() => (confirmBtn.disabled ? true : null));
    expect(confirmBtn.disabled).toBe(true);

    const deleteCountBefore = requests.filter((r) => r.method === 'DELETE' && r.url.includes('/api/webhooks/')).length;
    await act(async () => {
      confirmBtn.click();
    });
    const deleteCountAfter = requests.filter((r) => r.method === 'DELETE' && r.url.includes('/api/webhooks/')).length;
    expect(deleteCountAfter).toBe(deleteCountBefore);
  });

  it('T04.1: renders flat W10/W11/W12 workspace pages without ConsoleHubHeader and shows accurate 403 breadcrumb on /admin/billing/payments', async () => {
    const ordersOnly = makeUser({ id: 60, role: 'admin', is_root: false, admin_permissions: ['orders'] });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: ordersOnly });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/plans')) return ok({ plans: [] });
      if (url.includes('/api/billing/balance')) return ok({ balance_cents: 0, api_calls_balance: 0 });
      if (url.includes('/api/billing/timeline')) return ok({ items: [], total: 0, page: 1, per_page: 10, total_pages: 1 });
      if (url.includes('/api/cdk/redemptions')) return ok({ items: [], total: 0, page: 1, per_page: 20, total_pages: 1 });
      return ok({});
    });

    // W10/W11/W12 平铺渲染，无冗余 ConsoleHubHeader
    for (const flatPath of ['/app/pricing', '/app/billing', '/app/redeem'] as const) {
      act(() => root.unmount());
      root = createRoot(container);
      await mountAt(flatPath);
      await waitFor(() => container.querySelector('.sidebar-nav'));
      expect(container.querySelector('.console-hub-header')).toBeNull();
      expect(container.querySelector(`button[data-nav-path="${flatPath}"]`)?.getAttribute('aria-current')).toBe('page');
    }

    // 仅 orders 权限访问 /admin/billing/payments：保留 URL、管理外壳 403、零业务请求、面包屑真实显示「支付配置」
    act(() => root.unmount());
    root = createRoot(container);
    await mountAt('/admin/billing/payments');
    const forbidden = await waitFor(() => container.querySelector('[data-route-status="403"]'));
    expect(forbidden).not.toBeNull();
    expect(window.location.pathname).toBe('/admin/billing/payments');
    expect(requests.some((r) => r.url.includes('/api/admin/billing-settings'))).toBe(false);
    const breadcrumbItems = Array.from(
      container.querySelectorAll('.app-header-breadcrumb-item')
    ).map((n) => n.textContent);
    expect(breadcrumbItems).toEqual(['管理后台', '商业与计费', '支付配置']);
  });

  it('T04.2: handles exports-only preservation, partial revocation to 403, full revocation to /app/dashboard, same-session re-grant, and late response discard', async () => {
    let activeUser = makeUser({
      id: 77,
      role: 'admin',
      is_root: false,
      authz_revision: 1,
      admin_permissions: ['orders', 'users', 'exports'],
    });
    let slowOrdersResolve: ((resp: Response) => void) | null = null;
    let holdNextOrdersRequest = false;

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: activeUser });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/admin/orders')) {
        if (holdNextOrdersRequest) {
          holdNextOrdersRequest = false;
          return new Promise<Response>((resolve) => {
            slowOrdersResolve = resolve;
          });
        }
        return ok({
          items: [{ id: 501, order_no: 'ORD-501', status: 'pending', amount_cents: 990 }],
          total: 1,
          page: 1,
          per_page: 50,
          total_pages: 1,
          summary: {
            total: 1,
            manual_review: 0,
            paid: 0,
            pending: 1,
            expired: 0,
            cancelled: 0,
          },
          eligible_counts: {
            manual_review: 0,
            compensatable: 0,
          },
        });
      }
      if (url.includes('/api/admin/feedback')) {
        return ok({ items: [], total: 0, page: 1, per_page: 20, total_pages: 1 });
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
      return ok({});
    });

    await mountAt('/admin/billing/orders');
    await waitFor(() => (requests.some((r) => r.url.includes('/api/admin/orders')) ? true : null));
    const ordersQueryKey = [
      'admin-orders',
      'u77',
      'all',
      'all',
      'all',
      1,
      50,
      '',
      '',
      '',
      'created_at',
      'desc',
    ] as const;
    await waitFor(() => (client.getQueryData(ordersQueryKey) ? true : null));

    // 预置仍在权模块缓存与个人缓存
    client.setQueryData(['users', 77, false, 1, 20], { items: [{ id: 88 }] });
    client.setQueryData(['admin-exports'], [{ id: 'exp-1' }]);
    client.setQueryData(['emails', 'ops@example.test', 1, ''], { items: [{ id: 'm1' }] });

    // 1. 仅撤销 exports：停留在 /admin/billing/orders，orders/users/personal 缓存完整保留，仅 admin-exports 清除
    activeUser = { ...activeUser, admin_permissions: ['orders', 'users'], authz_revision: 2 };
    await act(async () => {
      await client.refetchQueries({ queryKey: ['me'] });
    });
    expect(window.location.pathname).toBe('/admin/billing/orders');
    expect(container.querySelector('[data-route-status="403"]')).toBeNull();
    expect(client.getQueryData(['admin-exports'])).toBeUndefined();
    expect(client.getQueryData(ordersQueryKey)).toBeDefined();
    expect(client.getQueryData(['users', 77, false, 1, 20])).toEqual({ items: [{ id: 88 }] });
    expect(client.getQueryData(['emails', 'ops@example.test', 1, ''])).toEqual({ items: [{ id: 'm1' }] });

    // 2. 触发一笔在途慢订单查询，然后在其返回前局部撤销 orders（保留 users）
    holdNextOrdersRequest = true;
    void client.refetchQueries({ queryKey: ['admin-orders'] });
    await waitFor(() => (slowOrdersResolve ? true : null));

    activeUser = { ...activeUser, admin_permissions: ['users'], authz_revision: 3 };
    await act(async () => {
      await client.refetchQueries({ queryKey: ['me'] });
    });

    // 原 URL /admin/billing/orders 保留 + 管理外壳 403 + 侧栏只剩「用户与额度」
    await waitFor(() => container.querySelector('[data-route-status="403"]'));
    expect(window.location.pathname).toBe('/admin/billing/orders');
    expect(container.querySelector('button[data-nav-path="/admin/users"]')).not.toBeNull();
    expect(container.querySelector('button[data-nav-path="/admin/billing/orders"]')).toBeNull();
    expect(client.getQueryData(ordersQueryKey)).toBeUndefined();
    expect(client.getQueriesData({ queryKey: ['admin-orders'] }).every(([, data]) => data === undefined)).toBe(true);
    // 仍有权的 users 与个人工作台缓存完整保留
    expect(client.getQueryData(['users', 77, false, 1, 20])).toEqual({ items: [{ id: 88 }] });
    expect(client.getQueryData(['emails', 'ops@example.test', 1, ''])).toEqual({ items: [{ id: 'm1' }] });

    // 迟到的 orders 响应现在 resolve，绝不回写缓存
    await act(async () => {
      slowOrdersResolve!(
        ok({
          items: [{ id: 999, order_no: 'STALE-LEAK', status: 'paid', amount_cents: 100 }],
          total: 1,
          page: 1,
          per_page: 50,
          total_pages: 1,
          summary: {
            total: 1,
            manual_review: 0,
            paid: 1,
            pending: 0,
            expired: 0,
            cancelled: 0,
          },
          eligible_counts: {
            manual_review: 0,
            compensatable: 0,
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(client.getQueryData(ordersQueryKey)).toBeUndefined();
    expect(client.getQueriesData({ queryKey: ['admin-orders'] }).every(([, data]) => data === undefined)).toBe(true);

    // 3. 全部撤销管理权限：自动离开 /admin/* 回到 /app/dashboard，隐藏视角切换器，清除全部管理缓存，保留个人缓存
    activeUser = { ...activeUser, role: 'user', admin_permissions: [], authz_revision: 4 };
    await act(async () => {
      await client.refetchQueries({ queryKey: ['me'] });
    });
    await waitFor(() => (window.location.pathname === '/app/dashboard' ? true : null));
    expect(container.querySelector('.sidebar-mode-switcher')).toBeNull();
    expect(client.getQueryData(['users', 77, false, 1, 20])).toBeUndefined();
    expect(client.getQueryData(['emails', 'ops@example.test', 1, ''])).toEqual({ items: [{ id: 'm1' }] });

    // 4. 同会话重授 feedback + announcements：无需重新登录，立即恢复视角切换器并可切入「用户沟通」中心双页签
    activeUser = {
      ...activeUser,
      role: 'admin',
      admin_permissions: ['feedback', 'announcements'],
      authz_revision: 5,
    };
    await act(async () => {
      await client.refetchQueries({ queryKey: ['me'] });
    });
    const switchToAdminBtn = await waitFor(() =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.sidebar-mode-option')).find(
        (btn) => btn.textContent?.includes('管理后台')
      )
    );
    await act(async () => {
      switchToAdminBtn.click();
    });
    await waitFor(() => (window.location.pathname === '/admin/feedback' ? true : null));
    expect(container.querySelector('[data-route-status="403"]')).toBeNull();
    // 「用户沟通」中心同时渲染「反馈工单」与「公告通知」双页签
    const annTab = await waitFor(() =>
      container.querySelector<HTMLButtonElement>('[data-hub-path="/admin/announcements"]')
    );
    await act(async () => {
      annTab.click();
    });
    await waitFor(() => (window.location.pathname === '/admin/announcements' ? true : null));
    expect(container.querySelector('[data-route-status="403"]')).toBeNull();
  });

  it('R1-L1: overview-only admin on /admin/overview never requests domain-check settings or runs', async () => {
    const overviewOnlyAdmin = makeUser({
      id: 33,
      role: 'admin',
      is_root: false,
      admin_permissions: ['overview'],
    });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ method: init?.method || 'GET', url });
      if (url.includes('/api/auth/me')) return ok({ installed: true, user: overviewOnlyAdmin });
      if (url.includes('/api/install/status')) return ok({ installed: true });
      if (url.includes('/api/version')) {
        return ok({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      if (url.includes('/api/user/onboarding')) return ok({ enabled: false });
      if (url.includes('/api/mail-planes')) return ok({ domain_enabled: true, advanced_enabled: true });
      if (url.includes('/api/admin/stats/timeseries')) return ok({ points: [] });
      if (url.includes('/api/admin/stats')) {
        return ok({
          users: 10,
          domains: 2,
          mailboxes: 5,
          messages: 100,
          webhooks: 0,
          api_keys: 1,
          active_users_7d: 3,
        });
      }
      if (url.includes('/api/admin/quota-alerts')) return ok({ items: [], total: 0 });
      if (url.includes('/api/admin/domain-check')) {
        return Response.json({ success: false, error: 'not found' }, { status: 404 });
      }
      return ok({});
    });

    await mountAt('/admin/overview');
    await waitFor(() =>
      requests.some((r) => r.url.includes('/api/admin/stats')) &&
      container.querySelector('.admin-page')
        ? true
        : null
    );
    // 多等一拍确保没有异步发出的巡检请求
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(requests.some((r) => r.url.includes('/api/admin/domain-check'))).toBe(false);
    expect(container.querySelector('[data-route-status="403"]')).toBeNull();
  });
});
