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

  it('T05.1 & R2-C2 & R2-M1: maintains 5 selected rows across same-ID refresh, clears all selections + emits toast on unselected swap, renders — for multi-page breakdown without summary, and exposes T16 selected export without batch write actions', async () => {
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
    // T16 接入受控快照导出所选，但依然绝不暴露批量写入（如删除）按钮
    expect(dock.querySelector('[data-export-split="dock"]')).not.toBeNull();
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

  it('T10 & R2-M5: removes payment settings and delivery settlement from Orders, gates Root service credit and transactions link strictly by permission, and displays locked sale metadata', async () => {
    const manualOrder = makeOrder(71, {
      status: 'manual_review',
      provider: 'manual',
      display_label_at_sale: 'Plus 月付（销售快照）',
      benefit_version_no: 4,
    } as Partial<Order>);
    const paidPlanOrder = makeOrder(72, {
      status: 'paid',
      kind: 'plan',
      provider: 'epay',
      display_label_at_sale: 'Pro 季付',
      benefit_version_no: 2,
    } as Partial<Order>);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        if (String(rawUrl).includes('/api/admin/orders/72')) {
          return Response.json({
            success: true,
            data: {
              order: {
                ...paidPlanOrder,
                compensated_cents: 0,
                remaining_compensatable_cents: paidPlanOrder.amount_cents,
              },
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [manualOrder, paidPlanOrder],
            page: 1,
            per_page: 50,
            total: 2,
            total_pages: 1,
          },
        });
      })
    );

    // 1. 委派订单审核员（仅 orders 权限，非 Root）：隐藏支付配置、交付结算、服务补偿以及资金流水入口（不跨权），保留人工审核核准/拒绝
    client.setQueryData(queryKeys.me, {
      user: { ...rootUser, id: 305, is_root: false, admin_permissions: ['orders'] },
    });
    await renderOrders();

    expect(container.textContent).not.toContain('支付配置');
    expect(container.textContent).not.toContain('交付结算');
    expect(container.textContent).not.toContain('服务补偿');
    expect(container.querySelector('[data-orders-transactions-link="true"]')).toBeNull();
    expect(container.querySelector('tbody')?.textContent).toContain('核准');
    expect(container.querySelector('tbody')?.textContent).toContain('拒绝');
    expect(container.querySelector('tbody')?.textContent).toContain('Plus 月付（销售快照）');
    expect(container.querySelector('tbody')?.textContent).toContain('V4');
    // 完整单页全集（page=1, total_pages=1, items.length===total=2 且无二次过滤）诚实展示精确分项
    expect(container.querySelector('[data-stat-key="manual_review"] .dwb-stat-value')?.textContent).toBe('1');
    expect(container.querySelector('[data-stat-key="paid"] .dwb-stat-value')?.textContent).toBe('1');

    // 点击核准弹出核准人工付款弹窗，标明「人工审核」
    const approveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button'))
      .find((b) => b.textContent?.includes('核准'))!;
    act(() => approveBtn.click());
    expect(document.body.textContent).toContain('核准人工付款');
    expect(document.body.querySelector('[data-order-action-badge="manual-review"]')?.textContent).toContain('人工审核');
    act(() => document.body.querySelector<HTMLButtonElement>('.modal-close-btn')?.click());

    // 2. 切回 Root：依然彻底移除支付配置与交付结算（已拆页至 A16/A18/A19），仅保留服务补偿与有权时的资金流水直达入口
    act(() => {
      client.setQueryData(queryKeys.me, { user: rootUser });
    });
    await flush(30);
    await flush(30);
    expect(container.textContent).not.toContain('支付配置');
    expect(container.textContent).not.toContain('交付结算');
    expect(container.querySelector('#billing-settings-title')).toBeNull();
    expect(container.querySelector('[data-orders-transactions-link="true"]')).not.toBeNull();
    expect(container.textContent).toContain('服务补偿');

    // 点击服务补偿打开独立补偿弹窗（含 Root 专属徽标，无手动操作编号/用户编号输入）
    const creditBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button'))
      .find((b) => b.textContent?.includes('服务补偿'))!;
    act(() => creditBtn.click());
    expect(document.body.textContent).toContain('发放服务补偿');
    expect(document.body.querySelector('[data-order-action-badge="service-credit"]')?.textContent).toContain('服务补偿');
    expect(document.body.textContent).not.toContain('操作编号');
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

    act(() => root.unmount());
    client.clear();
    client.setQueryData(queryKeys.me, { user: rootUser });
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
    act(() => {
      client.setQueryData(queryKeys.me, { user: { ...rootUser, id: 202 } });
    });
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

    // 空库态：无匹配重置按钮不出现，右上资金流水入口位置保持固定，且绝不出现支付配置或交付结算
    expect(container.querySelector('[data-workbench-reset="true"]')).toBeNull();
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).toContain('查看资金流水');
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).not.toContain('支付配置');
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).not.toContain('交付结算');
    const navButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn'));
    expect(navButtons.length).toBe(4);
    expect(navButtons.every((btn) => btn.disabled)).toBe(true);

    // 切换到筛选无匹配态：显示无匹配说明与重置按钮，右上动作区位置保持一致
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
    expect(container.querySelector('.dwb-toolbar-right')?.textContent).toContain('查看资金流水');
  });

  it('T06.1: enforces Q7 toolbar order, trusts server summary (980 paid with explicit 0 manual_review/pending), sends kind/provider filters and mapped column sort keys', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        const url = new URL(String(rawUrl), 'http://localhost');
        const page = Number(url.searchParams.get('page') || '1');
        const perPage = Number(url.searchParams.get('per_page') || '50');
        const status = url.searchParams.get('status') || 'all';
        if (status === 'paid') {
          return Response.json({
            success: true,
            data: {
              items: [
                makeOrder(501, {
                  order_no: 'JM-PAID-501',
                  kind: 'topup',
                  provider: 'epusdt',
                  status: 'paid',
                  amount_cents: 5000,
                }),
              ],
              page,
              per_page: perPage,
              total: 980,
              total_pages: Math.max(1, Math.ceil(980 / perPage)),
              summary: {
                total: 980,
                manual_review: 0,
                paid: 980,
                pending: 0,
                expired: 0,
                cancelled: 0,
              },
              eligible_counts: {
                manual_review: 0,
                compensatable: 0,
              },
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [
              makeOrder(1, { order_no: 'JM-ORD-001', status: 'manual_review', provider: 'manual' }),
              makeOrder(2, { order_no: 'JM-ORD-002', status: 'paid', provider: 'epusdt', kind: 'topup' }),
            ],
            page,
            per_page: perPage,
            total: 2,
            total_pages: 1,
            summary: {
              total: 2,
              manual_review: 1,
              paid: 1,
              pending: 0,
              expired: 0,
              cancelled: 0,
            },
          },
        });
      })
    );

    await renderOrders();

    // 默认请求携带 sort=created_at&direction=desc，且表头 created 列处于降序激活态
    const initialParams = new URL(requestedUrls[0], 'http://localhost').searchParams;
    expect(initialParams.get('sort')).toBe('created_at');
    expect(initialParams.get('direction')).toBe('desc');
    expect(initialParams.get('status')).toBeNull();
    expect(initialParams.get('kind')).toBeNull();
    expect(initialParams.get('provider')).toBeNull();
    expect(
      container.querySelector('thead th[data-column-key="created"]')?.getAttribute('data-sort-state')
    ).toBe('desc');

    // 选择 status=paid -> 服务端返回 total=980 且 summary 中 manual_review=0 / pending=0
    const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="状态"]')!;
    act(() => statusTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '已支付')!
        .click()
    );
    await flush();

    // 精确展示 980 / 0 / 980 / 0，分页总计与勾选 Dock 匹配总数三方一致，不出现本地过滤降级提示条，且 epusdt 渲染为 USDT
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('980');
    expect(container.querySelector('[data-stat-key="manual_review"] .dwb-stat-value')?.textContent).toBe('0');
    expect(container.querySelector('[data-stat-key="paid"] .dwb-stat-value')?.textContent).toBe('980');
    expect(container.querySelector('[data-stat-key="pending"] .dwb-stat-value')?.textContent).toBe('0');
    expect(container.querySelector('.pagination-total-value')?.textContent).toBe('980');
    expect(container.querySelector('[data-local-filter-notice="true"]')).toBeNull();
    expect(container.querySelector('tbody')?.textContent).toContain('USDT');

    // 勾选 1 行验证 Dock 的跨页匹配总数同样为 980（统计胶囊 / 分页器 / Dock 三方一致）
    const paidRowCheckbox = container.querySelector<HTMLInputElement>('input[aria-label="勾选 JM-PAID-501"]')!;
    act(() => paidRowCheckbox.click());
    expect(container.querySelector('[data-testid="orders-dock-matching"]')?.textContent).toContain('980');
    act(() => paidRowCheckbox.click());

    // 校验 UX Q7 Row 1 左侧严格顺序：时间范围 → 搜索 → 状态 → 类型(kind) → 渠道(provider) → 重置
    const leftControls = Array.from(container.querySelector('.dwb-toolbar-left')!.children);
    expect(leftControls).toHaveLength(6);
    expect(leftControls[0].querySelector('[data-time-range-trigger="true"]')).not.toBeNull();
    expect(leftControls[1].classList.contains('dwb-search-box')).toBe(true);
    expect(leftControls[2].querySelector('button[aria-label="状态"]')).not.toBeNull();
    expect(leftControls[3].querySelector('button[aria-label="订单类型"]')).not.toBeNull();
    expect(leftControls[4].querySelector('button[aria-label="支付方式"]')).not.toBeNull();
    expect(leftControls[5].getAttribute('data-workbench-reset')).toBe('true');

    // 选择类型 kind=topup 与渠道 provider=epusdt，核对服务端参数透传
    const kindTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="订单类型"]')!;
    act(() => kindTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '余额充值')!
        .click()
    );
    await flush();
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('kind')).toBe('topup');

    const providerTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="支付方式"]')!;
    act(() => providerTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === 'USDT')!
        .click()
    );
    await flush();
    const filteredParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(filteredParams.get('status')).toBe('paid');
    expect(filteredParams.get('kind')).toBe('topup');
    expect(filteredParams.get('provider')).toBe('epusdt');

    // 点击表头排序，验证列 key 到后端 sort 参数的双向映射与正反切换无错位
    const clickHeaderSort = async (columnKey: string) => {
      const btn = container.querySelector<HTMLButtonElement>(
        `thead th[data-column-key="${columnKey}"] button.data-table-sort`
      )!;
      act(() => btn.click());
      await flush();
    };

    // created (当前 desc) -> 同列反序 asc -> created_at&asc
    await clickHeaderSort('created');
    let params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('created_at');
    expect(params.get('direction')).toBe('asc');
    expect(
      container.querySelector('thead th[data-column-key="created"]')?.getAttribute('data-sort-state')
    ).toBe('asc');

    // 切换到新列 amount -> 首次按字段语义默认 desc，再点同列切 asc
    await clickHeaderSort('amount');
    params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('amount_cents');
    expect(params.get('direction')).toBe('desc');
    expect(
      container.querySelector('thead th[data-column-key="amount"]')?.getAttribute('data-sort-state')
    ).toBe('desc');

    await clickHeaderSort('amount');
    params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('amount_cents');
    expect(params.get('direction')).toBe('asc');

    // 切换到新列 order_no -> 语义默认 asc，再点同列切 desc
    await clickHeaderSort('order_no');
    params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('order_no');
    expect(params.get('direction')).toBe('asc');

    await clickHeaderSort('order_no');
    params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('order_no');
    expect(params.get('direction')).toBe('desc');

    // 切换到新列 status -> 语义默认 asc
    await clickHeaderSort('status');
    params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('status');
    expect(params.get('direction')).toBe('asc');

    // sortControl 下拉与方向切换按钮联动：下拉选「按金额」默认 desc，点方向切换按钮变 asc，URL 与按钮状态同步
    const sortTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="订单排序方式"]')!;
    act(() => sortTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '按金额')!
        .click()
    );
    await flush();
    params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('amount_cents');
    expect(params.get('direction')).toBe('desc');

    const dirToggleBtn = container.querySelector<HTMLButtonElement>('[data-sort-direction-toggle="true"]')!;
    expect(dirToggleBtn.getAttribute('data-direction')).toBe('desc');
    act(() => dirToggleBtn.click());
    await flush();
    params = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('amount_cents');
    expect(params.get('direction')).toBe('asc');
    expect(dirToggleBtn.getAttribute('data-direction')).toBe('asc');
    expect(window.location.search).toContain('sort=amount_cents');
    expect(window.location.search).toContain('direction=asc');
    // 切回默认列 created_at 降序，再点方向切换按钮切升序 -> sortControl 仍标 is-active
    act(() => sortTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '按创建时间')!
        .click()
    );
    await flush();
    expect(sortTrigger.closest('.console-toolbar-select')?.classList.contains('is-active')).toBe(false);
    act(() => dirToggleBtn.click());
    await flush();
    expect(sortTrigger.closest('.console-toolbar-select')?.classList.contains('is-active')).toBe(true);
  });

  it('T06.1: resets to page 1 & clears selection/dock when changing kind, provider, sort, or direction from page 2, and disables checkboxes during scopeActionsPaused', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        const url = new URL(String(rawUrl), 'http://localhost');
        const page = Number(url.searchParams.get('page') || '1');
        const perPage = Number(url.searchParams.get('per_page') || '50');
        return Response.json({
          success: true,
          data: {
            items: [
              makeOrder(page * 10 + 1, { order_no: `JM-P${page}-1`, status: 'paid' }),
              makeOrder(page * 10 + 2, { order_no: `JM-P${page}-2`, status: 'paid' }),
            ],
            page,
            per_page: perPage,
            total: 120,
            total_pages: 3,
            summary: { total: 120, manual_review: 0, paid: 120, pending: 0 },
          },
        });
      })
    );

    const goPage2AndSelect = async () => {
      const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')!;
      act(() => nextBtn.click());
      await flush();
      expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('page')).toBe('2');
      const cb = container.querySelector<HTMLInputElement>('input[aria-label="勾选 JM-P2-1"]')!;
      act(() => cb.click());
      expect(container.querySelector('.bulk-dock')).not.toBeNull();
    };

    await renderOrders();

    // 1. 第 2 页勾选后切换 kind -> 重置 page=1，清空勾选并收起 Dock
    await goPage2AndSelect();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="订单类型"]')!.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '套餐购买')!
        .click()
    );
    await flush();
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('page')).toBe('1');
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 2. 第 2 页勾选后切换 provider -> 重置 page=1，清空勾选并收起 Dock
    await goPage2AndSelect();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="支付方式"]')!.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '余额支付')!
        .click()
    );
    await flush();
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('page')).toBe('1');
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 3. 第 2 页勾选后切换 sort 下拉 -> 重置 page=1，清空勾选并收起 Dock
    await goPage2AndSelect();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="订单排序方式"]')!.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '按金额')!
        .click()
    );
    await flush();
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('page')).toBe('1');
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 4. 第 2 页勾选后点击方向切换按钮 -> 重置 page=1，清空勾选并收起 Dock
    await goPage2AndSelect();
    act(() => container.querySelector<HTMLButtonElement>('[data-sort-direction-toggle="true"]')!.click());
    await flush();
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('page')).toBe('1');
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('direction')).toBe('asc');
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 5. scopeActionsPaused（URL 带 has_q=1 且私密槽缺词）时禁用全选与全部行级复选框
    act(() => root.unmount());
    client.clear();
    client.setQueryData(queryKeys.me, { user: rootUser });
    window.history.replaceState(null, '', '/admin/orders?has_q=1');
    root = createRoot(container);
    await renderOrders();

    const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('table input[type="checkbox"]'));
    expect(checkboxes.length).toBeGreaterThan(1);
    expect(checkboxes.every((cb) => cb.disabled)).toBe(true);
    // 搜索框上限 maxLength=200 对齐后端 consoleMaxSearchLen
    expect(container.querySelector<HTMLInputElement>('.dwb-search-input')?.maxLength).toBe(200);
  });

  it('T06.1: manual refresh preserves all active query params without submitting search draft, and server zero-match stays on page 1 with disabled pagination', async () => {
    const requestedUrls: string[] = [];
    let forceZeroMatch = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        const url = new URL(String(rawUrl), 'http://localhost');
        const page = Number(url.searchParams.get('page') || '1');
        const perPage = Number(url.searchParams.get('per_page') || '50');
        if (forceZeroMatch) {
          return Response.json({
            success: true,
            data: {
              items: [],
              page: 1,
              per_page: perPage,
              total: 0,
              total_pages: 1,
              summary: { total: 0, manual_review: 0, paid: 0, pending: 0, expired: 0, cancelled: 0 },
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [makeOrder(801, { order_no: 'JM-MATCH-99', status: 'paid', kind: 'plan', provider: 'wallet' })],
            page,
            per_page: perPage,
            total: 420,
            total_pages: Math.max(1, Math.ceil(420 / perPage)),
            summary: { total: 420, manual_review: 0, paid: 420, pending: 0 },
          },
        });
      })
    );

    window.history.replaceState(
      null,
      '',
      '/admin/orders?page=2&pageSize=200&status=paid&kind=plan&provider=wallet&sort=amount_cents&direction=desc&created_from=2026-05-01T00:00:00.000Z&created_before=2026-05-02T00:00:00.000Z'
    );

    await renderOrders();

    // 提交一次合法关键词（会重置到第 1 页），随后翻回第 2 页模拟完整查询组合
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => setInputValue(searchInput, 'JM-MATCH-99'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    const nextPageBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')!;
    act(() => nextPageBtn.click());
    await flush();

    const beforeRefreshUrl = requestedUrls.at(-1)!;
    const beforeParams = new URL(beforeRefreshUrl, 'http://localhost').searchParams;
    expect(beforeParams.get('page')).toBe('2');
    expect(beforeParams.get('per_page')).toBe('200');
    expect(beforeParams.get('status')).toBe('paid');
    expect(beforeParams.get('kind')).toBe('plan');
    expect(beforeParams.get('provider')).toBe('wallet');
    expect(beforeParams.get('q')).toBe('JM-MATCH-99');
    expect(beforeParams.get('sort')).toBe('amount_cents');
    expect(beforeParams.get('direction')).toBe('desc');
    expect(beforeParams.get('created_from')).toBe('2026-05-01T00:00:00.000Z');
    expect(beforeParams.get('created_before')).toBe('2026-05-02T00:00:00.000Z');

    // 在搜索框输入未提交草稿后点击手动刷新：绝不代为提交草稿，且完整保留全部已生效查询条件
    act(() => setInputValue(searchInput, 'UNSUBMITTED-DRAFT'));
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!;
    act(() => refreshBtn.click());
    await flush();

    expect(requestedUrls.at(-1)).toBe(beforeRefreshUrl);
    expect(requestedUrls.at(-1)).not.toContain('UNSUBMITTED-DRAFT');
    expect(searchInput.value).toBe('UNSUBMITTED-DRAFT');

    // 服务端零匹配场景：四枚统计胶囊全显 0，停第 1 页且翻页按钮全部禁用
    forceZeroMatch = true;
    act(() => setInputValue(searchInput, 'ZERO-HIT-KEYWORD'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('0');
    expect(container.querySelector('[data-stat-key="manual_review"] .dwb-stat-value')?.textContent).toBe('0');
    expect(container.querySelector('[data-stat-key="paid"] .dwb-stat-value')?.textContent).toBe('0');
    expect(container.querySelector('[data-stat-key="pending"] .dwb-stat-value')?.textContent).toBe('0');
    expect(container.textContent).toContain('没有符合条件的订单记录');
    const navButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn'));
    expect(navButtons.length).toBe(4);
    expect(navButtons.every((b) => b.disabled)).toBe(true);
  });

  it('T10 (H1 & M3): hides service credit for zero-cent paid plan orders, fetches order detail to enforce remaining cap, blocks fully compensated orders, and handles detail fetch errors with retry', async () => {
    const partialOrder = makeOrder(901, {
      order_no: 'JM-PARTIAL-901',
      status: 'paid',
      kind: 'plan',
      amount_cents: 1000,
    });
    const exhaustedOrder = makeOrder(902, {
      order_no: 'JM-FULL-902',
      status: 'paid',
      kind: 'plan',
      amount_cents: 1000,
    });
    const zeroCentOrder = makeOrder(903, {
      order_no: 'JM-ZERO-903',
      status: 'paid',
      kind: 'plan',
      amount_cents: 0,
    });

    const requestedUrls: string[] = [];
    const compensatePosts: Array<Record<string, unknown>> = [];
    let failPartialDetailOnce = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        const url = String(rawUrl);
        requestedUrls.push(url);
        if (url === '/api/admin/orders/901/compensate' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
          compensatePosts.push(body);
          return Response.json({
            success: true,
            data: { operation_id: 501, order_id: 901, amount_cents: body.amount_cents },
          });
        }
        if (url === '/api/admin/orders/901') {
          if (failPartialDetailOnce) {
            failPartialDetailOnce = false;
            return Response.json(
              { success: false, error: 'detail temporarily unavailable' },
              { status: 500 }
            );
          }
          return Response.json({
            success: true,
            data: {
              order: {
                ...partialOrder,
                compensated_cents: 600,
                remaining_compensatable_cents: 400,
              },
            },
          });
        }
        if (url === '/api/admin/orders/902') {
          return Response.json({
            success: true,
            data: {
              order: {
                ...exhaustedOrder,
                compensated_cents: 1000,
                remaining_compensatable_cents: 0,
              },
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [partialOrder, exhaustedOrder, zeroCentOrder],
            page: 1,
            per_page: 50,
            total: 3,
            total_pages: 1,
            summary: { total: 3, manual_review: 0, paid: 3, pending: 0 },
          },
        });
      })
    );

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    await renderOrders();

    // M3: 0 分已支付套餐单绝不渲染「服务补偿」按钮
    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('服务补偿');
    expect(rows[1].textContent).toContain('服务补偿');
    expect(rows[2].textContent).toContain('JM-ZERO-903');
    expect(rows[2].textContent).not.toContain('服务补偿');

    // H1(c): 点击部分补偿单打开弹窗 -> 首次 GET /api/admin/orders/901 失败，阻断提交并展示重试按钮
    const partialCreditBtn = Array.from(rows[0].querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('服务补偿')
    )!;
    act(() => partialCreditBtn.click());
    await flush(30);

    expect(requestedUrls).toContain('/api/admin/orders/901');
    const errorBanner = document.body.querySelector('[data-testid="order-detail-error"]');
    expect(errorBanner).not.toBeNull();
    expect(document.body.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
      true
    );
    expect(document.body.querySelector('[data-testid="order-credit-cap"]')?.textContent).toContain(
      '—'
    );

    // 点击重试成功加载详情 -> 显示已累计补偿 ¥6.00 与剩余上限 ¥4.00
    const retryBtn = Array.from(errorBanner!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('重试')
    )!;
    act(() => retryBtn.click());
    await flush(30);

    // H1(a): 核对累计补偿、剩余上限以及输入校验（4.01 禁用，4.00 通过并提交）
    expect(
      document.body.querySelector('[data-testid="order-compensated-summary"]')?.textContent
    ).toContain('已累计补偿 ¥6.00');
    expect(
      document.body.querySelector('[data-testid="order-compensated-summary"]')?.textContent
    ).toContain('剩余可补偿上限 ¥4.00');
    expect(document.body.querySelector('[data-testid="order-credit-cap"]')?.textContent).toContain(
      '¥4.00'
    );

    const amountInput = document.body.querySelector<HTMLInputElement>(
      '.modal-body input[inputmode="decimal"]'
    )!;
    const reasonTextarea = document.body.querySelector<HTMLTextAreaElement>('.modal-body textarea')!;
    const submitBtn = () => document.body.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    act(() => {
      setInputValue(amountInput, '4.01');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        reasonTextarea,
        'Compensation within remaining cap'
      );
      reasonTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(submitBtn().disabled).toBe(true);

    act(() => setInputValue(amountInput, '4.00'));
    expect(submitBtn().disabled).toBe(false);

    // 先核对明细再正式提交
    act(() => submitBtn().click());
    await flush();
    expect(compensatePosts).toHaveLength(0);
    act(() => submitBtn().click());
    await flush(30);

    expect(compensatePosts).toHaveLength(1);
    expect(compensatePosts[0]).toMatchObject({
      amount_cents: 400,
      reason: 'Compensation within remaining cap',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: queryKeys.admin.orderDetail(901),
    });

    // H1(b): 已补偿满的订单（remaining=0）显示明确耗尽提示并禁用提交
    const exhaustedCreditBtn = Array.from(
      container.querySelectorAll('tbody tr')[1].querySelectorAll<HTMLButtonElement>('button')
    ).find((b) => b.textContent?.includes('服务补偿'))!;
    act(() => exhaustedCreditBtn.click());
    await flush(30);

    expect(requestedUrls).toContain('/api/admin/orders/902');
    expect(
      document.body.querySelector('[data-testid="order-compensation-exhausted"]')?.textContent
    ).toContain('已累计补偿满原单实付金额，无法继续补偿');
    expect(submitBtn().disabled).toBe(true);
    expect(
      document.body.querySelector<HTMLFieldSetElement>('.modal-body fieldset')?.disabled
    ).toBe(true);
  });

  it('T16: submits matching .xlsx export strictly by visible columnOrder without hidden/UI columns or draft search, supports history drawer, and hides export without exports permission', async () => {
    const ordersExportAdmin = {
      ...rootUser,
      id: 410,
      is_root: false,
      email: 'orders-export@example.test',
      admin_permissions: ['orders', 'exports'],
    };
    const ordersOnlyAdmin = {
      ...rootUser,
      id: 411,
      is_root: false,
      email: 'orders-only@example.test',
      admin_permissions: ['orders'],
    };

    // 预置视图偏好：隐藏 provider 与 plan，且把 amount 调至 user 之前
    const prefKey = buildTableViewStorageKey({
      userId: ordersExportAdmin.id,
      mode: 'admin',
      tableId: 'admin-orders',
    });
    localStorage.setItem(
      prefKey,
      JSON.stringify({
        hiddenColumnKeys: ['provider', 'plan'],
        columnOrder: ['select', 'order_no', 'amount', 'user', 'status', 'created', 'plan', 'provider', 'actions'],
        columnWidths: {},
        density: 'compact',
      })
    );

    client.setQueryData(queryKeys.me, { user: ordersExportAdmin });
    setSearchPrivacyUserId(ordersExportAdmin.id);

    const exportPosts: Array<Record<string, unknown>> = [];
    const historyGets: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        const url = String(rawUrl);
        if (url === '/api/admin/exports' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
          exportPosts.push(body);
          return Response.json(
            {
              success: true,
              data: {
                task_ref: 'admin_export_orders_1',
                export_id: 'exp-ord-1',
                accepted_at: '2026-05-01T12:00:00Z',
                row_count: 88,
                status: 'queued',
              },
            },
            { status: 202 }
          );
        }
        if (url.startsWith('/api/admin/exports?')) {
          historyGets.push(url);
          return Response.json({
            success: true,
            data: { items: [], page: 1, per_page: 20, total: 0, total_pages: 1 },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [makeOrder(11, { status: 'paid' }), makeOrder(12, { status: 'paid' })],
            page: 1,
            per_page: 50,
            total: 88,
            total_pages: 2,
            summary: { total: 88, manual_review: 0, paid: 88, pending: 0 },
          },
        });
      })
    );

    await renderOrders();

    // 应用状态筛选 + 提交关键词后，再输入未提交草稿 -> 导出仅携带已提交筛选与 appliedQ，绝不携带草稿
    const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="状态"]')!;
    act(() => statusTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '已支付')!
        .click()
    );
    await flush();

    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => setInputValue(searchInput, 'COMMITTED-ORD'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    // 输入未提交草稿，绝不进入导出请求
    act(() => setInputValue(searchInput, 'UNSUBMITTED-DRAFT-ORD'));
    await flush();

    const toolbarSplit = container.querySelector('[data-export-split="toolbar"]')!;
    expect(toolbarSplit).not.toBeNull();
    expect(toolbarSplit.textContent).toContain('匹配 88 条');

    // 主按钮直接提交 .xlsx，无列配置弹窗
    act(() => {
      toolbarSplit.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
    });
    await flush(30);

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(exportPosts).toHaveLength(1);
    expect(exportPosts[0]).toMatchObject({
      resource: 'admin_orders',
      scope_mode: 'matching',
      format: 'xlsx',
      filters: { status: 'paid', q: 'COMMITTED-ORD' },
      columns: ['order_no', 'amount_cents', 'user_email', 'status', 'created_at'],
      page: 1,
      per_page: 50,
      sort: 'created_at',
      direction: 'desc',
    });
    expect('selected_ids' in exportPosts[0]).toBe(false);
    expect(JSON.stringify(exportPosts[0])).not.toContain('UNSUBMITTED-DRAFT-ORD');

    // 下拉菜单可打开导出记录抽屉（按 admin_orders 过滤）
    act(() => {
      toolbarSplit.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!.click();
    });
    act(() => {
      document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!.click();
    });
    await flush(30);
    expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();
    expect(historyGets.some((u) => u.includes('resource=admin_orders'))).toBe(true);
    act(() => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭抽屉"]')?.click();
    });
    await flush();

    // 切换为仅持有 orders 权限、无 exports 权限的管理员 -> 工具栏与底部 Dock 均不渲染导出按钮
    act(() => {
      client.setQueryData(queryKeys.me, { user: ordersOnlyAdmin });
    });
    await flush();

    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();
    const cb = container.querySelector<HTMLInputElement>('input[aria-label="勾选 JM-ORD-11"]')!;
    act(() => cb.click());
    expect(container.querySelector('.bulk-dock')).not.toBeNull();
    expect(container.querySelector('[data-export-split="dock"]')).toBeNull();
  });

  it('T16: exports selected rows with page/sort context from BulkActionDock and disables export on zero-match and Q7 pause', async () => {
    const exportPosts: Array<Record<string, unknown>> = [];
    let zeroMatch = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        const url = String(rawUrl);
        if (url === '/api/admin/exports' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
          exportPosts.push(body);
          return Response.json(
            {
              success: true,
              data: {
                task_ref: 'admin_export_orders_sel',
                export_id: 'exp-ord-sel',
                accepted_at: '2026-05-01T12:00:00Z',
                row_count: 2,
                status: 'queued',
              },
            },
            { status: 202 }
          );
        }
        const parsed = new URL(url, 'http://localhost');
        const page = Number(parsed.searchParams.get('page') || '1');
        const perPage = Number(parsed.searchParams.get('per_page') || '50');
        if (zeroMatch) {
          return Response.json({
            success: true,
            data: {
              items: [],
              page: 1,
              per_page: perPage,
              total: 0,
              total_pages: 1,
              summary: { total: 0, manual_review: 0, paid: 0, pending: 0 },
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [
              makeOrder(201, { order_no: 'JM-P2-201' }),
              makeOrder(202, { order_no: 'JM-P2-202' }),
              makeOrder(203, { order_no: 'JM-P2-203' }),
            ],
            page,
            per_page: perPage,
            total: 120,
            total_pages: 3,
            summary: { total: 120, manual_review: 0, paid: 120, pending: 0 },
          },
        });
      })
    );

    window.history.replaceState(null, '', '/admin/orders?page=2&pageSize=50&sort=amount_cents&direction=asc');
    await renderOrders();

    // 勾选本页第 1、3 条并在 BulkActionDock 点击导出所选（.csv）
    act(() => {
      container.querySelector<HTMLInputElement>('input[aria-label="勾选 JM-P2-201"]')!.click();
      container.querySelector<HTMLInputElement>('input[aria-label="勾选 JM-P2-203"]')!.click();
    });

    const dockSplit = container.querySelector('[data-export-split="dock"]')!;
    expect(dockSplit).not.toBeNull();
    act(() => {
      dockSplit.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!.click();
    });
    act(() => {
      document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!.click();
    });
    await flush(30);

    expect(exportPosts).toHaveLength(1);
    expect(exportPosts[0]).toMatchObject({
      resource: 'admin_orders',
      scope_mode: 'selected',
      format: 'csv',
      selected_ids: ['201', '203'],
      page: 2,
      per_page: 50,
      sort: 'amount_cents',
      direction: 'asc',
      columns: ['order_no', 'user_email', 'plan_name', 'amount_cents', 'status', 'provider', 'created_at'],
    });

    // 零匹配时工具栏主导出按钮禁用，不发送导出请求
    zeroMatch = true;
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!;
    act(() => refreshBtn.click());
    await flush();

    const zeroPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(zeroPrimary.disabled).toBe(true);
    act(() => zeroPrimary.click());
    await flush();
    expect(exportPosts).toHaveLength(1);

    // Q7 暂停态（URL 带 has_q=1 但私密槽缺词）-> 工具栏导出按钮强制禁用
    zeroMatch = false;
    act(() => root.unmount());
    client.clear();
    client.setQueryData(queryKeys.me, { user: rootUser });
    window.history.replaceState(null, '', '/admin/orders?has_q=1');
    root = createRoot(container);
    await renderOrders();

    const pausedPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(pausedPrimary.disabled).toBe(true);
  });
});
