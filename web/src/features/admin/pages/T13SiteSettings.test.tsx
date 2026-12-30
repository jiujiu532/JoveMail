import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { useAppStore } from '../../../store';
import { AdminGlobalPoliciesPage } from './AdminGlobalPoliciesPage';
import { AdminLoginSecurityPage } from './AdminLoginSecurityPage';
import { AdminOAuthSettingsPage } from './AdminOAuthSettingsPage';
import { AdminRegistrationSettingsPage } from './AdminRegistrationSettingsPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const ok = (data: unknown) => Response.json({ success: true, data });

function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('T13.2 site settings split pages (A25 / A26 / A27 / A28)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('A27 AdminLoginSecurityPage: toggling Passkey switch does NOT send immediate request until SettingsSaveBar save', async () => {
    let security = {
      version: 3,
      turnstile_enabled: false,
      turnstile_site_key: '',
      turnstile_secret_key_set: false,
      passkey_enabled: false,
      updated_at: '2026-05-01T00:00:00Z',
    };
    const patches: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/admin/login-security' && (!init?.method || init.method === 'GET')) {
          return ok(security);
        }
        if (path === '/api/admin/login-security' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          security = {
            ...security,
            passkey_enabled:
              typeof body.passkey_enabled === 'boolean'
                ? body.passkey_enabled
                : security.passkey_enabled,
            turnstile_enabled:
              typeof body.turnstile_enabled === 'boolean'
                ? body.turnstile_enabled
                : security.turnstile_enabled,
            turnstile_site_key:
              typeof body.turnstile_site_key === 'string'
                ? body.turnstile_site_key
                : security.turnstile_site_key,
            version: security.version + 1,
          };
          return ok(security);
        }
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminLoginSecurityPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 单独点击 Passkey 开关：仅进入本地草稿，绝不发起任何 PATCH 请求
    const passkeySwitch = container.querySelector<HTMLButtonElement>(
      '[data-settings-field="passkey_enabled"]'
    )!;
    await act(async () => passkeySwitch.click());
    await settle();
    expect(patches).toHaveLength(0);
    expect(passkeySwitch.getAttribute('aria-checked')).toBe('true');

    // 点击底部保存栏后才统一提交 PATCH /api/admin/login-security
    const saveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('保存登录安全')
    )!;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => saveBtn.click());
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      expected_version: 3,
      passkey_enabled: true,
    });
    expect('registration_open' in patches[0]).toBe(false);
  });

  it('A27 AdminLoginSecurityPage: handles 409 conflict diff without echoing plaintext secret, resets stale clearSecret on rebase, and saves with new expected_version', async () => {
    const secretPlain = 'TOP-SECRET-TS-555';
    let security = {
      version: 5,
      turnstile_enabled: false,
      turnstile_site_key: '0x4OLD',
      turnstile_secret_key_set: true,
      passkey_enabled: false,
      updated_at: '2026-05-01T00:00:00Z',
    };
    const patches: Array<Record<string, unknown>> = [];
    let forceConflictOnce = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/admin/login-security' && (!init?.method || init.method === 'GET')) {
          return ok(security);
        }
        if (path === '/api/admin/login-security' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          if (forceConflictOnce) {
            forceConflictOnce = false;
            security = {
              ...security,
              version: 6,
              turnstile_site_key: '0x4REMOTE',
              turnstile_secret_key_set: false,
              passkey_enabled: true,
            };
            return Response.json(
              {
                success: false,
                code: VERSION_CONFLICT_CODE,
                error: 'version conflict',
                data: { current_version: 6, latest: security },
              },
              { status: 409 }
            );
          }
          security = {
            ...security,
            turnstile_site_key:
              typeof body.turnstile_site_key === 'string'
                ? body.turnstile_site_key
                : security.turnstile_site_key,
            turnstile_secret_key_set:
              body.clear_turnstile_secret_key === true
                ? false
                : typeof body.turnstile_secret_key === 'string' && body.turnstile_secret_key !== ''
                  ? true
                  : security.turnstile_secret_key_set,
            version: security.version + 1,
          };
          return ok(security);
        }
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminLoginSecurityPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 1. 修改 site_key 并输入新明文密钥后提交，触发 409：差异面板展示字段差异且绝不回显明文密钥
    const siteKeyInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="turnstile_site_key"]'
    )!;
    const secretInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="turnstile_secret_key"]'
    )!;
    setInput(siteKeyInput, '0x4DRAFT');
    setInput(secretInput, secretPlain);
    await settle();

    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存登录安全')
      )!;
    await act(async () => saveBtn().click());
    await settle();

    const conflictBox = container.querySelector('[data-settings-conflict="true"]');
    expect(conflictBox).not.toBeNull();
    expect(conflictBox?.textContent).toContain('0x4REMOTE');
    expect(conflictBox?.textContent).toContain('0x4DRAFT');
    expect(container.textContent).not.toContain(secretPlain);

    // 2. 点击「基于 v6 继续编辑」后带 expected_version=6 成功保存
    const rebaseBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('基于 v6 继续编辑')
    )!;
    await act(async () => rebaseBtn.click());
    await settle();
    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();

    await act(async () => saveBtn().click());
    await settle();
    expect(patches).toHaveLength(2);
    expect(patches[1]).toMatchObject({
      expected_version: 6,
      turnstile_site_key: '0x4DRAFT',
      turnstile_secret_key: secretPlain,
    });

    // 3. L2：勾选 clearSecret 后触发远端已清空（turnstile_secret_key_set=false）的 409，rebase 后自动复位 clearSecret
    forceConflictOnce = true;
    const clearSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label*="清空已配置的 Turnstile Secret Key"]'
    )!;
    await act(async () => clearSwitch.click());
    setInput(siteKeyInput, '0x4DRAFT2');
    await settle();
    await act(async () => saveBtn().click());
    await settle();

    const rebaseBtn2 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('基于 v6 继续编辑')
    )!;
    await act(async () => rebaseBtn2.click());
    await settle();

    await act(async () => saveBtn().click());
    await settle();
    expect(patches[patches.length - 1]).toMatchObject({
      expected_version: 6,
      turnstile_site_key: '0x4DRAFT2',
    });
    expect('clear_turnstile_secret_key' in patches[patches.length - 1]).toBe(false);
  });

  it('A28 AdminGlobalPoliciesPage: defaults export_retention_hours to 24, blocks 0 and 169, keeps timezone readonly, and handles 409 diff', async () => {
    let settings = {
      version: 4,
      public_domain_mailbox_limit: 5,
      user_daily_public_mailbox_limit: 0,
      require_public_domain_for_quota: false,
      enable_user_onboarding: true,
      storage_warn_percent: 80,
      storage_warn_message: '存储已超过 {percent}%',
      export_retention_hours: 24,
      business_timezone: 'Asia/Shanghai',
      calendar_source: 'system_local',
      calendar_confirmed_at: '2026-05-01T00:00:00Z',
    };
    const patches: Array<Record<string, unknown>> = [];
    let forceConflictOnce = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/admin/quota-settings' && (!init?.method || init.method === 'GET')) {
          return ok(settings);
        }
        if (path === '/api/admin/quota-settings' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          if (forceConflictOnce) {
            forceConflictOnce = false;
            settings = { ...settings, version: settings.version + 1, export_retention_hours: 48 };
            return Response.json(
              {
                success: false,
                code: VERSION_CONFLICT_CODE,
                error: 'version conflict',
                data: { current_version: settings.version, latest: settings },
              },
              { status: 409 }
            );
          }
          const { expected_version: _v, ...rest } = body;
          settings = {
            ...settings,
            ...(rest as Partial<typeof settings>),
            version: settings.version + 1,
          };
          return ok(settings);
        }
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminGlobalPoliciesPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 1. 只读时区卡渲染且展示业务时区，无任何可编辑输入框
    const tzCard = container.querySelector('[data-testid="site-timezone-readonly-card"]');
    expect(tzCard).not.toBeNull();
    expect(tzCard?.textContent).toContain('Asia/Shanghai');

    // 2. 导出保留时长默认 24；输入 0 或 169 本地校验报错并阻止提交
    const retentionInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="export_retention_hours"]'
    )!;
    expect(retentionInput.value).toBe('24');

    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存全局策略')
      )!;

    for (const invalid of ['0', '169', '-5', '12.5', '']) {
      setInput(retentionInput, invalid);
      await settle();
      await act(async () => saveBtn().click());
      await settle();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('1 到 168');
    }
    expect(patches).toHaveLength(0);

    // 3. 输入合法值 72 并清空告警文案保存：不携带 business_timezone
    const warnMsgInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="storage_warn_message"]'
    )!;
    setInput(retentionInput, '72');
    setInput(warnMsgInput, '');
    await settle();
    expect(saveBtn().disabled).toBe(false);
    await act(async () => saveBtn().click());
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({
      expected_version: 4,
      export_retention_hours: 72,
      storage_warn_message: '',
    });
    expect('business_timezone' in patches[0]).toBe(false);
    expect('user_daily_public_mailbox_limit' in patches[0]).toBe(false);

    // 4. 409 冲突保留本地草稿并展示差异核对区
    forceConflictOnce = true;
    setInput(retentionInput, '96');
    await settle();
    await act(async () => saveBtn().click());
    await settle();

    expect(retentionInput.value).toBe('96');
    expect(container.textContent).toContain('保存冲突');
    expect(container.textContent).toContain('48 小时');
    expect(container.textContent).toContain('96 小时');
  });

  it('A25 AdminRegistrationSettingsPage: follows flat AdminRegistrationTestEmailResponse (failed blocks, succeeded unlocks + PATCH) and handles 409 conflict diff/rebase', async () => {
    const smtpSecretPlain = 'TOP-SECRET-SMTP-999';
    let registration = {
      version: 1,
      registration_open: true,
      email_registration_enabled: false,
      email_verification_mode: 'internal' as 'internal' | 'smtp',
      internal_sender_prefix: 'no-reply',
      smtp_host: '',
      smtp_port: 587,
      smtp_security: 'starttls' as const,
      smtp_username: '',
      smtp_password_set: true,
      smtp_from_name: '',
      smtp_from_email: '',
      email_delivery_ready: false,
      email_delivery_tested_at: null as string | null,
      email_delivery_test_recipient: '',
      updated_at: '2026-05-01T00:00:00Z',
    };
    const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    let testEmailOutcome: 'failed' | 'succeeded' = 'failed';
    let forceConflictOnce = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        const method = init?.method || 'GET';
        const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        requests.push({ method, path, body: parsedBody });
        if (path === '/api/admin/registration-settings' && method === 'GET') {
          return ok(registration);
        }
        if (path === '/api/admin/registration-settings/test-email' && method === 'POST') {
          if (testEmailOutcome === 'failed') {
            return ok({
              ...registration,
              tested_mode: 'internal',
              delivery_id: 'dlv-fail-1',
              email_delivery_status: 'failed',
              email_delivery_error: 'SMTP auth rejected',
              sent: false,
            });
          }
          return ok({
            ...registration,
            tested_mode: 'internal',
            delivery_id: 'dlv-ok-2',
            email_delivery_status: 'succeeded',
            email_delivery_error: '',
            sent: true,
          });
        }
        if (path === '/api/email-deliveries/dlv-fail-1' && method === 'GET') {
          return ok({
            id: 'dlv-fail-1',
            status: 'failed',
            error: 'SMTP auth rejected',
          });
        }
        if (path === '/api/email-deliveries/dlv-ok-2' && method === 'GET') {
          return ok({
            id: 'dlv-ok-2',
            status: 'succeeded',
            error: '',
          });
        }
        if (path === '/api/admin/registration-settings' && method === 'PATCH') {
          if (forceConflictOnce) {
            forceConflictOnce = false;
            registration = {
              ...registration,
              version: 5,
              internal_sender_prefix: 'remote-noreply',
              smtp_password_set: false,
            };
            return Response.json(
              {
                success: false,
                code: VERSION_CONFLICT_CODE,
                error: 'version conflict',
                data: { current_version: 5, latest: registration },
              },
              { status: 409 }
            );
          }
          const { expected_version: _v, smtp_password, clear_smtp_password, ...rest } = parsedBody ?? {};
          registration = {
            ...registration,
            ...(rest as Partial<typeof registration>),
            smtp_password_set:
              clear_smtp_password === true
                ? false
                : typeof smtp_password === 'string' && smtp_password !== ''
                  ? true
                  : registration.smtp_password_set,
            version: registration.version + 1,
          };
          return ok(registration);
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminRegistrationSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const emailRegSwitch = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-settings-field="email_registration_enabled"]'
      )!;
    const sendTestBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('测试')
      )!;
    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存注册与发信')
      )!;

    // 1. 未测试前尝试开启邮箱注册被阻断
    expect(emailRegSwitch().getAttribute('aria-checked')).toBe('false');
    await act(async () => emailRegSwitch().click());
    await settle();
    expect(emailRegSwitch().getAttribute('aria-checked')).toBe('false');
    expect(toast.error).toHaveBeenCalled();

    // 2. 发信测试返回扁平 failed：继续阻断开启邮箱注册，绝不 PATCH
    const testRecipientInput = container.querySelector<HTMLInputElement>('input[type="email"]')!;
    setInput(testRecipientInput, 'verify@example.test');
    await settle();
    await act(async () => sendTestBtn().click());
    await settle();
    await act(async () => emailRegSwitch().click());
    await settle();
    expect(emailRegSwitch().getAttribute('aria-checked')).toBe('false');
    expect(requests.some((r) => r.method === 'PATCH')).toBe(false);

    // 3. 发信测试返回扁平 succeeded：仍不自动发布，但解锁邮箱注册开关并可保存 PATCH
    testEmailOutcome = 'succeeded';
    await act(async () => sendTestBtn().click());
    await settle();
    expect(requests.some((r) => r.method === 'PATCH')).toBe(false);

    await act(async () => emailRegSwitch().click());
    await settle();
    expect(emailRegSwitch().getAttribute('aria-checked')).toBe('true');

    await act(async () => saveBtn().click());
    await settle();
    const firstPatch = requests.find((r) => r.method === 'PATCH');
    expect(firstPatch?.path).toBe('/api/admin/registration-settings');
    expect(firstPatch?.body).toMatchObject({
      expected_version: 1,
      email_registration_enabled: true,
    });
    expect(requests.some((r) => r.path.includes('/api/admin/login-settings'))).toBe(false);

    // 4. 409 冲突差异、SMTP 密码明文绝不回显与 rebase 后带 expected_version=5 成功保存
    forceConflictOnce = true;
    const prefixInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="internal_sender_prefix"]'
    )!;
    setInput(prefixInput, 'draft-noreply');
    // 切到 SMTP 输入密码以验证明文绝不回显，再切回站内或保留 SMTP
    const smtpTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      (b) => /SMTP/.test(b.textContent ?? '')
    )!;
    await act(async () => smtpTab.click());
    await settle();
    setInput(
      container.querySelector<HTMLInputElement>('[data-settings-field="smtp_host"]')!,
      'smtp.draft.test'
    );
    setInput(
      container.querySelector<HTMLInputElement>('[data-settings-field="smtp_from_email"]')!,
      'mailer@draft.test'
    );
    setInput(
      container.querySelector<HTMLInputElement>('[data-settings-field="smtp_password"]')!,
      smtpSecretPlain
    );
    await settle();

    await act(async () => saveBtn().click());
    await settle();

    const conflictBox = container.querySelector('[data-settings-conflict="true"]');
    expect(conflictBox).not.toBeNull();
    expect(conflictBox?.textContent).toContain('remote-noreply');
    expect(conflictBox?.textContent).toContain('draft-noreply');
    expect(container.textContent).not.toContain(smtpSecretPlain);

    const rebaseBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('基于 v5 继续编辑')
    )!;
    await act(async () => rebaseBtn.click());
    await settle();
    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();

    await act(async () => saveBtn().click());
    await settle();
    const patches = requests.filter((r) => r.method === 'PATCH');
    expect(patches[patches.length - 1].body).toMatchObject({
      expected_version: 5,
      smtp_host: 'smtp.draft.test',
      smtp_password: smtpSecretPlain,
    });

    // 5. L2：勾选 clearPassword 后触发远端已清空（smtp_password_set=false）的 409，rebase 后自动复位 clearPassword
    forceConflictOnce = true;
    const clearSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label*="清空已配置的 SMTP 密码"]'
    )!;
    await act(async () => clearSwitch.click());
    setInput(
      container.querySelector<HTMLInputElement>('[data-settings-field="smtp_host"]')!,
      'smtp.draft2.test'
    );
    await settle();
    await act(async () => saveBtn().click());
    await settle();

    const rebaseBtn2 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('基于 v5 继续编辑')
    )!;
    await act(async () => rebaseBtn2.click());
    await settle();
    await act(async () => saveBtn().click());
    await settle();
    const lastPatch = requests.filter((r) => r.method === 'PATCH').at(-1);
    expect(lastPatch?.body).toMatchObject({
      expected_version: 5,
      smtp_host: 'smtp.draft2.test',
    });
    expect('clear_smtp_password' in (lastPatch?.body ?? {})).toBe(false);
  });

  it('A26 AdminOAuthSettingsPage: sends explicit clear_client_secret and handles per-provider 409 conflict diff, secret non-echo, and L2 clear reset on rebase', async () => {
    const oauthSecretPlain = 'TOP-SECRET-OAUTH-777';
    let provider = {
      provider: 'github',
      name: 'GitHub',
      enabled: true,
      configured: true,
      version: 2,
      client_secret_set: true,
      auth_url: '',
      client_id: 'gh-client-1',
      redirect_url: 'https://mail.example.test/api/oauth/github/callback',
    };
    const patches: Array<Record<string, unknown>> = [];
    let forceConflictOnce = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/admin/oauth/providers') return ok([provider]);
        if (path === '/api/admin/oauth/providers/github' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          if (forceConflictOnce) {
            forceConflictOnce = false;
            provider = {
              ...provider,
              version: 4,
              client_id: 'gh-remote-v4',
              client_secret_set: false,
            };
            return Response.json(
              {
                success: false,
                code: VERSION_CONFLICT_CODE,
                error: 'version conflict',
                data: { current_version: 4, latest: provider },
              },
              { status: 409 }
            );
          }
          provider = {
            ...provider,
            client_id: typeof body.client_id === 'string' ? body.client_id : provider.client_id,
            client_secret_set:
              body.clear_client_secret === true
                ? false
                : typeof body.client_secret === 'string' && body.client_secret !== ''
                  ? true
                  : provider.client_secret_set,
            version: provider.version + 1,
          };
          return ok(provider);
        }
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminOAuthSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const openEdit = async () => {
      const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        /配置|编辑/.test(b.textContent ?? '')
      )!;
      await act(async () => editBtn.click());
      await settle();
    };

    // 1. 显式 clear_client_secret 保存成功
    await openEdit();
    let dialog = document.querySelector('[role="dialog"]')!;
    const clearSwitch = dialog.querySelector<HTMLButtonElement>(
      '[data-settings-field="clear_client_secret"]'
    )!;
    await act(async () => clearSwitch.click());
    await settle();
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      expected_version: 2,
      clear_client_secret: true,
    });
    expect('client_secret' in patches[0]).toBe(false);

    // 2. 409 冲突：输入新密钥与 client_id 触发 409，差异面板展示远端 vs 草稿、绝不回显明文，rebase 后带 expected_version=4 保存
    provider = { ...provider, version: 3, client_secret_set: true };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['admin', 'oauth-providers'] });
    });
    await settle();
    await openEdit();
    dialog = document.querySelector('[role="dialog"]')!;
    forceConflictOnce = true;
    setInput(dialog.querySelector<HTMLInputElement>('[data-settings-field="client_id"]')!, 'gh-draft-id');
    setInput(dialog.querySelector<HTMLInputElement>('[data-settings-field="client_secret"]')!, oauthSecretPlain);
    await settle();
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();

    const conflictBox = dialog.querySelector('[data-settings-conflict="true"]');
    expect(conflictBox).not.toBeNull();
    expect(conflictBox?.textContent).toContain('gh-remote-v4');
    expect(conflictBox?.textContent).toContain('gh-draft-id');
    expect(dialog.textContent).not.toContain(oauthSecretPlain);

    const rebaseBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('基于 v4 继续编辑')
    )!;
    await act(async () => rebaseBtn.click());
    await settle();
    expect(dialog.querySelector('[data-settings-conflict="true"]')).toBeNull();

    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();
    expect(patches[patches.length - 1]).toMatchObject({
      expected_version: 4,
      client_id: 'gh-draft-id',
      client_secret: oauthSecretPlain,
    });

    // 3. L2：勾选 clear_client_secret 后遇远端 client_secret_set=false 的 409，rebase 自动复位 clearSecret
    await openEdit();
    dialog = document.querySelector('[role="dialog"]')!;
    forceConflictOnce = true;
    const clearSwitch2 = dialog.querySelector<HTMLButtonElement>(
      '[data-settings-field="clear_client_secret"]'
    )!;
    await act(async () => clearSwitch2.click());
    setInput(dialog.querySelector<HTMLInputElement>('[data-settings-field="client_id"]')!, 'gh-draft-id-2');
    await settle();
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();

    const rebaseBtn2 = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('基于 v4 继续编辑')
    )!;
    await act(async () => rebaseBtn2.click());
    await settle();
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();
    expect(patches[patches.length - 1]).toMatchObject({
      expected_version: 4,
      client_id: 'gh-draft-id-2',
    });
    expect('clear_client_secret' in patches[patches.length - 1]).toBe(false);
  });
});
