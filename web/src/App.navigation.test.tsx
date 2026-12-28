import { QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONSOLE_CONTRACT_VERSION,
  markConsoleContractMismatch,
  resetConsoleContractMismatch,
  type User
} from './api';
import App from './App';
import { navigatePublic } from './lib/publicNav';
import { createAppQueryClient } from './lib/queryClient';
import { useAppStore } from './store';

vi.mock('./pages/LoginPage', () => ({
  LoginPage: ({ onDone }: { onDone: () => void }) => <button id="finish-login" onClick={onDone} />
}));
vi.mock('./components/layout/Console', () => ({
  Console: () => <span id="console">{useAppStore(state => state.page)}</span>
}));

function success(data: unknown) {
  return Response.json({ success: true, data });
}

describe('App navigation', () => {
  let root: Root;
  let container: HTMLElement;
  let client: ReturnType<typeof createAppQueryClient>;

  beforeEach(() => {
    resetConsoleContractMismatch();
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
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderAt(path: string) {
    navigatePublic(path);
    await act(async () => root.render(<QueryClientProvider client={client}><App /></QueryClientProvider>));
  }

  async function waitForElement(selector: string) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      const element = container.querySelector<HTMLElement>(selector);
      if (element) return element;
    }
    throw new Error(`Missing ${selector}`);
  }

  it.each(['billing', 'pricing'])('opens the requested %s page after login', async (page) => {
    let signedIn = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/version')) {
        return success({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      return success({ installed: true, user: signedIn ? { id: 1, role: 'user' } : null });
    });
    await renderAt(`/login#/${page}`);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(`/login?redirect=%2Fapp%2F${page}`);
    const finish = await waitForElement('#finish-login');
    signedIn = true;
    await act(async () => finish.click());
    const consoleEl = await waitForElement('#console');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(`/app/${page}`);
    expect(consoleEl.textContent).toBe(page);
  });

  it.each(['resource', 'list', 'detail'])('allows a new attempt after a shared %s 401', async (stage) => {
    const rejected = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
    client.setQueryData(['me'], { installed: true, user: { id: 1, role: 'user' } });
    let rejectedOnce = false;
    let attempts = 0;
    vi.stubGlobal('fetch', async (path: string) => {
      const url = new URL(path, window.location.origin);
      const kind = url.pathname.endsWith('/messages') ? 'list' : url.pathname.endsWith('/messages/1') ? 'detail' : 'resource';
      if (!url.searchParams.has('key')) return success({ resource_type: 'remote_connection', locked: true });
      if (kind === 'resource') attempts++;
      if (!rejectedOnce && kind === stage) {
        rejectedOnce = true;
        return Response.json({ success: false }, { status: 401 });
      }
      if (kind === 'resource') return success({ resource_type: 'remote_connection', connection: { address: 'box@example.test' } });
      return success({ items: [{ id: '1', subject: 'Example', from_address: 'test@example.test', created_at: '2026-01-01T00:00:00Z' }], page: 1, total: 1, total_pages: 1 });
    });
    await renderAt('/#/share/sample');
    const submit = async () => {
      const field = await waitForElement('#shared-key');
      const value = crypto.randomUUID();
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => container.querySelector<HTMLButtonElement>('.shared-password-form button')!.click());
      const recorded = client.getQueryCache().getAll().some(query => query.queryKey.includes(value));
      expect(recorded).toBe(false);
    };
    await submit();
    if (stage === 'detail') {
      const message = await waitForElement('.mail-row-select');
      await act(async () => message.click());
    }
    await waitForElement('#shared-key');
    expect(rejectedOnce).toBe(true);
    expect(rejected).toHaveBeenCalledOnce();
    expect(client.getQueryData(['me'])).toMatchObject({ user: { id: 1 } });
    expect(window.location.pathname).toBe('/share/sample');
    expect(window.location.hash).toBe('');
    await submit();
    await waitForElement('.mail-row-select');
    expect(attempts).toBe(2);
  });

  it('refetches me on window focus and clears admin/DNS caches when role demotes, permissions shrink, or authz_revision changes', async () => {
    let currentUser: User = {
      id: 9,
      email: 'ops@example.test',
      nickname: 'Ops',
      role: 'admin',
      is_root: false,
      enabled: true,
      authz_revision: 1,
      admin_permissions: ['users', 'orders', 'dns'],
      daily_limit: 100,
      total_limit: 1000,
      used_today: 0,
      total_used: 0,
      public_mailbox_created: 0,
      public_mailbox_today: 0,
      private_mailbox_created: 0,
      created_at: '2026-01-01T00:00:00Z'
    };
    let meCalls = 0;

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) {
        meCalls += 1;
        return success({ installed: true, user: currentUser });
      }
      if (url.includes('/api/install/status')) {
        return success({ installed: true });
      }
      if (url.includes('/api/version')) {
        return success({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      return success({});
    });

    await renderAt('/app/dashboard');
    await waitForElement('#console');
    expect(meCalls).toBe(1);

    const seedCaches = () => {
      client.setQueryData(['admin-stats'], { total: 10 });
      client.setQueryData(['users', 9, false, 1, 20, '', 'all', 'all', 'all'], { items: [] });
      client.setQueryData(['dns-providers'], [{ id: 1 }]);
      client.setQueryData(['admin-remote-inventory', 'outlook', 1, 20, null], { items: [] });
      client.setQueryData(['emails', 'ops@example.test', 1, ''], { items: [{ id: '1' }] });
      client.setQueryData(['mailboxes', '', '', 1], { items: [{ id: 1 }] });
      client.setQueryData(['remote-connections', 'gmail'], [{ id: 5 }]);
    };

    const triggerFocusRefetch = async (expectedCalls: number) => {
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && meCalls < expectedCalls) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    };

    // 1. 权限收缩（无流事件，仅靠窗口聚焦重拉 me）：管理与 DNS 缓存清零，个人工作台保留
    seedCaches();
    currentUser = { ...currentUser, admin_permissions: ['orders'] };
    await triggerFocusRefetch(2);
    expect(meCalls).toBeGreaterThanOrEqual(2);
    expect(client.getQueryData(['admin-stats'])).toBeUndefined();
    expect(client.getQueryData(['users', 9, false, 1, 20, '', 'all', 'all', 'all'])).toBeUndefined();
    expect(client.getQueryData(['dns-providers'])).toBeUndefined();
    expect(client.getQueryData(['admin-remote-inventory', 'outlook', 1, 20, null])).toBeUndefined();
    expect(client.getQueryData(['emails', 'ops@example.test', 1, ''])).toEqual({ items: [{ id: '1' }] });
    expect(client.getQueryData(['mailboxes', '', '', 1])).toEqual({ items: [{ id: 1 }] });
    expect(client.getQueryData(['remote-connections', 'gmail'])).toEqual([{ id: 5 }]);

    // 2. authz_revision 变更：清理管理缓存
    seedCaches();
    currentUser = { ...currentUser, authz_revision: 2 };
    await triggerFocusRefetch(meCalls + 1);
    expect(client.getQueryData(['admin-stats'])).toBeUndefined();
    expect(client.getQueryData(['dns-providers'])).toBeUndefined();
    expect(client.getQueryData(['emails', 'ops@example.test', 1, ''])).toEqual({ items: [{ id: '1' }] });

    // 3. 角色降级为普通用户：清理管理缓存
    seedCaches();
    currentUser = { ...currentUser, role: 'user', admin_permissions: [] };
    await triggerFocusRefetch(meCalls + 1);
    expect(client.getQueryData(['admin-stats'])).toBeUndefined();
    expect(client.getQueryData(['users', 9, false, 1, 20, '', 'all', 'all', 'all'])).toBeUndefined();
    expect(client.getQueryData(['mailboxes', '', '', 1])).toEqual({ items: [{ id: 1 }] });
  });

  it('T04.2: preserves permitted admin list caches when only exports is revoked and preserves retained modules on partial revocation', async () => {
    let currentUser: User = {
      id: 19,
      email: 'ops2@example.test',
      nickname: 'Ops2',
      role: 'admin',
      is_root: false,
      enabled: true,
      authz_revision: 1,
      admin_permissions: ['orders', 'users', 'exports'],
      daily_limit: 100,
      total_limit: 1000,
      used_today: 0,
      total_used: 0,
      public_mailbox_created: 0,
      public_mailbox_today: 0,
      private_mailbox_created: 0,
      created_at: '2026-01-01T00:00:00Z'
    };
    let meCalls = 0;

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) {
        meCalls += 1;
        return success({ installed: true, user: currentUser });
      }
      if (url.includes('/api/install/status')) return success({ installed: true });
      if (url.includes('/api/version')) {
        return success({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      return success({});
    });

    await renderAt('/app/dashboard');
    await waitForElement('#console');

    client.setQueryData(['admin-orders', 'all', 1, 50], { items: [{ id: 1 }] });
    client.setQueryData(['users', 19, false, 1, 50], { items: [{ id: 2 }] });
    client.setQueryData(['admin-exports'], [{ id: 'exp-1' }]);

    const focusRefetch = async () => {
      const target = meCalls + 1;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && meCalls < target) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
    };

    // 1. 仅撤销 exports：orders 与 users 业务列表缓存完整保留，仅清 admin-exports
    currentUser = { ...currentUser, admin_permissions: ['orders', 'users'], authz_revision: 2 };
    await focusRefetch();
    expect(client.getQueryData(['admin-exports'])).toBeUndefined();
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toEqual({ items: [{ id: 1 }] });
    expect(client.getQueryData(['users', 19, false, 1, 50])).toEqual({ items: [{ id: 2 }] });

    // 2. 局部撤销 orders 保留 users：精确清除 admin-orders，保留 users
    currentUser = { ...currentUser, admin_permissions: ['users'], authz_revision: 3 };
    await focusRefetch();
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toBeUndefined();
    expect(client.getQueryData(['users', 19, false, 1, 50])).toEqual({ items: [{ id: 2 }] });
  });

  it('does not refetch me on window focus when signed out and preserves cached public/plan queries', async () => {
    let meCalls = 0;
    client.setQueryData(['plans'], [{ id: 1, code: 'pro' }]);

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) {
        meCalls += 1;
        return success({ installed: true, user: null });
      }
      if (url.includes('/api/install/status')) {
        return success({ installed: true });
      }
      return success({});
    });

    await renderAt('/login');
    await waitForElement('#finish-login');
    expect(meCalls).toBe(1);

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(meCalls).toBe(1);
    expect(client.getQueryData(['plans'])).toEqual([{ id: 1, code: 'pro' }]);
  });

  it('syncs --contract-banner-height with rendered banner height and resets to 0px on unmount', async () => {
    let mockedBannerHeight = 47.2;
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {
        resizeCallback = null;
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('data-contract-mismatch') === 'true') {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 1280,
          bottom: mockedBannerHeight,
          width: 1280,
          height: mockedBannerHeight,
          toJSON: () => ({})
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        toJSON: () => ({})
      } as DOMRect;
    });

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/version')) {
        return success({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      return success({ installed: true, user: { id: 1, role: 'user' } });
    });

    await renderAt('/app/dashboard');
    await waitForElement('#console');
    expect(document.documentElement.style.getPropertyValue('--contract-banner-height')).toBe('0px');

    await act(async () => {
      markConsoleContractMismatch({
        clientVersion: CONSOLE_CONTRACT_VERSION,
        serverVersion: '2025.0',
        source: 'response'
      });
    });

    const banner = await waitForElement('[data-contract-mismatch="true"]');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.classList.contains('sticky')).toBe(true);
    expect(banner.classList.contains('top-0')).toBe(true);
    expect(banner.classList.contains('z-[80]')).toBe(true);
    expect(banner.classList.contains('fixed')).toBe(false);
    expect(document.documentElement.style.getPropertyValue('--contract-banner-height')).toBe('48px');

    // 窄屏换行导致横幅变高时，ResizeObserver 实时更新 CSS 变量
    mockedBannerHeight = 72.1;
    await act(async () => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(document.documentElement.style.getPropertyValue('--contract-banner-height')).toBe('73px');

    // 卸载后重置为 0px
    act(() => root.unmount());
    expect(document.documentElement.style.getPropertyValue('--contract-banner-height')).toBe('0px');
    rectSpy.mockRestore();
  });
});
