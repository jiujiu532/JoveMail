import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { InstallStatus } from '../api';
import { InstallPage } from './InstallPage';

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('../lib/feedback', () => ({
  notifySuccess: vi.fn(),
}));

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function makeStatus(overrides: Partial<InstallStatus> = {}): InstallStatus {
  return {
    installed: false,
    calendar_status: 'uninstalled',
    suggested_timezone: 'Asia/Shanghai',
    config: {
      http_addr: ':3000',
      smtp_addr: ':2525',
      public_base_url: 'https://mail.example.test',
      mail_hostname: 'mail.example.test',
      expected_mx: 'mail.example.test',
      database_driver: 'sqlite',
      database_url: 'storage/jovemail.db',
    },
    deployment: {
      kind: 'docker',
      container: true,
      config_locked: true,
      config_lock_reason: 'container_environment',
    },
    ...overrides,
  };
}

describe('InstallPage site business timezone selection (P12)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('submits selected canonical IANA business_timezone on POST /api/install', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        calls.push({ url, body });
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              installed: true,
              calendar_status: 'confirmed',
              business_timezone: body.business_timezone,
              restart_required: false,
              env_written: true,
              env_path: '.env',
              deployment_kind: 'docker',
            },
            error: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstallPage status={makeStatus()} onDone={() => {}} />
        </QueryClientProvider>
      );
    });

    const tzSelect = container.querySelector('#business-timezone') as HTMLSelectElement | null;
    expect(tzSelect?.value).toBe('Asia/Shanghai');

    const passwordInput = container.querySelector('#admin-password') as HTMLInputElement | null;
    await act(async () => {
      setSelectValue(tzSelect!, 'America/New_York');
      setInputValue(passwordInput!, 'StrongPass123!');
    });

    const form = container.querySelector('form') as HTMLFormElement | null;
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const installCall = calls.find((c) => c.url.includes('/api/install'));
    expect(installCall?.body.business_timezone).toBe('America/New_York');
  });

  it('rejects ambiguous custom timezone with a single role=alert and keeps preview visible in custom mode', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstallPage status={makeStatus({ suggested_timezone: '' })} onDone={() => {}} />
        </QueryClientProvider>
      );
    });

    const tzSelect = container.querySelector('#business-timezone') as HTMLSelectElement | null;
    const passwordInput = container.querySelector('#admin-password') as HTMLInputElement | null;

    await act(async () => {
      setSelectValue(tzSelect!, '__custom__');
    });

    const customInput = container.querySelector('#business-timezone-custom') as HTMLInputElement | null;
    expect(customInput).toBeTruthy();

    // 输入有效自定义时区时，自定义模式下同样保留实时换算预览。
    await act(async () => {
      setInputValue(customInput!, 'Asia/Beirut');
    });
    expect(container.querySelector('[data-testid="install-timezone-preview"]')).toBeTruthy();

    // 改为非法缩写 CST 并提交：仅在自定义输入框下展示唯一 role="alert"，绝不调用后端。
    await act(async () => {
      setInputValue(customInput!, 'CST');
      setInputValue(passwordInput!, 'StrongPass123!');
    });

    const form = container.querySelector('form') as HTMLFormElement | null;
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it('adopts async host suggested_timezone over initial browser guess unless user already edited', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstallPage status={makeStatus({ suggested_timezone: '' })} onDone={() => {}} />
        </QueryClientProvider>
      );
    });

    // 宿主异步返回非常用 IANA 时区 Asia/Beirut：用户未编辑时应自动覆盖浏览器猜测并切换自定义模式。
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstallPage status={makeStatus({ suggested_timezone: 'Asia/Beirut' })} onDone={() => {}} />
        </QueryClientProvider>
      );
    });

    const customInput = container.querySelector('#business-timezone-custom') as HTMLInputElement | null;
    expect(customInput?.value).toBe('Asia/Beirut');

    // 用户显式改选后，后续宿主建议刷新不得覆盖用户选择。
    const tzSelect = container.querySelector('#business-timezone') as HTMLSelectElement | null;
    await act(async () => {
      setSelectValue(tzSelect!, 'Asia/Tokyo');
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstallPage status={makeStatus({ suggested_timezone: 'Europe/London' })} onDone={() => {}} />
        </QueryClientProvider>
      );
    });
    expect(tzSelect?.value).toBe('Asia/Tokyo');
  });

  it('surfaces backend 400 timezone error via toast and inline alert', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            success: false,
            data: null,
            error: 'valid canonical IANA business_timezone is required',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstallPage status={makeStatus()} onDone={() => {}} />
        </QueryClientProvider>
      );
    });

    const passwordInput = container.querySelector('#admin-password') as HTMLInputElement | null;
    await act(async () => {
      setInputValue(passwordInput!, 'StrongPass123!');
    });
    const form = container.querySelector('form') as HTMLFormElement | null;
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(toast.error).toHaveBeenCalledWith('valid canonical IANA business_timezone is required');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('business_timezone');
  });
});
