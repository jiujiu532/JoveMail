import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Order } from '../../billing/contracts';
import { queryKeys } from '../../../lib/queryKeys';
import { clearPrivateSearchSlotsForUser, setSearchPrivacyUserId } from '../../../lib/searchPrivacy';
import { buildTableViewStorageKey } from '../../../hooks/useTableViewPreferences';
import { useAppStore } from '../../../store';
import { AdminOrdersPage } from './AdminOrdersPage';

function makeOrder(id: number, overrides: Partial<Order> = {}): Order {
  return {
    id,
    order_no: `JM-ORD-${id}`,
    user_id: 100 + id,
    user_email: `user${id}@example.test`,
    kind: 'plan',
    plan_id: 3,
    plan_name: 'Plus',
    duration: 'monthly',
    amount_cents: 995,
    provider: 'manual',
    provider_trade_no: `MANUAL-${id}`,
    status: 'paid',
    created_at: '2026-05-01T12:00:00.000Z',
    expire_at: '2099-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flush(ms = 10) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('AdminOrdersPage (A15 pilot: T05.1 & T05.2 workbench)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  const rootUser = {
    id: 101,
    role: 'admin' as const,
    is_root: true,
    enabled: true,
    nickname: 'Root',
    email: 'root@example.test',
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(rootUser.id);
    window.history.replaceState(null, '', '/admin/orders');
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
        mutations: { retry: false },
      },
    });
    client.setQueryData(queryKeys.me, { user: rootUser });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    localStorage.clear();
    sessionStorage.clear();
    setSearchPrivacyUserId(null);
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderOrders() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminOrdersPage />
        </QueryClientProvider>
      );
    });
    await flush();
  }

  it('T05.2: defaults to 50/200/500 pagination, enforces IME-safe manual search (incl. Safari same-tick compositionend) with Q7 privacy, non-blocking draft, time range submission, and clean reset without keyword recovery', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        const url = new URL(String(rawUrl), 'http://localhost');
        const perPage = Number(url.searchParams.get('per_page') || '50');
        const page = Number(url.searchParams.get('page') || '1');
        return Response.json({
          success: true,
          data: {
            items: [makeOrder(1), makeOrder(2)],
            page,
            per_page: perPage,
            total: 150,
            total_pages: Math.max(1, Math.ceil(150 / perPage)),
            summary: { manual_review: 12, paid: 120, pending: 18 },
          },
        });
      })
    );

    await renderOrders();

    // 默认每页 50 条，且服务端返回 summary 时完整展示跨页分项统计
    expect(requestedUrls[0]).toContain('page=1');
    expect(requestedUrls[0]).toContain('per_page=50');
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('150');
    expect(container.querySelector('[data-stat-key="manual_review"] .dwb-stat-value')?.textContent).toBe('12');

    // 打开分页容量菜单验证 50 / 200 / 500 并切到 200
    const pageSizeTrigger = container.querySelector<HTMLButtonElement>(
      '.pagination-page-size-select .select-dropdown-trigger'
    )!;
    act(() => pageSizeTrigger.click());
    const sizeOptions = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
      .map((b) => b.textContent?.trim());
    expect(sizeOptions).toEqual(['50', '200', '500']);

    const opt200 = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
      .find((b) => b.textContent?.trim() === '200')!;
    act(() => opt200.click());
    await flush();
    expect(requestedUrls.at(-1)).toContain('per_page=200');
    expect(requestedUrls.at(-1)).toContain('page=1');

    // 输入草稿并模拟 IME 组词回车 + Safari compositionend 同周期回车：均绝不提交请求
    const countBeforeIme = requestedUrls.length;
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => {
      setInputValue(searchInput, 'JM-SECRET-47');
      searchInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      searchInput.dispatchEvent(new Event('compositionend', { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(requestedUrls).toHaveLength(countBeforeIme);

    // 未提交草稿不阻断下拉状态筛选（仍以空已提交词请求 status=paid）
    const statusTrigger = container.querySelector<HTMLButtonElement>(
      '.console-toolbar-select .select-dropdown-trigger'
    )!;
    act(() => statusTrigger.click());
    const paidOption = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
      .find((b) => b.textContent?.includes('已支付'))!;
    act(() => paidOption.click());
    await flush();
    expect(requestedUrls.at(-1)).toContain('status=paid');
    expect(requestedUrls.at(-1)).not.toContain('q=');

    // 组词保护窗过后按回车提交搜索词：URL 仅含 has_q=1（绝无明文），接口收到 q=JM-SECRET-47，且因服务端带 summary 不出现本地降级提示
    await flush(60);
    act(() => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('JM-SECRET-47');
    expect(requestedUrls.at(-1)).toContain('q=JM-SECRET-47');
    expect(container.querySelector('[data-local-filter-notice="true"]')).toBeNull();

    // 选择秒级创建时间范围并确认：发送 created_from / created_before（含末秒转 +1s）
    const dtrTrigger = container.querySelector<HTMLButtonElement>('[data-time-range-trigger="true"]')!;
    act(() => dtrTrigger.click());
    const startInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-start-input"]')!;
    const endInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-end-input"]')!;
    act(() => {
      setInputValue(startInput, '2026-05-01 00:00:00');
      setInputValue(endInput, '2026-05-01 23:59:59');
    });
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="dtr-confirm-btn"]')!.click());
    await flush();
    expect(requestedUrls.at(-1)).toContain('created_from=');
    expect(requestedUrls.at(-1)).toContain('created_before=');

    // T05.1：点击重置一键清空草稿、搜索词、私密槽、has_q=1、状态与时间，回第 1 页并保留 pageSize=200
    act(() => container.querySelector<HTMLButtonElement>('[data-workbench-reset="true"]')!.click());
    await flush();
    expect(searchInput.value).toBe('');
    expect(window.location.search).not.toContain('has_q=1');
    expect(window.location.search).not.toContain('status=');
    expect(window.location.search).not.toContain('created_from=');
    expect(requestedUrls.at(-1)).toContain('per_page=200');
    expect(requestedUrls.at(-1)).not.toContain('q=');

    // 刷新重挂载后绝不恢复旧搜索词
    act(() => root.unmount());
    root = createRoot(container);
    await renderOrders();
    expect(container.querySelector<HTMLInputElement>('.dwb-search-input')?.value).toBe('');
    expect(window.location.search).not.toContain('has_q=1');
  });

  it('T05.1 & R2-C2 & R2-M1: maintains 5 selected rows across same-ID refresh, clears all selections + emits toast on unselected swap, renders — for multi-page breakdown without summary, and omits undelivered export/bulk actions', async () => {
    const toastInfoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '');
    let pageOrders = [1, 2, 3, 4, 5, 6].map((id) => makeOrder(id, { status: 'pending' }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          success: true,
          data: {
            items: pageOrders,
            page: 1,
            per_page: 50,
            total: 150,
            total_pages: 3,
          },
        })
      )
    );

    await renderOrders();

    // R2-C2：多页且无服务端 summary 时，总数展示 150，但待审核/已支付/待支付分项绝不用单页切片冒充全集，必须显式标「—」
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('150');
    expect(container.querySelector('[data-stat-key="manual_review"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="paid"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="pending"] .dwb-stat-value')?.textContent).toBe('—');

    // 勾选前 5 条（第 6 条未选）
    for (const id of [1, 2, 3, 4, 5]) {
      const cb = container.querySelector<HTMLInputElement>(`input[aria-label="勾选 JM-ORD-${id}"]`)!;
      act(() => cb.click());
    }

    const dock = container.querySelector('.bulk-dock')!;
    expect(dock).not.toBeNull();
    expect(dock.textContent).toContain('5');
    expect(dock.querySelector('[data-testid="orders-dock-matching"]')?.textContent).toContain('150');
    // 绝不暴露未交付的导出或批量写按钮
    expect(dock.textContent).not.toContain('导出');
    expect(dock.textContent).not.toContain('删除');

    // 同页刷新，成员 ID 不变仅更新状态字段 -> 保留 5 条勾选且不弹失效提示
    pageOrders = [1, 2, 3, 4, 5, 6].map((id) => makeOrder(id, { status: 'paid' }));
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!;
    act(() => refreshBtn.click());
    await flush();
    expect(container.querySelector('.bulk-dock')?.textContent).toContain('5');
    expect(toastInfoSpy).not.toHaveBeenCalled();

    // 同页刷新，仅替换 1 条未选行（6 -> 7），总数仍 150、前 5 条仍在 -> 立即清空全部勾选并触发轻提示（R2-M1）
    pageOrders = [1, 2, 3, 4, 5, 7].map((id) => makeOrder(id, { status: 'paid' }));
    act(() => refreshBtn.click());
    await flush();
    expect(container.querySelector('.bulk-dock')).toBeNull();
    expect(toastInfoSpy).toHaveBeenCalledTimes(1);
    expect(String(toastInfoSpy.mock.calls[0][0])).toContain('5');
  });

  it('R2-C1: performs honest local fallback filtering and displays multi-page notice before T06 server summary is enabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          success: true,
          data: {
            // 模拟 T06 前后端未应用 q/created_from，原样返回全站订单且不带 summary
            items: [
              makeOrder(10, { order_no: 'JM-HIT-10', created_at: '2026-05-01T12:00:00.000Z' }),
              makeOrder(11, { order_no: 'JM-OTHER-11', created_at: '2026-04-01T12:00:00.000Z' }),
            ],
            page: 1,
            per_page: 50,
            total: 120,
            total_pages: 3,
          },
        })
      )
    );

    await renderOrders();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);

    // 搜索不存在订单号：诚实呈现无匹配态 + 多页局部过滤提示，绝不展示无关订单
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => setInputValue(searchInput, 'NON-EXISTENT-999'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    expect(container.querySelector('tbody')).toBeNull();
    expect(container.textContent).toContain('没有符合条件的订单记录');
    expect(container.querySelector('[data-local-filter-notice="true"]')?.textContent).toContain('已加载页');
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('—');

    // 搜命中单号：仅显示命中的 1 条
    act(() => setInputValue(searchInput, 'JM-HIT-10'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelector('tbody')?.textContent).toContain('JM-HIT-10');
  });

  it('R2-M5: gates Root payment/settlement/credit controls away from delegated reviewers while preserving manual review actions', async () => {
    const manualOrder = makeOrder(71, { status: 'manual_review', provider: 'manual' });
    const paidPlanOrder = makeOrder(72, { status: 'paid', kind: 'plan', provider: 'epay' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          success: true,
          data: {
            items: [manualOrder, paidPlanOrder],
            page: 1,
            per_page: 50,
            total: 2,
            total_pages: 1,
          },
        })
      )
    );

    // 1. 委派订单审核员（非 Root）：隐藏支付配置、交付结算、服务补偿，保留核准/拒绝
    client.setQueryData(queryKeys.me, {
      user: { ...rootUser, id: 305, is_root: false, admin_permissions: ['orders'] },
    });
    await renderOrders();

    expect(container.textContent).not.toContain('支付配置');
    expect(container.textContent).not.toContain('交付结算');
    expect(container.textContent).not.toContain('服务补偿');
    expect(container.querySelector('tbody')?.textContent).toContain('核准');
    expect(container.querySelector('tbody')?.textContent).toContain('拒绝');
    // 完整单页全集（page=1, total_pages=1, items.length===total=2 且无二次过滤）诚实展示精确分项
    expect(container.querySelector('[data-stat-key="manual_review"] .dwb-stat-value')?.textContent).toBe('1');
    expect(container.querySelector('[data-stat-key="paid"] .dwb-stat-value')?.textContent).toBe('1');

    // 点击核准弹出核准人工付款弹窗
    const approveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button'))
      .find((b) => b.textContent?.includes('核准'))!;
    act(() => approveBtn.click());
    expect(document.body.textContent).toContain('核准人工付款');
    act(() => document.body.querySelector<HTMLButtonElement>('.modal-close-btn')?.click());

    // 2. 切回 Root：账号切换后重新拉取 Root 作用域数据，展示支付配置、交付结算与服务补偿并可打开交付结算弹窗
    act(() => {
      client.setQueryData(queryKeys.me, { user: rootUser });
    });
    await flush(30);
    await flush(30);
    expect(container.textContent).toContain('支付配置');
    expect(container.textContent).toContain('交付结算');
    expect(container.textContent).toContain('服务补偿');
    const settleBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.dwb-toolbar-right button'))
      .find((b) => b.textContent?.includes('交付结算'))!;
    act(() => settleBtn.click());
    expect(document.body.textContent).toContain('核实交付并结算');
  });

  it('T05.2: renders explicit unavailable dash (never 0) & disables pagination on error, retains rows with refreshing badge during refetch, clamps out-of-range page, and isolates cross-account view preferences', async () => {
    // 1. 失败态：统计胶囊标「—」+ 不可用，分页全部禁用
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: false, error: 'DB offline' }, { status: 500 }))
    );

    await renderOrders();
    const statValues = Array.from(container.querySelectorAll('.dwb-stat-value')).map((el) => el.textContent);
    expect(statValues).toEqual(['—', '—', '—', '—']);
    expect(container.querySelector('[data-stats-unavailable="true"]')?.textContent).toContain('订单统计不可用');
    expect(container.textContent).toContain('订单读取失败');
    const errorNavBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn'));
    expect(errorNavBtns.every((b) => b.disabled)).toBe(true);
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 2. 越界页码自动纠回最后有效页（?page=9 -> ?page=2）
    window.history.replaceState(null, '', '/admin/orders?page=9');
    let resolvePendingRefetch: (() => void) | null = null;
    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        callCount += 1;
        const url = new URL(String(rawUrl), 'http://localhost');
        const page = Number(url.searchParams.get('page') || '1');
        if (callCount === 3) {
          await new Promise<void>((resolve) => {
            resolvePendingRefetch = resolve;
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [makeOrder(91)],
            page: Math.min(page, 2),
            per_page: 50,
            total: 60,
            total_pages: 2,
          },
        });
      })
    );

    client.clear();
    client.setQueryData(queryKeys.me, { user: rootUser });
    act(() => root.unmount());
    root = createRoot(container);
    await renderOrders();
    await flush();
    expect(window.location.search).toContain('page=2');

    // 3. 手动刷新中保留旧行、禁用勾选并显式展示「刷新中」胶囊
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!;
    act(() => refreshBtn.click());
    await flush();
    expect(container.querySelector('[data-refreshing-badge="true"]')?.textContent).toContain('刷新中');
    expect(container.querySelector('tbody')?.textContent).toContain('JM-ORD-91');
    expect(container.querySelector<HTMLInputElement>('input[aria-label="勾选 JM-ORD-91"]')?.disabled).toBe(true);
    act(() => resolvePendingRefetch?.());
    await flush();

    // 4. 跨账号视图偏好隔离 + 损坏 JSON 回退默认
    const key101 = buildTableViewStorageKey({ userId: 101, mode: 'admin', tableId: 'admin-orders' });
    const key202 = buildTableViewStorageKey({ userId: 202, mode: 'admin', tableId: 'admin-orders' });
    localStorage.setItem(
      key101,
      JSON.stringify({ hiddenColumnKeys: ['provider'], columnOrder: [], columnWidths: {}, density: 'default' })
    );
    localStorage.setItem(key202, '{corrupted-json');

    act(() => root.unmount());
    root = createRoot(container);
    await renderOrders();
    expect(container.querySelector('thead th[data-column-key="provider"]')).toBeNull();
    expect(container.querySelector('.data-table-shell')?.getAttribute('data-density')).toBe('default');

    // 切换到账号 202（损坏 JSON 回默认 compact 且 provider 列可见）
    client.setQueryData(queryKeys.me, { user: { ...rootUser, id: 202 } });
    await flush();
    expect(container.querySelector('thead th[data-column-key="provider"]')).not.toBeNull();
    expect(container.querySelector('.data-table-shell')?.getAttribute('data-density')).toBe('compact');
  });

  it('distinguishes empty store vs no-match states while keeping Root toolbar actions in a fixed position', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          success: true,
          data: {
            items: [],
            page: 1,
            per_page: 50,
            total: 0,
            total_pages: 1,
          },
        })
      )
    );

    await renderOrders();

    // 空库态：无匹配重置按钮不出现，但 Root 右上操作按钮位置保持不变，分页停在第 1 页且不可翻页
    expect(container.querySelector('[data-workbench-reset="true"]')).toBeNull();
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).toContain('支付配置');
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).toContain('交付结算');
    const navButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn'));
    expect(navButtons.length).toBe(4);
    expect(navButtons.every((btn) => btn.disabled)).toBe(true);

    // 切换到筛选无匹配态：显示无匹配说明与重置按钮，Root 右上动作区位置保持一致
    const statusTrigger = container.querySelector<HTMLButtonElement>(
      '.console-toolbar-select .select-dropdown-trigger'
    )!;
    act(() => statusTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.includes('已支付'))!
        .click()
    );
    await flush();
    expect(container.textContent).toContain('没有符合条件的订单记录');
    expect(container.querySelector('[data-workbench-reset="true"]')).not.toBeNull();
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).toContain('支付配置');
  });
});
