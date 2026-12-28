import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enUS from '../locales/en-US';
import zhCN from '../locales/zh-CN';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import type { CDKRedemptionDTO } from '../features/cdk/types';
import { RedeemPage, redeemErrorMessage } from './RedeemPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }
}));

function jsonEnvelope(data: unknown, status = 200) {
  return new Response(JSON.stringify({ success: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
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

describe('redeemErrorMessage', () => {
  it('maps CDK public English errors to Chinese toasts without changing the API contract', () => {
    expect(redeemErrorMessage('invalid code', zhCN)).toBe(zhCN.redeem.invalid);
    expect(redeemErrorMessage('code is required', zhCN)).toBe(zhCN.redeem.required);
    expect(redeemErrorMessage('already redeemed', zhCN)).toBe(zhCN.redeem.already);
    expect(redeemErrorMessage('code fully redeemed', zhCN)).toBe(zhCN.redeem.full);
  });

  it('keeps unknown messages intact', () => {
    expect(redeemErrorMessage('network error', zhCN)).toBe('network error');
  });
});

describe('RedeemPage', () => {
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
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
    useAppStore.setState({ language: 'zh-CN' });
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RedeemPage />
        </QueryClientProvider>
      );
    });
    await flush();
  }

  it('omits addon copy from console, supported tags, type filter, and stat pills', async () => {
    const fetchMock = vi.fn(async () =>
      jsonEnvelope({
        items: [
          { id: 1, code_prefix: 'cdk-bal-001', code_type: 'balance', created_at: '2026-04-01T10:00:00Z' },
          { id: 2, code_prefix: 'cdk-pln-002', code_type: 'plan', created_at: '2026-04-02T10:00:00Z' }
        ],
        page: 1,
        per_page: 20,
        total: 2,
        total_pages: 1
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await renderPage();

    expect(container.querySelector('.redeem-capabilities-strip')).toBeNull();
    expect(container.querySelector('.redeem-instant-pill')).toBeNull();
    expect(container.textContent).not.toContain('加油包');
    expect(container.textContent).not.toContain('Add-on');

    // 支持的权益标签仅包含余额与套餐
    const supportedTags = Array.from(container.querySelectorAll('.redeem-supported-tag')).map((el) => el.textContent?.trim());
    expect(supportedTags).toEqual([zhCN.redeem.typeBalance, zhCN.redeem.typePlan]);

    // 统计胶囊仅包含总兑换 / 余额 / 套餐
    const statPills = Array.from(container.querySelectorAll('.external-stat-pill')).map((el) => el.textContent?.trim());
    expect(statPills).toHaveLength(3);
    expect(statPills.join(' ')).not.toContain('加油包');

    // 打开类型下拉菜单，确认无加油包选项
    const filterTrigger = container.querySelector('button[aria-label="按权益类型筛选"]') as HTMLButtonElement | null;
    expect(filterTrigger).not.toBeNull();
    await act(async () => {
      filterTrigger!.click();
    });
    const optionTexts = Array.from(document.body.querySelectorAll('[role="option"]')).map((el) => el.textContent?.trim());
    expect(optionTexts).toEqual(['全部类型', zhCN.redeem.typeBalance, zhCN.redeem.typePlan]);
    expect(optionTexts.join(' ')).not.toContain('加油包');
  });

  it('redeems a trimmed code via POST /api/cdk/redeem, shows receipt, and renders 4-column table', async () => {
    let historyItems: CDKRedemptionDTO[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/cdk/redeem') && init?.method === 'POST') {
        const created: CDKRedemptionDTO = {
          id: 42,
          code_prefix: 'cdk-jovemail-trim',
          code_type: 'balance',
          created_at: '2026-04-10T12:00:00Z'
        };
        historyItems = [created];
        return jsonEnvelope(created);
      }
      if (url.startsWith('/api/cdk/redemptions')) {
        return jsonEnvelope({
          items: historyItems,
          page: 1,
          per_page: 20,
          total: historyItems.length,
          total_pages: 1
        });
      }
      return jsonEnvelope({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await renderPage();

    const codeInput = container.querySelector('input.redeem-code-input') as HTMLInputElement | null;
    const submitBtn = container.querySelector('button.redeem-submit-btn') as HTMLButtonElement | null;
    expect(codeInput).not.toBeNull();
    expect(submitBtn).not.toBeNull();
    expect(submitBtn!.disabled).toBe(true);

    await act(async () => {
      setNativeInputValue(codeInput!, '   cdk-jovemail-trim-999   ');
    });
    expect(submitBtn!.disabled).toBe(false);

    await act(async () => {
      codeInput!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    // 确认 POST /api/cdk/redeem 发送去除前后空格后的兑换码
    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/cdk/redeem' && init?.method === 'POST'
    );
    expect(postCall).toBeDefined();
    expect(JSON.parse(String(postCall![1]?.body))).toEqual({ code: 'cdk-jovemail-trim-999' });

    // 确认成功回执卡片展示
    const receipt = container.querySelector('.redeem-receipt-card');
    expect(receipt).not.toBeNull();
    expect(receipt!.textContent).toContain(zhCN.redeem.recentReceipt);
    expect(receipt!.textContent).toContain('cdk-jovemail-trim');
    expect(receipt!.textContent).toContain(zhCN.redeem.typeBalance);

    // 确认 4 列结构：兑换码前缀 / 权益类型 / 状态 / 兑换时间
    const headers = Array.from(container.querySelectorAll('table thead th')).map((th) => th.textContent?.trim());
    expect(headers).toEqual([
      zhCN.redeem.colPrefix,
      zhCN.redeem.colType,
      zhCN.redeem.colStatus,
      zhCN.redeem.colTime
    ]);

    const firstRowCells = Array.from(container.querySelectorAll('table tbody tr:first-child td')).map((td) =>
      td.textContent?.trim()
    );
    expect(firstRowCells).toHaveLength(4);
    expect(firstRowCells[0]).toBe('cdk-jovemail-trim');
    expect(firstRowCells[1]).toBe(zhCN.redeem.typeBalance);
    expect(firstRowCells[2]).toBe(zhCN.redeem.statusCredited);
  });

  it('renders standard EmptyState on empty history and shows reset action only when filtered', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
      jsonEnvelope({
        items: [],
        page: 1,
        per_page: 20,
        total: 0,
        total_pages: 1
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await renderPage();

    // 使用标准 EmptyState，彻底移除手写 .billing-empty-state
    expect(container.querySelector('.billing-empty-state')).toBeNull();
    const emptyStage = container.querySelector('.data-table-empty-stage');
    expect(emptyStage).not.toBeNull();
    expect(emptyStage!.querySelector('.empty-state')).not.toBeNull();
    expect(emptyStage!.textContent).toContain(zhCN.redeem.empty);
    // 无筛选时不展示重置按钮或重复新建按钮
    expect(emptyStage!.querySelector('button')).toBeNull();
    expect(container.querySelector('.console-toolbar-reset')).toBeNull();

    // 输入筛选前缀后等待 250ms 防抖，服务端筛选返回空集，空态切换为中性筛选空态并展示重置按钮
    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      setNativeInputValue(searchInput!, 'no-such-prefix');
      await new Promise((resolve) => setTimeout(resolve, 280));
    });
    await flush();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('q=no-such-prefix'))
    ).toBe(true);

    const filteredEmptyStage = container.querySelector('.data-table-empty-stage');
    expect(filteredEmptyStage!.querySelector('.empty-state.is-tone-neutral')).not.toBeNull();
    expect(filteredEmptyStage!.textContent).toContain('没有匹配的兑换记录');
    const resetInEmpty = filteredEmptyStage!.querySelector('button');
    expect(resetInEmpty?.textContent?.trim()).toBe(zhCN.common.reset);
    expect(container.querySelector('.console-toolbar-reset')?.textContent?.trim()).toBe(zhCN.common.reset);
    expect(container.querySelector('.external-toolbar-match-meta')?.textContent?.trim()).toBe('已匹配 0 / 0');

    // 点击空态中的重置按钮可立即清除筛选条件
    await act(async () => {
      resetInEmpty!.click();
    });
    await flush();
    expect(searchInput!.value).toBe('');
    expect(container.querySelector('.data-table-empty-stage button')).toBeNull();
  });

  it('passes debounced q and type params to server, resets page to 1, renders full server summary, and clears immediately', async () => {
    vi.useFakeTimers();
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      const parsed = new URL(url, 'http://localhost');
      const page = Number(parsed.searchParams.get('page') || '1');
      const q = parsed.searchParams.get('q') || '';
      const type = parsed.searchParams.get('type') || 'all';

      const summary = { total: 25, balance_count: 18, plan_count: 7 };
      if (q === 'cdk-bal' && type === 'balance') {
        return jsonEnvelope({
          items: [{ id: 101, code_prefix: 'cdk-bal-101', code_type: 'balance', created_at: '2026-04-05T10:00:00Z' }],
          page,
          per_page: 20,
          total: 1,
          total_pages: 1,
          summary
        });
      }
      if (type === 'balance') {
        return jsonEnvelope({
          items: [
            { id: 101, code_prefix: 'cdk-bal-101', code_type: 'balance', created_at: '2026-04-05T10:00:00Z' },
            { id: 102, code_prefix: 'cdk-bal-102', code_type: 'balance', created_at: '2026-04-04T10:00:00Z' }
          ],
          page,
          per_page: 20,
          total: 18,
          total_pages: 1,
          summary
        });
      }
      return jsonEnvelope({
        items: [
          { id: page === 2 ? 21 : 1, code_prefix: page === 2 ? 'cdk-p2-021' : 'cdk-p1-001', code_type: 'balance', created_at: '2026-04-01T10:00:00Z' }
        ],
        page,
        per_page: 20,
        total: 25,
        total_pages: 2,
        summary
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RedeemPage />
        </QueryClientProvider>
      );
    });
    await advance(1);

    // 统计胶囊优先展示服务端全量 summary（25 / 18 / 7），而非当前页 1 条数据
    const statValues = () =>
      Array.from(container.querySelectorAll('.external-stat-value')).map((el) => el.textContent?.trim());
    expect(statValues()).toEqual(['25', '18', '7']);

    // 翻到第 2 页
    const page2Btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-page'))
      .find((btn) => btn.textContent?.trim() === '2')!;
    await act(async () => {
      page2Btn.click();
    });
    await advance(1);
    expect(requestedUrls.some((url) => url.includes('page=2'))).toBe(true);

    // 切换权益类型为「余额」：page 归 1 且透传 type=balance，统计胶囊保持全量 25/18/7，匹配提示展示 18 / 25
    const filterTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="按权益类型筛选"]')!;
    await act(async () => {
      filterTrigger.click();
    });
    const balanceOption = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'))
      .find((el) => el.textContent?.trim() === zhCN.redeem.typeBalance)!;
    await act(async () => {
      balanceOption.click();
    });
    await advance(1);
    expect(requestedUrls.at(-1)).toContain('page=1');
    expect(requestedUrls.at(-1)).toContain('type=balance');
    expect(statValues()).toEqual(['25', '18', '7']);
    expect(container.querySelector('.external-toolbar-match-meta')?.textContent?.trim()).toBe('已匹配 18 / 25');

    // 输入搜索前缀：250ms 防抖内不立即发请求，250ms 后发带 q=cdk-bal 的请求
    const countBeforeSearch = requestedUrls.length;
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      setNativeInputValue(searchInput, 'cdk-bal');
    });
    await advance(150);
    expect(requestedUrls.length).toBe(countBeforeSearch);

    await advance(120);
    await advance(1);
    expect(requestedUrls.at(-1)).toContain('page=1');
    expect(requestedUrls.at(-1)).toContain('type=balance');
    expect(requestedUrls.at(-1)).toContain('q=cdk-bal');
    expect(container.querySelector('.external-toolbar-match-meta')?.textContent?.trim()).toBe('已匹配 1 / 25');

    // 点击清空按钮立即生效，无需等待 250ms 防抖
    const countBeforeClear = requestedUrls.length;
    const clearBtn = container.querySelector<HTMLButtonElement>('.table-toolbar-search-clear')!;
    await act(async () => {
      clearBtn.click();
    });
    await advance(1);
    expect(requestedUrls.length).toBeGreaterThan(countBeforeClear);
    expect(requestedUrls.at(-1)).not.toContain('q=');
  });

  it('shows dash placeholders in stat pills while loading or on error, and invalidates billing.timelineRoot while resetting to page 1 after redeem', async () => {
    let resolveInitial!: (res: Response) => void;
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(`${init?.method || 'GET'} ${url}`);
      if (url === '/api/cdk/redeem' && init?.method === 'POST') {
        return jsonEnvelope({
          id: 99,
          code_prefix: 'cdk-new-099',
          code_type: 'balance',
          created_at: '2026-04-12T10:00:00Z'
        });
      }
      if (requestedUrls.length === 1) {
        return new Promise<Response>((resolve) => {
          resolveInitial = resolve;
        });
      }
      const parsed = new URL(url, 'http://localhost');
      const page = Number(parsed.searchParams.get('page') || '1');
      return jsonEnvelope({
        items: [{ id: page, code_prefix: `cdk-p${page}`, code_type: 'balance', created_at: '2026-04-10T10:00:00Z' }],
        page,
        per_page: 20,
        total: 25,
        total_pages: 2,
        summary: { total: 25, balance_count: 20, plan_count: 5 }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    // 加载态下统计胶囊展示「—」
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RedeemPage />
        </QueryClientProvider>
      );
    });
    const statValues = () =>
      Array.from(container.querySelectorAll('.external-stat-value')).map((el) => el.textContent?.trim());
    expect(statValues()).toEqual(['—', '—', '—']);

    // 首请求失败（错误态）统计胶囊仍展示「—」
    await act(async () => {
      resolveInitial(
        new Response(JSON.stringify({ success: false, error: 'boom' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        })
      );
    });
    await flush();
    expect(statValues()).toEqual(['—', '—', '—']);

    // 点击重试恢复列表并翻至第 2 页
    const retryBtn = container.querySelector<HTMLButtonElement>('.data-table-query-state button')!;
    await act(async () => {
      retryBtn.click();
    });
    await flush();
    expect(statValues()).toEqual(['25', '20', '5']);

    const page2Btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-page'))
      .find((btn) => btn.textContent?.trim() === '2')!;
    await act(async () => {
      page2Btn.click();
    });
    await flush();
    expect(requestedUrls.some((entry) => entry.includes('page=2'))).toBe(true);

    // 兑换成功后：同步失效 queryKeys.billing.timelineRoot 并重置 page=1
    invalidateSpy.mockClear();
    const codeInput = container.querySelector<HTMLInputElement>('input.redeem-code-input')!;
    await act(async () => {
      setNativeInputValue(codeInput, 'cdk-new-099-full');
    });
    await act(async () => {
      codeInput.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.billing.timelineRoot });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.cdk.redemptionsRoot });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.billing.balanceRoot });
    expect(requestedUrls.at(-1)).toContain('/api/cdk/redemptions?page=1&per_page=20');
  });

  it('renders legacy addon history rows gracefully without showing 加油包 or Add-on', async () => {
    const fetchMock = vi.fn(async () =>
      jsonEnvelope({
        items: [
          { id: 7, code_prefix: 'cdk-legacy-007', code_type: 'addon', created_at: '2025-11-01T08:00:00Z' }
        ],
        page: 1,
        per_page: 20,
        total: 1,
        total_pages: 1
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    // 中文环境渲染为「历史权益」
    await renderPage();
    expect(container.textContent).toContain('cdk-legacy-007');
    expect(container.textContent).toContain(zhCN.redeem.typeLegacy);
    expect(container.textContent).not.toContain('加油包');

    // 英文环境渲染为「Legacy reward」
    await act(async () => {
      useAppStore.setState({ language: 'en-US' });
    });
    await flush();
    expect(container.textContent).toContain(enUS.redeem.typeLegacy);
    expect(container.textContent).not.toContain('Add-on');
  });

  it('keeps previous table rows, stat pills, and pager mounted while switching type filter to prevent flicker', async () => {
    let resolveFiltered!: (res: Response) => void;
    const requestedUrls: string[] = [];
    const summary = { total: 25, balance_count: 18, plan_count: 7 };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      const parsed = new URL(url, 'http://localhost');
      const type = parsed.searchParams.get('type') || 'all';

      if (type === 'balance') {
        return new Promise<Response>((resolve) => {
          resolveFiltered = resolve;
        });
      }

      return jsonEnvelope({
        items: [
          { id: 1, code_prefix: 'cdk-bal-001', code_type: 'balance', created_at: '2026-04-01T10:00:00Z' },
          { id: 2, code_prefix: 'cdk-pln-002', code_type: 'plan', created_at: '2026-04-02T10:00:00Z' }
        ],
        page: 1,
        per_page: 20,
        total: 25,
        total_pages: 2,
        summary
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await renderPage();

    const statValues = () =>
      Array.from(container.querySelectorAll('.external-stat-value')).map((el) => el.textContent?.trim());

    expect(container.querySelectorAll('.data-table-skeleton-row')).toHaveLength(0);
    expect(container.querySelector('.console-list-pager-bar')).not.toBeNull();
    expect(statValues()).toEqual(['25', '18', '7']);
    expect(container.textContent).toContain('cdk-bal-001');
    expect(container.textContent).toContain('cdk-pln-002');

    // 从「全部类型」切换至「余额」，新请求挂起期间保持旧数据不闪骨架屏、不卸载分页栏、统计胶囊不闪成「—」
    const filterTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="按权益类型筛选"]')!;
    await act(async () => {
      filterTrigger.click();
    });
    const balanceOption = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'))
      .find((el) => el.textContent?.trim() === zhCN.redeem.typeBalance)!;
    await act(async () => {
      balanceOption.click();
    });
    await flush();

    expect(requestedUrls.some((url) => url.includes('type=balance'))).toBe(true);
    expect(container.querySelectorAll('.data-table-skeleton-row')).toHaveLength(0);
    expect(container.querySelector('table')?.getAttribute('aria-busy')).toBeNull();
    expect(container.querySelector('.console-list-pager-bar')).not.toBeNull();
    expect(statValues()).toEqual(['25', '18', '7']);
    expect(container.textContent).toContain('cdk-bal-001');
    expect(container.textContent).toContain('cdk-pln-002');

    // 新响应返回后平滑更新为筛选结果
    await act(async () => {
      resolveFiltered(
        jsonEnvelope({
          items: [
            { id: 101, code_prefix: 'cdk-bal-only', code_type: 'balance', created_at: '2026-04-15T10:00:00Z' }
          ],
          page: 1,
          per_page: 20,
          total: 18,
          total_pages: 1,
          summary
        })
      );
    });
    await flush();

    expect(container.querySelectorAll('.data-table-skeleton-row')).toHaveLength(0);
    expect(container.querySelector('.console-list-pager-bar')).not.toBeNull();
    expect(statValues()).toEqual(['25', '18', '7']);
    expect(container.textContent).toContain('cdk-bal-only');
    expect(container.textContent).not.toContain('cdk-pln-002');
    expect(container.querySelector('.external-toolbar-match-meta')?.textContent?.trim()).toBe('已匹配 18 / 25');
  });
});
