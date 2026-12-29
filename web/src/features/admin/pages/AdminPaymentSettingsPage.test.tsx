import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EPAY_IN_FLIGHT_ORDERS_CODE } from '../../../lib/billingErrors';
import { VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { AdminPaymentSettingsPage } from './AdminPaymentSettingsPage';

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

const INITIAL_PAYMENT = {
  version: 7,
  epay_gateway_url: 'https://pay.example.test',
  epay_pid: 'pid-1001',
  epay_key_set: true,
  epay_channel: 'alipay',
  manual_claim_note: 'Original manual transfer instructions',
  updated_at: '2026-05-01T00:00:00Z'
};

describe('AdminPaymentSettingsPage (T10 A19)', () => {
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
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('keeps existing key when blank, replaces key via ref without leaking secret, clears key with clear_epay_key=true, and leaves billingRules cache untouched', async () => {
    const billingRulesSentinel = {
      version: 12,
      domain_unit_cents: 100,
      outlook_unit_cents: 200,
      topup_cents: 1000,
      api_pack_cents: 500,
      api_pack_calls: 1000
    };
    client.setQueryData(queryKeys.admin.billingRules, billingRulesSentinel);
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    let serverState = { ...INITIAL_PAYMENT };
    const patches: Array<Record<string, unknown>> = [];
    const requestedPaths: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        requestedPaths.push(path);
        if (path === '/api/admin/payment-settings' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          serverState = {
            ...serverState,
            manual_claim_note:
              typeof body.manual_claim_note === 'string'
                ? body.manual_claim_note
                : serverState.manual_claim_note,
            epay_key_set:
              body.clear_epay_key === true
                ? false
                : typeof body.epay_key === 'string' && body.epay_key.length > 0
                  ? true
                  : serverState.epay_key_set,
            version: serverState.version + 1
          };
          return ok(serverState);
        }
        return ok(serverState);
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

    // 直接分节表单，顶部生效渠道摘要条，无表格、无版本历史
    expect(container.querySelector('table')).toBeNull();
    expect(container.querySelector('[data-history-scope]')).toBeNull();
    expect(container.querySelector('[data-testid="payment-mode-summary"]')?.textContent).toContain('易支付');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存支付配置')
      )!;

    // 1. 留空密钥只改人工说明 -> 保留原密钥，不发 epay_key / clear_epay_key
    const noteArea = container.querySelector<HTMLTextAreaElement>(
      '[data-settings-field="manual_claim_note"]'
    )!;
    setInput(noteArea, 'Updated transfer note');
    await act(async () => saveBtn().click());
    await settle();

    expect(patches[0]).toEqual({
      expected_version: 7,
      manual_claim_note: 'Updated transfer note'
    });
    expect('epay_key' in patches[0]).toBe(false);
    expect('clear_epay_key' in patches[0]).toBe(false);

    // 2. 通过非受控 ref 替换密钥 -> 发送明文仅在请求体中，保存后清空输入框且绝不出现在 DOM / Query 缓存
    const secretValue = 'super-secret-epay-key-9981';
    const keyInput = container.querySelector<HTMLInputElement>('[data-settings-field="epay_key"]')!;
    setInput(keyInput, secretValue);
    // 替换密钥时清空开关互斥禁用
    const clearSwitch = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="保存时清空已配置的易支付密钥"]')!;
    expect(clearSwitch().disabled).toBe(true);

    await act(async () => saveBtn().click());
    await settle();

    expect(patches[1]).toEqual({
      expected_version: 8,
      epay_key: secretValue
    });
    expect(keyInput.value).toBe('');
    expect(container.textContent).not.toContain(secretValue);
    expect(JSON.stringify(client.getQueryData(queryKeys.admin.paymentSettings))).not.toContain(
      secretValue
    );

    // 3. 开启清空密钥 -> 仅发 clear_epay_key: true，绝不带 epay_key: ""，保存后顶部摘要切为人工核销
    await act(async () => clearSwitch().click());
    await settle();
    expect(keyInput.disabled).toBe(true);

    await act(async () => saveBtn().click());
    await settle();

    expect(patches[2]).toEqual({
      expected_version: 9,
      clear_epay_key: true
    });
    expect('epay_key' in patches[2]).toBe(false);
    expect(container.querySelector('[data-testid="payment-mode-summary"]')?.textContent).toContain(
      '人工核销'
    );

    // 验证绝不触碰或失效 admin-billing-rules 缓存
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).not.toContainEqual(queryKeys.admin.billingRules);
    expect(client.getQueryData(queryKeys.admin.billingRules)).toEqual(billingRulesSentinel);
    expect(requestedPaths.every((p) => !p.includes('billing-rules'))).toBe(true);
  });

  it('handles 409 VERSION_CONFLICT showing only epay_key_set status (never plaintext secret) and supports rebase & reload', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const latestV8 = {
      ...INITIAL_PAYMENT,
      version: 8,
      epay_pid: 'pid-remote-v8',
      epay_key_set: false
    };
    let conflictOnce = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/payment-settings' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          if (conflictOnce) {
            conflictOnce = false;
            return Response.json(
              {
                success: false,
                code: VERSION_CONFLICT_CODE,
                error: 'payment settings changed, reload before saving',
                data: { current_version: 8, latest: latestV8 }
              },
              { status: 409 }
            );
          }
          return ok({
            ...latestV8,
            epay_pid: String(body.epay_pid ?? latestV8.epay_pid),
            epay_key_set: true,
            version: 9
          });
        }
        return ok(INITIAL_PAYMENT);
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

    const secretDraft = 'do-not-leak-in-conflict-diff-7721';
    const pidInput = container.querySelector<HTMLInputElement>('[data-settings-field="epay_pid"]')!;
    const keyInput = container.querySelector<HTMLInputElement>('[data-settings-field="epay_key"]')!;
    setInput(pidInput, 'pid-local-draft');
    setInput(keyInput, secretDraft);

    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存支付配置')
      )!;
    await act(async () => saveBtn().click());
    await settle();

    // 冲突面板仅展示密钥布尔/意图状态，严禁出现明文密钥
    const conflictPanel = container.querySelector('[data-settings-conflict="true"]')!;
    expect(conflictPanel).toBeTruthy();
    expect(conflictPanel.textContent).toContain('pid-remote-v8');
    expect(conflictPanel.textContent).toContain('pid-local-draft');
    expect(conflictPanel.textContent).toContain('未配置');
    expect(conflictPanel.textContent).toContain('待替换');
    expect(conflictPanel.textContent).not.toContain(secretDraft);
    expect(container.textContent).not.toContain(secretDraft);

    // 基于 v8 继续编辑 -> 保留本地草稿与 key ref 并携带 expected_version=8 重试成功
    const rebaseBtn = Array.from(conflictPanel.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('基于 v8 继续编辑')
    )!;
    await act(async () => rebaseBtn.click());
    await settle();

    expect(pidInput.value).toBe('pid-local-draft');
    expect(keyInput.value).toBe(secretDraft);

    await act(async () => saveBtn().click());
    await settle();

    expect(patches.map((p) => p.expected_version)).toEqual([7, 8]);
    expect(patches[1]).toMatchObject({
      expected_version: 8,
      epay_pid: 'pid-local-draft',
      epay_key: secretDraft
    });
    expect(keyInput.value).toBe('');
  });

  it('displays clean localized error banner with in-flight count and preserves draft on 409 EPAY_IN_FLIGHT_ORDERS', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/payment-settings' && init.method === 'PATCH') {
          return Response.json(
            {
              success: false,
              code: EPAY_IN_FLIGHT_ORDERS_CODE,
              error: 'cannot switch epay merchant while epay orders are in flight',
              data: { in_flight_orders: 3 }
            },
            { status: 409 }
          );
        }
        return ok(INITIAL_PAYMENT);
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

    const pidInput = container.querySelector<HTMLInputElement>('[data-settings-field="epay_pid"]')!;
    const keyInput = container.querySelector<HTMLInputElement>('[data-settings-field="epay_key"]')!;
    setInput(pidInput, 'pid-new-merchant');
    setInput(keyInput, 'new-merchant-secret');

    const saveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('保存支付配置')
    )!;
    await act(async () => saveBtn.click());
    await settle();

    const inFlightBanner = container.querySelector('[data-epay-in-flight-error="true"]');
    expect(inFlightBanner).toBeTruthy();
    expect(inFlightBanner?.textContent).toContain('3 笔');
    expect(inFlightBanner?.textContent).toContain('易支付订单');
    expect(inFlightBanner?.textContent).toContain('回调补偿期');
    // 绝不误判为 VERSION_CONFLICT
    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();
    // 完整保留用户本地草稿与密钥输入框
    expect(pidInput.value).toBe('pid-new-merchant');
    expect(keyInput.value).toBe('new-merchant-secret');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();
  });

  it('T10 (L2 & L3): clears genericSaveError on 409 VERSION_CONFLICT, reloads latest clearing secret ref/controls, guards dirty navigation on key-only & clear-only edits, and rejects *** placeholder', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const latestV8 = {
      ...INITIAL_PAYMENT,
      version: 8,
      epay_pid: 'pid-reloaded-v8',
      epay_key_set: true
    };
    let patchAttempt = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/payment-settings' && init.method === 'PATCH') {
          patchAttempt += 1;
          patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          if (patchAttempt === 1) {
            return Response.json(
              { success: false, error: 'temporary gateway failure' },
              { status: 500 }
            );
          }
          return Response.json(
            {
              success: false,
              code: VERSION_CONFLICT_CODE,
              error: 'payment settings changed, reload before saving',
              data: { current_version: 8, latest: latestV8 }
            },
            { status: 409 }
          );
        }
        return ok(INITIAL_PAYMENT);
      })
    );

    window.history.replaceState(null, '', '/admin/billing/payment-settings');
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminPaymentSettingsPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const pidInput = container.querySelector<HTMLInputElement>('[data-settings-field="epay_pid"]')!;
    const keyInput = container.querySelector<HTMLInputElement>('[data-settings-field="epay_key"]')!;
    const clearSwitch = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="保存时清空已配置的易支付密钥"]')!;
    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存支付配置')
      )!;

    // 1. 拒绝占位符 *** 作为新密钥：前端校验拦截，不发 PATCH
    setInput(keyInput, '***');
    await act(async () => saveBtn().click());
    await settle();
    expect(patches).toHaveLength(0);
    expect(keyInput.getAttribute('aria-invalid')).toBe('true');
    expect(container.textContent).toContain('***');

    // 2. 离开保护（jovemail:before-page-change）：仅输入新密钥即触发拦截；清空后放行；仅勾选清空密钥亦触发拦截
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    setInput(keyInput, 'only-secret-dirty-value');
    await settle();

    const keyOnlyEvent = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/billing/orders',
      cancelable: true
    });
    act(() => {
      window.dispatchEvent(keyOnlyEvent);
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(keyOnlyEvent.defaultPrevented).toBe(true);

    // 清空密钥输入回归干净态 -> 离开保护解除
    setInput(keyInput, '');
    await settle();
    confirmSpy.mockClear();
    const cleanEvent = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/billing/orders',
      cancelable: true
    });
    act(() => {
      window.dispatchEvent(cleanEvent);
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(cleanEvent.defaultPrevented).toBe(false);

    // 仅开启「清空密钥」开关 -> 触发离开保护
    await act(async () => clearSwitch().click());
    await settle();
    const clearOnlyEvent = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/billing/orders',
      cancelable: true
    });
    act(() => {
      window.dispatchEvent(clearOnlyEvent);
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(clearOnlyEvent.defaultPrevented).toBe(true);

    // 恢复清空开关，进入 500 -> 409 VERSION_CONFLICT 场景验证 L2 与 handleReloadLatest
    await act(async () => clearSwitch().click());
    await settle();
    setInput(pidInput, 'pid-local-conflict');
    setInput(keyInput, 'secret-to-clear-on-reload');

    // 首次保存 500 -> 设置 genericSaveError
    await act(async () => saveBtn().click());
    await settle();
    expect(container.textContent).toContain('temporary gateway failure');

    // 再次保存遇 409 VERSION_CONFLICT -> 清空 genericSaveError（绝不残留在冲突面板或保存栏中）
    await act(async () => saveBtn().click());
    await settle();
    const conflictPanel = container.querySelector('[data-settings-conflict="true"]')!;
    expect(conflictPanel).toBeTruthy();
    expect(container.textContent).not.toContain('temporary gateway failure');
    expect(
      container.querySelector('[data-settings-save-bar="true"]')?.textContent
    ).not.toContain('temporary gateway failure');

    // 点击「重新加载最新配置」-> 清空 secretInputRef，重置 replaceKey/clearKey，采用最新基线并收起保存栏
    const reloadBtn = Array.from(conflictPanel.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('重新加载最新配置')
    )!;
    await act(async () => reloadBtn.click());
    await settle();

    expect(keyInput.value).toBe('');
    expect(pidInput.value).toBe('pid-reloaded-v8');
    expect(clearSwitch().getAttribute('aria-checked')).toBe('false');
    expect(clearSwitch().disabled).toBe(false);
    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="payment-settings-version"]')?.textContent).toBe('v8');
  });
});
