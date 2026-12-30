import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store';
import { waitForAlertDialogUnmount } from '../test/modalHelpers';
import { DNSProvidersPage } from './DNSProvidersPage';

const success = (data: unknown) => Response.json({ success: true, data });

function setInputValue(field: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe('DNSProvidersPage (A09 / D03 / D04)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('A09: omits legacy 4-step bar & wide inline form, opens add-account modal, and renders strictly read-only history', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/api/dns-providers') {
        return success([
          { id: 4, provider: 'cloudflare', display_name: 'CF Main', enabled: true },
        ]);
      }
      if (path.startsWith('/api/dns-change-sets')) {
        return success({
          items: [
            {
              id: 71,
              provider_account_id: 4,
              provider_display_name: 'CF Main',
              zone_id: 'cf-z1',
              zone_name: 'mail.example.test',
              status: 'failed',
              summary: 'create 0 · update 1 · delete 0',
              error_message: 'provider request failed',
              created_at: '2026-06-01T00:00:00Z',
            },
          ],
          page: 1,
          per_page: 50,
          total: 1,
          total_pages: 1,
          summary: { total: 1, previewed: 0, applying: 0, applied: 0, failed: 1, superseded: 0 },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', request);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="accounts" />
        </QueryClientProvider>
      );
    });
    await settle();

    // 不再渲染旧四步条与铺满页宽的内联添加表单
    expect(container.querySelector('.dns-steps')).toBeNull();
    expect(container.querySelectorAll('[data-dns-add-account-cta="true"]')).toHaveLength(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 变更历史严格只读：绝不出现应用/重试/恢复/回滚按钮，仅提供「重读现状」
    const historySection = container.querySelector('[data-dns-readonly-history="true"]')!;
    expect(historySection).toBeTruthy();
    expect(historySection.textContent).toContain('provider request failed');
    const historyButtons = Array.from(historySection.querySelectorAll('button')).map((b) =>
      b.textContent?.trim()
    );
    expect(historyButtons.some((label) => /应用|重试|恢复|回滚|Apply|Retry|Rollback/i.test(label ?? ''))).toBe(
      false
    );
    expect(historyButtons.some((label) => label?.includes('重读现状'))).toBe(true);

    // 点击「添加账号」打开右侧抽屉，校验抽屉及遮罩类名；输入未保存敏感凭据后按 Escape/取消必弹二次确认且确认关闭后清空密码框
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dns-add-account-cta="true"]')!.click();
    });
    const drawerDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(drawerDialog).toBeTruthy();
    expect(drawerDialog?.classList.contains('modal-panel')).toBe(true);
    expect(drawerDialog?.classList.contains('dns-account-drawer')).toBe(true);
    expect(drawerDialog?.style.maxHeight).toBe('100dvh');
    expect(drawerDialog?.parentElement?.classList.contains('modal-backdrop')).toBe(true);
    expect(drawerDialog?.parentElement?.classList.contains('dns-account-drawer-backdrop')).toBe(true);

    const secretInput = drawerDialog!.querySelector<HTMLInputElement>('input[type="password"]')!;
    setInputValue(secretInput, 'cf-unsaved-secret-123');

    // 有未保存草稿时按 Escape 触发未保存放弃确认，选择「继续编辑」后抽屉与输入内容均保留
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    const keepEditingBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (b) => b.textContent?.includes('继续编辑')
    )!;
    expect(keepEditingBtn).toBeTruthy();
    expect(document.querySelector('.dns-account-drawer[role="dialog"]')).toBeTruthy();
    await act(async () => keepEditingBtn.click());
    await waitForAlertDialogUnmount();
    expect(document.querySelector<HTMLInputElement>('.dns-account-drawer input[type="password"]')!.value).toBe(
      'cf-unsaved-secret-123'
    );

    const cancelModalBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (b) => b.textContent?.trim() === '取消'
    )!;
    await act(async () => cancelModalBtn.click());
    // 弹出未保存放弃确认框
    const confirmDiscard = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (b) => b.textContent?.includes('放弃并关闭')
    )!;
    expect(confirmDiscard).toBeTruthy();
    await act(async () => confirmDiscard.click());
    await waitForAlertDialogUnmount();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 重新打开抽屉：敏感凭据必须已清空；无未保存修改时按 Escape 直接关闭
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dns-add-account-cta="true"]')!.click();
    });
    const reopenedDrawer = document.querySelector<HTMLElement>('.dns-account-drawer[role="dialog"]');
    expect(reopenedDrawer).toBeTruthy();
    expect(reopenedDrawer!.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('');
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('A09: keeps unique add CTA across empty, no-match, and populated states and shows dash stats while loading', async () => {
    let resolveProviders!: (res: Response) => void;
    let providersList: Array<{ id: number; provider: string; display_name: string; enabled: boolean }> = [
      { id: 1, provider: 'cloudflare', display_name: 'CF Alpha', enabled: true },
      { id: 2, provider: 'spaceship', display_name: 'SS Beta', enabled: true },
    ];
    let deferFirst = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/api/dns-providers') {
          if (deferFirst) {
            deferFirst = false;
            return new Promise<Response>((resolve) => {
              resolveProviders = resolve;
            });
          }
          return success(providersList);
        }
        if (path.startsWith('/api/dns-change-sets')) {
          return success({ items: [], page: 1, per_page: 50, total: 0, total_pages: 1 });
        }
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="accounts" />
        </QueryClientProvider>
      );
    });
    await settle();

    // 加载态：Q23b 胶囊必须展示「—」绝不冒充 0
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent?.trim()).toBe('—');
    expect(container.querySelectorAll('[data-dns-add-account-cta="true"]')).toHaveLength(1);

    // 有数据态
    await act(async () => {
      resolveProviders(success(providersList));
    });
    await settle();
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent?.trim()).toBe('2');
    expect(container.querySelectorAll('[data-dns-add-account-cta="true"]')).toHaveLength(1);

    // 搜索过滤：统计跟随筛选，无匹配态仍仅 1 个固定 CTA
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索 DNS 账号"]')!;
    setInputValue(searchInput, 'CF Alpha');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent?.trim()).toBe('1');
    expect(container.querySelector('[data-stat-key="ss"] .dwb-stat-value')?.textContent?.trim()).toBe('0');

    setInputValue(searchInput, 'non-existent-account');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(container.querySelectorAll('[data-dns-add-account-cta="true"]')).toHaveLength(1);

    // 空库态：仍仅 1 个固定 CTA
    providersList = [];
    setInputValue(searchInput, '');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await client.invalidateQueries();
    });
    await settle();
    expect(container.querySelectorAll('[data-dns-add-account-cta="true"]')).toHaveLength(1);
  });

  it('D03: verifies account ownership before loading zones/history and renders error without leaking history on 404', async () => {
    const request404 = vi.fn(async (path: string) => {
      if (path === '/api/dns-providers/999') {
        return Response.json({ success: false, error: 'provider not found' }, { status: 404 });
      }
      throw new Error(`Must not fetch ${path} after 404 ownership check`);
    });
    vi.stubGlobal('fetch', request404);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="account" initialAccountId={999} />
        </QueryClientProvider>
      );
    });
    await settle();

    expect(container.textContent).toContain('未找到该 DNS 服务商账号或无权访问');
    expect(request404.mock.calls.some(([p]) => String(p).includes('/zones'))).toBe(false);
    expect(request404.mock.calls.some(([p]) => String(p).includes('/api/dns-change-sets'))).toBe(false);

    // 归属核验通过时正常展示托管区域与该账号只读历史
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    const requestOk = vi.fn(async (path: string) => {
      if (path === '/api/dns-providers/4') {
        return success({ id: 4, provider: 'cloudflare', display_name: 'Owned CF', enabled: true });
      }
      if (path === '/api/dns-providers/4/zones') {
        return success([{ id: 'cf-z1', name: 'owned.example.test' }]);
      }
      if (path.startsWith('/api/dns-change-sets')) {
        return success({ items: [], page: 1, per_page: 50, total: 0, total_pages: 1 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', requestOk);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="account" initialAccountId={4} />
        </QueryClientProvider>
      );
    });
    await settle();
    expect(container.textContent).toContain('Owned CF');
    expect(container.querySelector('[data-dns-zone-card="owned.example.test"]')).toBeTruthy();
    expect(requestOk.mock.calls.some(([p]) => String(p).includes('provider_account_id=4'))).toBe(true);
  });

  it('D04: previews explicit/auto TTL, rejects unsupported auto TTL, applies current preview with confirm_token, and clears preview on zone switch', async () => {
    const current = { type: 'MX', name: '@', content: 'mx.example.test', priority: 10, ttl: 300 };
    const previews: Array<{ ttl?: number }> = [];
    const appliedPayloads: Array<Record<string, unknown>> = [];

    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/dns-providers/4') {
        return success({ id: 4, provider: 'cloudflare', display_name: 'Local A', enabled: true });
      }
      if (path === '/api/dns-providers/5') {
        return success({ id: 5, provider: 'spaceship', display_name: 'Local B', enabled: true });
      }
      if (path === '/api/dns-providers/4/zones') {
        return success([
          { id: 'cf-z1', name: 'example.test' },
          { id: 'cf-z2', name: 'second.test' },
        ]);
      }
      if (path === '/api/dns-providers/5/zones') {
        return success([{ id: '', name: 'example.test' }]);
      }
      if (path.includes('/records?')) return success([current]);
      if (path.startsWith('/api/dns-change-sets') && (!init?.method || init.method === 'GET')) {
        return success({
          items: [],
          page: 1,
          per_page: 50,
          total: 0,
          total_pages: 1,
          summary: { total: 0, previewed: 0, applying: 0, applied: 0, failed: 0, superseded: 0 },
        });
      }
      if (path === '/api/dns-providers/4/change-sets' && init?.method === 'POST') {
        const { desired } = JSON.parse(String(init.body));
        previews.push(desired[0]);
        return success({
          change_set: { id: 88, zone_id: 'cf-z1', zone_name: 'example.test', status: 'previewed' },
          confirm_token: 'tok-fresh-88',
          preview_expires_at: '2026-12-31T00:00:00Z',
          summary: 'Preview',
          delete_count: 0,
          changes: [{ operation: 'update', before: current, after: desired[0] }],
        });
      }
      if (path === '/api/dns-change-sets/88/apply' && init?.method === 'POST') {
        appliedPayloads.push(JSON.parse(String(init.body)));
        return success({ id: 88, status: 'applied' });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', request);

    const ttlInput = () => container.querySelector<HTMLInputElement>('input[aria-label="TTL 1"]')!;
    const previewBtn = () => container.querySelector<HTMLButtonElement>('.dns-preview-bar button')!;

    // 1. Cloudflare D04：显式 600、自动 1、留空省略 TTL 全部可预览
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="zone-records" initialAccountId={4} initialZoneRef="id:cf-z1" />
        </QueryClientProvider>
      );
    });
    await settle();

    const contentInput = container.querySelector<HTMLInputElement>('tbody tr td:nth-child(3) input')!;
    setInputValue(contentInput, current.content);
    for (const [value, expected] of [
      ['600', '600 s'],
      ['1', '自动'],
      ['', ''],
    ] as const) {
      setInputValue(ttlInput(), value);
      await act(async () => previewBtn().click());
      await settle();
      if (value) {
        expect(container.querySelector('.dns-diff-list')?.textContent).toContain(`TTL 300 s → ${expected}`);
      }
    }
    expect(previews.map((row) => row.ttl)).toEqual([600, 1, undefined]);
    expect(container.querySelector('[data-dns-active-preview="88"]')).toBeTruthy();

    // 2. T12.1：切换区域（cf-z1 -> cf-z2）必须彻底清空当前预览！
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="zone-records" initialAccountId={4} initialZoneRef="id:cf-z2" />
        </QueryClientProvider>
      );
    });
    await settle();
    expect(container.querySelector('[data-dns-active-preview="88"]')).toBeNull();

    // 3. 切回 cf-z1 预览并确认应用：请求必须携带 confirm_token 与上下文
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="zone-records" initialAccountId={4} initialZoneRef="id:cf-z1" />
        </QueryClientProvider>
      );
    });
    await settle();
    setInputValue(ttlInput(), '600');
    await act(async () => previewBtn().click());
    await settle();
    const applyBtn = container.querySelector<HTMLButtonElement>('[data-dns-apply-current-preview="true"]')!;
    expect(applyBtn).toBeTruthy();
    await act(async () => applyBtn.click());
    await settle();
    expect(appliedPayloads).toEqual([
      {
        confirm_token: 'tok-fresh-88',
        provider_account_id: 4,
        zone_id: 'cf-z1',
        zone_name: 'example.test',
        confirm_deletes: false,
      },
    ]);

    // 4. Spaceship D04：自动 TTL（1）被拦截且预览按钮禁用，改为 600 后恢复可用
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage
            viewMode="zone-records"
            initialAccountId={5}
            initialZoneRef="name:example.test"
          />
        </QueryClientProvider>
      );
    });
    await settle();
    setInputValue(ttlInput(), '1');
    expect(previewBtn().disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('不支持自动 TTL');
    setInputValue(ttlInput(), '600');
    expect(previewBtn().disabled).toBe(false);
  });

  it('D04: refuses ambiguous and not_found zoneRef without ever fetching records or dns-change-sets', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/api/dns-providers/4') {
        return success({ id: 4, provider: 'cloudflare', display_name: 'Local A', enabled: true });
      }
      if (path === '/api/dns-providers/4/zones') {
        return success([
          { id: 'dup-1', name: 'dup.example.test' },
          { id: 'dup-2', name: 'dup.example.test' },
        ]);
      }
      if (path.includes('/records?') || path.startsWith('/api/dns-change-sets')) {
        throw new Error(`Must never load ${path} for unresolved zoneRef`);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', request);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage
            viewMode="zone-records"
            initialAccountId={4}
            initialZoneRef="name:dup.example.test"
          />
        </QueryClientProvider>
      );
    });
    await settle();

    expect(container.textContent).toContain('匹配到多个同名区域');
    expect(request.mock.calls.some(([p]) => String(p).includes('/records'))).toBe(false);
    expect(request.mock.calls.some(([p]) => String(p).includes('/api/dns-change-sets'))).toBe(false);

    // not_found 区域同样拒绝请求 records 与 dns-change-sets
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage
            viewMode="zone-records"
            initialAccountId={4}
            initialZoneRef="id:missing-zone-id"
          />
        </QueryClientProvider>
      );
    });
    await settle();
    expect(container.textContent).toContain('未找到对应区域');
    expect(request.mock.calls.some(([p]) => String(p).includes('/records'))).toBe(false);
    expect(request.mock.calls.some(([p]) => String(p).includes('/api/dns-change-sets'))).toBe(false);
  });

  it('D04: requires secondary delete confirmation modal when preview contains deletes and drops stale in-flight preview on draft edit', async () => {
    const appliedPayloads: Array<Record<string, unknown>> = [];
    let resolveSlowPreview!: (res: Response) => void;
    let previewCallIndex = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/dns-providers/4') {
          return success({ id: 4, provider: 'cloudflare', display_name: 'CF Del', enabled: true });
        }
        if (path === '/api/dns-providers/4/zones') {
          return success([{ id: 'cf-z1', name: 'example.test' }]);
        }
        if (path.includes('/records?')) {
          return success([{ type: 'MX', name: '@', content: 'old.example.test', priority: 10, ttl: 300 }]);
        }
        if (path.startsWith('/api/dns-change-sets') && (!init?.method || init.method === 'GET')) {
          return success({ items: [], page: 1, per_page: 50, total: 0, total_pages: 1 });
        }
        if (path === '/api/dns-providers/4/change-sets' && init?.method === 'POST') {
          previewCallIndex += 1;
          if (previewCallIndex === 1) {
            return new Promise<Response>((resolve) => {
              resolveSlowPreview = resolve;
            });
          }
          return success({
            change_set: { id: 92, zone_id: 'cf-z1', zone_name: 'example.test', status: 'previewed' },
            confirm_token: 'tok-del-92',
            preview_expires_at: '2026-12-31T00:00:00Z',
            summary: 'delete 1',
            delete_count: 1,
            changes: [{ operation: 'delete', before: { type: 'MX', name: '@', content: 'old.example.test' } }],
          });
        }
        if (path === '/api/dns-change-sets/92/apply' && init?.method === 'POST') {
          appliedPayloads.push(JSON.parse(String(init.body)));
          return success({ id: 92, status: 'applied' });
        }
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DNSProvidersPage viewMode="zone-records" initialAccountId={4} initialZoneRef="id:cf-z1" />
        </QueryClientProvider>
      );
    });
    await settle();

    const contentInput = container.querySelector<HTMLInputElement>('tbody tr td:nth-child(3) input')!;
    const previewBtn = () => container.querySelector<HTMLButtonElement>('.dns-preview-bar button')!;
    setInputValue(contentInput, 'new1.example.test');

    // 1. 发起第 1 次预览，在飞行期内修改草稿 -> 迟到响应必须被丢弃，不回填旧预览
    await act(async () => previewBtn().click());
    setInputValue(contentInput, 'new2.example.test');
    await act(async () => {
      resolveSlowPreview(
        success({
          change_set: { id: 91, zone_id: 'cf-z1', zone_name: 'example.test', status: 'previewed' },
          confirm_token: 'tok-stale-91',
          summary: 'stale',
          delete_count: 0,
          changes: [],
        })
      );
    });
    await settle();
    expect(container.querySelector('[data-dns-active-preview="91"]')).toBeNull();

    // 2. 第 2 次预览含 1 条删除 -> 点击应用先弹二次确认弹窗，未确认前不发 apply；确认后携带 confirm_deletes=true
    await act(async () => previewBtn().click());
    await settle();
    const applyBtn = container.querySelector<HTMLButtonElement>('[data-dns-apply-current-preview="true"]')!;
    await act(async () => applyBtn.click());
    expect(appliedPayloads).toHaveLength(0);
    const deleteDialog = document.querySelector('[role="alertdialog"]')!;
    expect(deleteDialog).toBeTruthy();
    const confirmDeleteBtn = Array.from(deleteDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('确认')
    )!;
    await act(async () => confirmDeleteBtn.click());
    await settle();
    expect(appliedPayloads).toEqual([
      {
        confirm_token: 'tok-del-92',
        provider_account_id: 4,
        zone_id: 'cf-z1',
        zone_name: 'example.test',
        confirm_deletes: true,
      },
    ]);
  });
});
