import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  CONSOLE_CONTRACT_VERSION,
  markConsoleContractMismatch,
  resetConsoleContractMismatch,
  type User,
} from './api';
import App from './App';
import { navigatePublic } from './lib/publicNav';
import { createAppQueryClient } from './lib/queryClient';
import { useAppStore } from './store';

vi.mock('./pages/LoginPage', () => ({
  LoginPage: ({ onDone }: { onDone: () => void }) => (
    <button id="finish-login" type="button" onClick={onDone}>
      Finish Login
    </button>
  ),
}));

vi.mock('./components/layout/Console', () => ({
  Console: () => {
    const sampleQuery = useQuery({
      queryKey: ['t08-recovery-probe'],
      queryFn: () => api<{ item: string }>('/api/t08-recovery-probe'),
      retry: false,
    });
    return (
      <div id="console-probe">
        {sampleQuery.isError ? 'probe:error' : sampleQuery.data ? `probe:${sampleQuery.data.item}` : 'probe:loading'}
      </div>
    );
  },
}));

function success(data: unknown) {
  return Response.json({ success: true, data, error: null });
}

describe('App site calendar banners and recovery flow', () => {
  let root: Root;
  let container: HTMLElement;
  let client: ReturnType<typeof createAppQueryClient>;

  const rootUser: User = {
    id: 1,
    email: 'root@example.test',
    nickname: 'Root',
    role: 'admin',
    is_root: true,
    enabled: true,
    email_verified: true,
    daily_limit: 100,
    total_limit: 1000,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
  };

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
    document.documentElement.style.removeProperty('--contract-banner-height');
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderAt(path: string) {
    navigatePublic(path);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>
      );
    });
  }

  async function waitForCondition<T>(check: () => T | null | undefined | false, label: string): Promise<T> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const result = check();
      if (result) return result;
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  it('shows unconfirmed banner to anonymous visitors on installed sites and measures combined banner height', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('data-site-calendar-unconfirmed') === 'true') {
        return { height: 52, width: 1200, top: 0, left: 0, bottom: 52, right: 1200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.getAttribute('data-contract-mismatch') === 'true') {
        return { height: 48, width: 1200, top: 52, left: 0, bottom: 100, right: 1200, x: 0, y: 52, toJSON: () => ({}) } as DOMRect;
      }
      return { height: 0, width: 0, top: 0, left: 0, bottom: 0, right: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) {
        // 模拟匿名/未登录访问受限态站点（即使 /api/auth/me 返回 401，仍应由 /api/install/status 识别已安装并渲染横幅）。
        return Response.json({ success: false, error: { code: 'UNAUTHORIZED', message: 'unauthorized' } }, { status: 401 });
      }
      if (url.includes('/api/install/status')) {
        return success({
          installed: true,
          calendar_status: 'needs_confirmation',
          suggested_timezone: '',
        });
      }
      return success({});
    });

    await renderAt('/login');
    const banner = await waitForCondition(
      () => container.querySelector<HTMLElement>('[data-site-calendar-unconfirmed="true"]'),
      'anonymous unconfirmed banner'
    );
    expect(banner).toBeTruthy();
    expect(container.querySelector('#site-calendar-confirm-select')).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--contract-banner-height')).toBe('52px');

    // 触发控制台版本失配横幅时，同一容器负责合并两道横幅总高度（52 + 48 = 100px）写入 --contract-banner-height。
    await act(async () => {
      markConsoleContractMismatch({
        clientVersion: CONSOLE_CONTRACT_VERSION,
        serverVersion: '2025.0',
        source: 'response',
      });
    });
    await waitForCondition(
      () => container.querySelector<HTMLElement>('[data-contract-mismatch="true"]'),
      'contract mismatch banner alongside calendar banner'
    );
    expect(document.documentElement.style.getPropertyValue('--contract-banner-height')).toBe('100px');
  });

  it('renders read-only fault banner when calendar_status is invalid', async () => {
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/me')) {
        return success({ installed: true, calendar_status: 'invalid', user: rootUser });
      }
      if (url.includes('/api/install/status')) {
        return success({ installed: true, calendar_status: 'invalid', suggested_timezone: '' });
      }
      if (url.includes('/api/version')) {
        return success({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      return Response.json(
        { success: false, error: { code: 'SITE_CALENDAR_INVALID', message: 'invalid calendar' } },
        { status: 503 }
      );
    });

    await renderAt('/app/inbox');
    const invalidBanner = await waitForCondition(
      () => container.querySelector<HTMLElement>('[data-site-calendar-invalid="true"]'),
      'invalid calendar banner'
    );
    expect(invalidBanner).toBeTruthy();
    expect(container.querySelector('#site-calendar-confirm-select')).toBeNull();
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it('refreshes install-status after Root login to receive suggested_timezone and recovers previously 503 queries after confirmation', async () => {
    let signedIn = false;
    let confirmed = false;
    let installStatusCalls = 0;

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/version')) {
        return success({ version: '1.1.0', console_contract: CONSOLE_CONTRACT_VERSION });
      }
      if (url.includes('/api/auth/me')) {
        return success({
          installed: true,
          calendar_status: confirmed ? 'confirmed' : 'needs_confirmation',
          business_timezone: confirmed ? 'Asia/Shanghai' : '',
          user: signedIn ? rootUser : null,
        });
      }
      if (url.includes('/api/install/status')) {
        installStatusCalls += 1;
        return success({
          installed: true,
          calendar_status: confirmed ? 'confirmed' : 'needs_confirmation',
          business_timezone: confirmed ? 'Asia/Shanghai' : '',
          // 仅 Root 登录后后端才会下发宿主机建议时区。
          suggested_timezone: signedIn && !confirmed ? 'Asia/Shanghai' : '',
        });
      }
      if (url.includes('/api/admin/site-calendar/confirm') && init?.method === 'POST') {
        confirmed = true;
        return success({
          calendar_status: 'confirmed',
          business_timezone: 'Asia/Shanghai',
          source: 'upgrade_confirm',
          confirmed_at: '2026-04-01T00:00:00Z',
        });
      }
      if (url.includes('/api/t08-recovery-probe')) {
        if (!confirmed) {
          return Response.json(
            { success: false, error: { code: 'SITE_CALENDAR_UNCONFIRMED', message: 'unconfirmed' } },
            { status: 503 }
          );
        }
        return success({ item: 'recovered-after-confirm' });
      }
      return success({});
    });

    await renderAt('/login');
    const finishBtn = await waitForCondition(
      () => container.querySelector<HTMLButtonElement>('#finish-login'),
      'login finish button'
    );
    const callsBeforeLogin = installStatusCalls;

    // 模拟 Root 登录成功：login.tsx 与 App.tsx 应同步刷新 /api/install/status 拿到 suggested_timezone。
    signedIn = true;
    await act(async () => {
      finishBtn.click();
    });

    const select = await waitForCondition(() => {
      const el = container.querySelector<HTMLSelectElement>('#site-calendar-confirm-select');
      return el && el.value === 'Asia/Shanghai' ? el : null;
    }, 'root suggested_timezone populated after login');
    expect(select.value).toBe('Asia/Shanghai');
    expect(installStatusCalls).toBeGreaterThan(callsBeforeLogin);

    // 确认前业务查询处于 503 错误态。
    await waitForCondition(
      () => (container.querySelector('#console-probe')?.textContent === 'probe:error' ? true : false),
      'initial 503 probe error'
    );

    // Root 提交确认后，横幅消失且原先 503 的查询自动 invalidate 并恢复为成功数据。
    const form = container.querySelector<HTMLFormElement>('[data-site-calendar-unconfirmed="true"] form');
    expect(form).toBeTruthy();
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    await waitForCondition(
      () => (!container.querySelector('[data-site-calendar-unconfirmed="true"]') ? true : false),
      'banner cleared after confirm'
    );
    await waitForCondition(
      () => (container.querySelector('#console-probe')?.textContent === 'probe:recovered-after-confirm' ? true : false),
      '503 probe query recovered after confirm'
    );
  });
});
