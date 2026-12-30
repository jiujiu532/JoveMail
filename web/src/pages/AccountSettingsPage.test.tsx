import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../api';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { AccountSettingsPage } from './AccountSettingsPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('../lib/feedback', () => ({
  notifySuccess: vi.fn(),
  runDeleteRowsEffect: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/passkeys', () => ({
  registerPasskey: vi.fn().mockResolvedValue({ id: 9, name: 'YubiKey' }),
}));

function jsonEnvelope(data: unknown, status = 200) {
  return new Response(JSON.stringify({ success: status < 400, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const rootUser: User = {
  id: 7,
  email: 'root@example.test',
  nickname: 'OldNick',
  email_verified: true,
  role: 'admin',
  is_root: true,
  enabled: true,
  daily_limit: 0,
  total_limit: 0,
  used_today: 0,
  total_used: 0,
  public_mailbox_created: 0,
  public_mailbox_today: 0,
  private_mailbox_created: 0,
  created_at: '2026-01-01T00:00:00Z',
};

describe('AccountSettingsPage (W17)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    client.setQueryData(queryKeys.me, { user: rootUser });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders three vertical sections without inner tabs or site-wide policies and saves only PATCH /api/user/profile', async () => {
    const calls: Array<{ url: string; method: string; body?: string; hasSignal: boolean }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || 'GET').toUpperCase();
        calls.push({
          url,
          method,
          body: typeof init?.body === 'string' ? init.body : undefined,
          hasSignal: Boolean(init?.signal),
        });
        if (url === '/api/user/oauth-identities') {
          return jsonEnvelope([{ provider: 'github', name: 'GitHub', bound_at: '2026-02-01T00:00:00Z' }]);
        }
        if (url === '/api/oauth/providers') {
          return jsonEnvelope([
            { provider: 'github', name: 'GitHub', configured: true, enabled: true },
            { provider: 'google', name: 'Google', configured: true, enabled: true },
          ]);
        }
        if (url === '/api/auth/login-settings') {
          return jsonEnvelope({ passkey_enabled: true });
        }
        if (url === '/api/user/passkeys') {
          return jsonEnvelope([{ id: 12, name: 'MacBook Touch ID', created_at: '2026-02-10T00:00:00Z' }]);
        }
        if (url === '/api/user/profile' && method === 'PATCH') {
          return jsonEnvelope({ user: { ...rootUser, nickname: 'NewNick' } });
        }
        return jsonEnvelope({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AccountSettingsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 纵向三节，无内层 Tabs，无全站登录策略配置项
    expect(container.querySelectorAll('[data-account-section]')).toHaveLength(3);
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.textContent).not.toContain('Turnstile');
    expect(container.textContent).not.toContain('开放注册');

    // 所有 GET 查询均透传 AbortSignal
    const getCalls = calls.filter((call) => call.method === 'GET');
    expect(getCalls.length).toBeGreaterThanOrEqual(4);
    expect(getCalls.every((call) => call.hasSignal)).toBe(true);

    // 初始干净态不显示底部保存栏
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    // 修改昵称后浮现底部保存栏
    const input = container.querySelector<HTMLInputElement>('#account-nickname-input')!;
    await act(async () => {
      setInputValue(input, 'NewNick');
    });
    expect(container.querySelector('[data-settings-save-bar="true"]')).not.toBeNull();

    // 点击「放弃更改」恢复原昵称并隐藏保存栏
    const discardBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-settings-save-bar="true"] button')).find(
      (btn) => btn.textContent?.includes('放弃更改')
    )!;
    await act(async () => {
      discardBtn.click();
    });
    expect(input.value).toBe('OldNick');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    // 重新修改并点击保存：仅触发 PATCH /api/user/profile，绝不触发解绑或删除通行密钥
    await act(async () => {
      setInputValue(input, 'NewNick');
    });
    const saveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-settings-save-bar="true"] button')).find(
      (btn) => btn.textContent?.includes('保存更改')
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flush();

    const writeCalls = calls.filter((call) => call.method !== 'GET');
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]).toMatchObject({
      url: '/api/user/profile',
      method: 'PATCH',
      body: JSON.stringify({ nickname: 'NewNick' }),
    });
    expect(calls.some((call) => call.url.startsWith('/api/admin'))).toBe(false);
  });

  it('requires ConfirmModal confirmation before unbinding OAuth or deleting passkeys and redirects OAuth bind to /app/account', async () => {
    const deleteCalls: string[] = [];
    const navigateExternal = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'DELETE') {
          deleteCalls.push(url);
          return jsonEnvelope({ unbound: true });
        }
        if (url === '/api/user/oauth-identities') {
          return jsonEnvelope([{ provider: 'github', name: 'GitHub', bound_at: '2026-02-01T00:00:00Z' }]);
        }
        if (url === '/api/oauth/providers') {
          return jsonEnvelope([
            { provider: 'github', name: 'GitHub', configured: true, enabled: true },
            { provider: 'google', name: 'Google', configured: true, enabled: true },
          ]);
        }
        if (url === '/api/auth/login-settings') {
          return jsonEnvelope({ passkey_enabled: true });
        }
        if (url === '/api/user/passkeys') {
          return jsonEnvelope([{ id: 12, name: 'MacBook Touch ID', created_at: '2026-02-10T00:00:00Z' }]);
        }
        return jsonEnvelope({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AccountSettingsPage onNavigateExternal={navigateExternal} />
        </QueryClientProvider>
      );
    });
    await flush();

    // 点击未绑定 Google 的「绑定」按钮，精确跳转到带 /app/account 回跳地址的绑定入口
    const googleRow = container.querySelector('[data-oauth-provider="google"]')!;
    const bindBtn = googleRow.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      bindBtn.click();
    });
    expect(navigateExternal).toHaveBeenCalledTimes(1);
    expect(navigateExternal).toHaveBeenCalledWith(
      '/api/oauth/google/login?mode=bind&redirect=%2Fapp%2Faccount'
    );

    // 点击解绑后必须先弹 ConfirmModal，不会立刻发 DELETE
    const githubRow = container.querySelector('[data-oauth-provider="github"]')!;
    const unbindBtn = githubRow.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      unbindBtn.click();
    });
    expect(deleteCalls).toHaveLength(0);
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 取消二次确认不发请求
    const cancelBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (btn) => btn.textContent?.includes('取消')
    )!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(deleteCalls).toHaveLength(0);

    // 重新点击并确认解绑才发 DELETE /api/user/oauth-identities/github
    await act(async () => {
      unbindBtn.click();
    });
    const confirmUnbindBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (btn) => btn.textContent?.includes('确认解绑')
    )!;
    await act(async () => {
      confirmUnbindBtn.click();
    });
    await flush();
    expect(deleteCalls).toEqual(['/api/user/oauth-identities/github']);

    // 删除通行密钥也必须经 ConfirmModal 二次确认
    const passkeyRow = container.querySelector('[data-row-key="passkey-12"]')!;
    const deletePasskeyBtn = passkeyRow.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      deletePasskeyBtn.click();
    });
    expect(deleteCalls).toEqual(['/api/user/oauth-identities/github']);
    const confirmDeleteBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (btn) => btn.textContent?.includes('删除')
    )!;
    await act(async () => {
      confirmDeleteBtn.click();
    });
    await flush();
    expect(deleteCalls).toEqual(['/api/user/oauth-identities/github', '/api/user/passkeys/12']);
  });
});
