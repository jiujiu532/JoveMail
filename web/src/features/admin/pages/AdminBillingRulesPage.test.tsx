import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { AdminBillingRulesPage } from './AdminBillingRulesPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }
}));

const ok = (data: unknown) => Response.json({ success: true, data });

function setInput(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const INITIAL_RULES = {
  version: 4,
  domain_unit_cents: 100,
  outlook_unit_cents: 250,
  topup_cents: 1000,
  api_pack_cents: 500,
  api_pack_calls: 1000,
  updated_at: '2026-05-01T00:00:00Z'
};

describe('AdminBillingRulesPage (T10 A18)', () => {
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

  it('loads sectioned form without table or history drawer, enforces dirty bar & leave guard, and leaves paymentSettings untouched on save', async () => {
    const paymentCacheSentinel = {
      version: 9,
      epay_gateway_url: 'https://pay.keep.test',
      epay_pid: 'keep-pid',
      epay_key_set: true,
      epay_channel: 'alipay',
      manual_claim_note: 'keep note'
    };
    client.setQueryData(queryKeys.admin.paymentSettings, paymentCacheSentinel);
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    const patches: Array<Record<string, unknown>> = [];
    const requestedPaths: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        requestedPaths.push(path);
        if (path === '/api/admin/billing-rules' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          return ok({
            ...INITIAL_RULES,
            ...body,
            version: 5
          });
        }
        if (path === '/api/admin/billing-rules') return ok(INITIAL_RULES);
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminBillingRulesPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 直接分节表单，无表格包裹、无版本历史抽屉、干净态无保存栏
    expect(container.querySelector('table')).toBeNull();
    expect(container.querySelector('[data-history-scope]')).toBeNull();
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="billing-rules-version"]')?.textContent).toBe('v4');

    const topupInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="topup_cents"]'
    )!;
    expect(topupInput.value).toBe('10.00');

    // 修改后出现浮动保存栏并开启离页守卫
    setInput(topupInput, '25.00');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();

    const blockedLeave = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/overview',
      cancelable: true
    });
    act(() => {
      window.dispatchEvent(blockedLeave);
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(blockedLeave.defaultPrevented).toBe(true);

    // 改回原值后浮动保存栏自动隐藏且守卫自动解除
    confirmSpy.mockClear();
    setInput(topupInput, '10.00');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    const cleanLeave = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/overview',
      cancelable: true
    });
    act(() => {
      window.dispatchEvent(cleanLeave);
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(cleanLeave.defaultPrevented).toBe(false);

    // 修改并保存
    setInput(topupInput, '25.00');
    const saveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('保存计费规则')
    )!;
    await act(async () => saveBtn.click());
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({
      expected_version: 4,
      domain_unit_cents: 100,
      outlook_unit_cents: 250,
      topup_cents: 2500,
      api_pack_cents: 500,
      api_pack_calls: 1000
    });

    // 保存后版本升级至 v5，浮动保存栏收起
    expect(container.querySelector('[data-testid="billing-rules-version"]')?.textContent).toBe('v5');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    // 下游依赖缓存失效，但绝不触碰或失效 admin-payment-settings
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(queryKeys.billing.balanceRoot);
    expect(invalidatedKeys).toContainEqual(queryKeys.advancedCatalog);
    expect(invalidatedKeys).toContainEqual(queryKeys.apiKeys.all);
    expect(invalidatedKeys).not.toContainEqual(queryKeys.admin.paymentSettings);
    expect(client.getQueryData(queryKeys.admin.paymentSettings)).toEqual(paymentCacheSentinel);
    expect(requestedPaths.every((p) => !p.includes('payment-settings'))).toBe(true);
  });

  it('validates API pack pair rule, focuses first invalid field without PATCH, and preserves draft on server error', async () => {
    const patches: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/billing-rules' && init.method === 'PATCH') {
          patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return Response.json({ success: false, error: 'temporary server failure' }, { status: 500 });
        }
        return ok(INITIAL_RULES);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminBillingRulesPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const packCentsInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="api_pack_cents"]'
    )!;
    const packCallsInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="api_pack_calls"]'
    )!;

    // 一方为正数、一方为零 -> 成对校验拦截且聚焦首个错误字段，零网络写请求
    setInput(packCallsInput, '0');
    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存计费规则')
      )!;
    await act(async () => saveBtn().click());
    await settle();

    expect(patches).toHaveLength(0);
    expect(document.activeElement).toBe(packCentsInput);
    expect(container.textContent).toContain('同时为正数或同时为零');

    // 两项同时归零 -> 通过校验并提交，遇到 500 失败后保留草稿
    setInput(packCentsInput, '0.00');
    await act(async () => saveBtn().click());
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ api_pack_cents: 0, api_pack_calls: 0 });
    expect(packCentsInput.value).toBe('0.00');
    expect(packCallsInput.value).toBe('0');
    expect(container.textContent).toContain('保存失败，草稿已保留');
  });

  it('handles 409 VERSION_CONFLICT inline diff with both rebase and reload latest', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const latestV5 = { ...INITIAL_RULES, version: 5, domain_unit_cents: 180 };
    let conflictFirst = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/billing-rules' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          if (conflictFirst) {
            conflictFirst = false;
            return Response.json(
              {
                success: false,
                code: VERSION_CONFLICT_CODE,
                error: 'billing rules changed, reload before saving',
                data: { current_version: 5, latest: latestV5 }
              },
              { status: 409 }
            );
          }
          return ok({ ...latestV5, ...body, version: 6 });
        }
        return ok(INITIAL_RULES);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminBillingRulesPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const topupInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="topup_cents"]'
    )!;
    setInput(topupInput, '30.00');

    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('保存计费规则')
      )!;
    await act(async () => saveBtn().click());
    await settle();

    // 冲突差异面板展示线上最新与本地草稿差异
    const conflictPanel = container.querySelector('[data-settings-conflict="true"]');
    expect(conflictPanel).toBeTruthy();
    expect(conflictPanel?.textContent).toContain('v5');
    expect(conflictPanel?.textContent).toContain('¥1.80');
    expect(conflictPanel?.textContent).toContain('¥30.00');
    expect(topupInput.value).toBe('30.00');

    // 基于 v5 继续编辑 -> 保留本地 30.00，再次提交携带 expected_version=5
    const rebaseBtn = Array.from(conflictPanel!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('基于 v5 继续编辑')
    )!;
    await act(async () => rebaseBtn.click());
    await settle();

    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();
    expect(topupInput.value).toBe('30.00');
    expect(container.querySelector('[data-testid="billing-rules-version"]')?.textContent).toBe('v5');

    await act(async () => saveBtn().click());
    await settle();

    expect(patches.map((p) => p.expected_version)).toEqual([4, 5]);
    expect(container.querySelector('[data-testid="billing-rules-version"]')?.textContent).toBe('v6');

    // 再次模拟 409 并测试「重新加载最新配置」
    const latestV7 = { ...INITIAL_RULES, version: 7, topup_cents: 4500 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/billing-rules' && init.method === 'PATCH') {
          return Response.json(
            {
              success: false,
              code: VERSION_CONFLICT_CODE,
              error: 'billing rules changed, reload before saving',
              data: { current_version: 7, latest: latestV7 }
            },
            { status: 409 }
          );
        }
        return ok(latestV7);
      })
    );

    setInput(topupInput, '88.00');
    await act(async () => saveBtn().click());
    await settle();

    const conflictPanel2 = container.querySelector('[data-settings-conflict="true"]')!;
    const reloadBtn = Array.from(conflictPanel2.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('重新加载最新配置')
    )!;
    await act(async () => reloadBtn.click());
    await settle();

    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();
    expect(topupInput.value).toBe('45.00');
    expect(container.querySelector('[data-testid="billing-rules-version"]')?.textContent).toBe('v7');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();
  });
});
