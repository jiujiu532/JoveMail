import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { AdminPlansPage } from './AdminPlansPage';
import { AdminBillingRulesPage } from './AdminBillingRulesPage';
import { AdminPaymentSettingsPage } from './AdminPaymentSettingsPage';
import { AdminOAuthSettingsPage } from './AdminOAuthSettingsPage';
import { AdminLoginSecurityPage } from './AdminLoginSecurityPage';
import { AdminRegistrationSettingsPage } from './AdminRegistrationSettingsPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }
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

describe('T07 retained settings pages version passthrough & cache sync', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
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

  it('AdminPlansPage increments expected_version across consecutive plan edits via cache sync', async () => {
    let plan = {
      id: 11,
      version: 1,
      code: 'pro',
      name: 'Pro',
      tagline: 'v1',
      sort_order: 1,
      is_active: true,
      featured: false,
      listed: true,
      price_monthly_cents: 1000,
      price_quarterly_cents: 2700,
      price_yearly_cents: 9900,
      duration_days: 30,
      tier: 2,
      domain_free_monthly: 2,
      rental_discount_bps: 1000,
      quota_json: '{"mailboxes_total":100}'
    };
    const patches: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/plans' && (!init.method || init.method === 'GET')) {
          return ok({ plans: [plan] });
        }
        if (path === '/api/admin/plans/11' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          plan = {
            ...plan,
            name: String(body.name ?? plan.name),
            version: plan.version + 1
          };
          return ok(plan);
        }
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminPlansPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const editOnce = async (nextName: string) => {
      const editBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('编辑')
      )!;
      await act(async () => editBtn.click());
      await settle();

      const dialog = document.querySelector('[role="dialog"]')!;
      const nameInput = dialog.querySelectorAll<HTMLInputElement>('input.input')[1]!;
      setInput(nameInput, nextName);

      const submitBtn = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      await act(async () => submitBtn.click());
      await settle();
    };

    await editOnce('Pro v2');
    await editOnce('Pro v3');

    expect(patches.map((p) => p.expected_version)).toEqual([1, 2]);
  });

  it('Site settings split pages send independent expected_version to OAuth, login-security, and registration-settings endpoints', async () => {
    let provider = {
      provider: 'github',
      name: 'GitHub',
      enabled: false,
      configured: false,
      version: 0,
      client_secret_set: false,
      auth_url: '',
      client_id: '',
      redirect_url: 'https://mail.example.test/api/oauth/github/callback'
    };
    let registration = {
      version: 2,
      registration_open: false,
      email_registration_enabled: false,
      email_verification_mode: 'internal' as const,
      internal_sender_prefix: 'no-reply',
      smtp_host: '',
      smtp_port: 587,
      smtp_security: 'starttls' as const,
      smtp_username: '',
      smtp_password_set: false,
      smtp_from_name: '',
      smtp_from_email: '',
      email_delivery_ready: false,
      email_delivery_tested_at: null,
      email_delivery_test_recipient: '',
      updated_at: '2026-05-01T00:00:00Z'
    };
    let security = {
      version: 5,
      turnstile_enabled: false,
      turnstile_site_key: '',
      turnstile_secret_key_set: false,
      passkey_enabled: false,
      updated_at: '2026-05-01T00:00:00Z'
    };
    const oauthPatches: Array<Record<string, unknown>> = [];
    const securityPatches: Array<Record<string, unknown>> = [];
    const registrationPatches: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/oauth/providers') return ok([provider]);
        if (path === '/api/admin/oauth/providers/github' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          oauthPatches.push(body);
          provider = {
            ...provider,
            client_id: String(body.client_id ?? provider.client_id),
            version: provider.version + 1,
            configured: true,
            client_secret_set: true
          };
          return ok(provider);
        }
        if (path === '/api/admin/login-security' && (!init.method || init.method === 'GET')) {
          return ok(security);
        }
        if (path === '/api/admin/login-security' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          securityPatches.push(body);
          security = {
            ...security,
            passkey_enabled:
              typeof body.passkey_enabled === 'boolean'
                ? body.passkey_enabled
                : security.passkey_enabled,
            version: security.version + 1
          };
          return ok(security);
        }
        if (path === '/api/admin/registration-settings' && (!init.method || init.method === 'GET')) {
          return ok(registration);
        }
        if (path === '/api/admin/registration-settings' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          registrationPatches.push(body);
          registration = {
            ...registration,
            registration_open:
              typeof body.registration_open === 'boolean'
                ? body.registration_open
                : registration.registration_open,
            version: registration.version + 1
          };
          return ok(registration);
        }
        return ok({});
      })
    );

    // 1. OAuth 首存 expected_version=0，二次编辑 expected_version=1
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminOAuthSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const editOAuth = async (cid: string, secret?: string) => {
      const cfgBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        /配置|编辑/.test(b.textContent ?? '')
      )!;
      await act(async () => cfgBtn.click());
      await settle();
      const dialog = document.querySelector('[role="dialog"]')!;
      const inputs = Array.from(dialog.querySelectorAll<HTMLInputElement>('input'));
      setInput(inputs[0], cid);
      if (secret) setInput(inputs[1], secret);
      const saveBtn = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      await act(async () => saveBtn.click());
      await settle();
    };

    await editOAuth('gh-id-1', 'gh-sec-1');
    await editOAuth('gh-id-2');
    expect(oauthPatches.map((p) => p.expected_version)).toEqual([0, 1]);

    // 2. 登录安全页：点击 Passkey 开关不即时发请求，点击保存栏才提交 expected_version=5 -> 6
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminLoginSecurityPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const passkeySwitch = () =>
      container.querySelector<HTMLButtonElement>('[data-settings-field="passkey_enabled"]')!;
    const saveSecurityBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存登录安全')
      )!;

    await act(async () => passkeySwitch().click());
    await settle();
    expect(securityPatches).toHaveLength(0);
    await act(async () => saveSecurityBtn().click());
    await settle();

    await act(async () => passkeySwitch().click());
    await settle();
    expect(securityPatches).toHaveLength(1);
    await act(async () => saveSecurityBtn().click());
    await settle();

    expect(securityPatches.map((p) => p.expected_version)).toEqual([5, 6]);
    expect(securityPatches.every((p) => !('expected_registration_version' in p))).toBe(true);

    // 3. 注册与验证页：保存携带 expected_version=2 到 /api/admin/registration-settings
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminRegistrationSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const regSwitch = container.querySelector<HTMLButtonElement>(
      '[data-settings-field="registration_open"]'
    )!;
    await act(async () => regSwitch.click());
    await settle();
    const saveRegBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('保存注册与发信设置')
    )!;
    await act(async () => saveRegBtn.click());
    await settle();

    expect(registrationPatches).toHaveLength(1);
    expect(registrationPatches[0]).toMatchObject({
      expected_version: 2,
      registration_open: true
    });
    expect('expected_security_version' in registrationPatches[0]).toBe(false);
  });

  it('AdminBillingRulesPage and AdminPaymentSettingsPage save independently with isolated versions and caches', async () => {
    let rules = {
      version: 4,
      domain_unit_cents: 100,
      outlook_unit_cents: 200,
      topup_cents: 1000,
      api_pack_cents: 500,
      api_pack_calls: 1000,
      updated_at: '2026-05-01T00:00:00Z'
    };
    let payment = {
      version: 7,
      epay_gateway_url: 'https://pay.example.test',
      epay_pid: 'pid-1',
      epay_key_set: true,
      epay_channel: 'alipay',
      manual_claim_note: 'note',
      updated_at: '2026-05-01T00:00:00Z'
    };
    const rulePatches: Array<Record<string, unknown>> = [];
    const paymentPatches: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/billing-rules' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          rulePatches.push(body);
          rules = {
            ...rules,
            topup_cents: Number(body.topup_cents ?? rules.topup_cents),
            version: rules.version + 1
          };
          return ok(rules);
        }
        if (path === '/api/admin/billing-rules') return ok(rules);

        if (path === '/api/admin/payment-settings' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          paymentPatches.push(body);
          payment = {
            ...payment,
            epay_pid: String(body.epay_pid ?? payment.epay_pid),
            version: payment.version + 1
          };
          return ok(payment);
        }
        if (path === '/api/admin/payment-settings') return ok(payment);
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminBillingRulesPage />
          <AdminPaymentSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const topupInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="topup_cents"]'
    )!;
    const pidInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="epay_pid"]'
    )!;

    setInput(topupInput, '20.00');
    setInput(pidInput, 'pid-2');

    const saveRulesBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存计费规则')
    )!;
    const savePaymentBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存支付配置')
    )!;

    await act(async () => {
      saveRulesBtn.click();
      savePaymentBtn.click();
    });
    await settle();

    expect(rulePatches).toHaveLength(1);
    expect(rulePatches[0]).toMatchObject({
      expected_version: 4,
      topup_cents: 2000
    });
    expect('epay_pid' in rulePatches[0]).toBe(false);
    expect('expected_payment_version' in rulePatches[0]).toBe(false);

    expect(paymentPatches).toHaveLength(1);
    expect(paymentPatches[0]).toEqual({
      expected_version: 7,
      epay_pid: 'pid-2'
    });
    expect('topup_cents' in paymentPatches[0]).toBe(false);
    expect('expected_pricing_version' in paymentPatches[0]).toBe(false);

    expect(client.getQueryData(queryKeys.admin.billingRules)).toMatchObject({
      version: 5,
      topup_cents: 2000
    });
    expect(client.getQueryData(queryKeys.admin.paymentSettings)).toMatchObject({
      version: 8,
      epay_pid: 'pid-2'
    });
  });

  it('AdminPaymentSettingsPage clears EPay key with clear_epay_key=true and expected_version without empty epay_key', async () => {
    const payment = {
      version: 7,
      epay_gateway_url: 'https://pay.example.test',
      epay_pid: 'pid-1',
      epay_key_set: true,
      epay_channel: 'alipay',
      manual_claim_note: 'note',
      updated_at: '2026-05-01T00:00:00Z'
    };
    const patches: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/payment-settings' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          // 模拟后端 resolveSecretField 契约：仅当显式 clear_epay_key === true 时才清除密钥
          const cleared = body.clear_epay_key === true;
          return ok({
            ...payment,
            epay_key_set: !cleared,
            version: payment.version + 1
          });
        }
        if (path === '/api/admin/payment-settings') return ok(payment);
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminPaymentSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const clearSwitch = container.querySelector<HTMLButtonElement>(
      '[aria-label="保存时清空已配置的易支付密钥"]'
    )!;
    await act(async () => clearSwitch.click());
    await settle();

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存支付配置')
    )!;
    await act(async () => saveBtn.click());
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({
      clear_epay_key: true,
      expected_version: 7
    });
    expect('epay_key' in patches[0]).toBe(false);
    expect('expected_pricing_version' in patches[0]).toBe(false);
    expect(client.getQueryData(queryKeys.admin.paymentSettings)).toMatchObject({
      version: 8,
      epay_key_set: false
    });
  });
});
