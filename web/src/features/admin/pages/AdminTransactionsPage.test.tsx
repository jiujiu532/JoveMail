import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTableViewStorageKey } from '../../../hooks/useTableViewPreferences';
import { queryKeys } from '../../../lib/queryKeys';
import { clearPrivateSearchSlotsForUser, setSearchPrivacyUserId } from '../../../lib/searchPrivacy';
import { useAppStore } from '../../../store';
import {
  AdminTransactionsPage,
  type AdminTransactionDetailResponse,
  type AdminTransactionItem,
} from './AdminTransactionsPage';

function makeTx(id: number, overrides: Partial<AdminTransactionItem> = {}): AdminTransactionItem {
  return {
    id,
    user_id: 200 + id,
    user_email: `member${id}@example.test`,
    reason: 'delivery',
    delta_cents: -500,
    delta_calls: 0,
    ref_id: `deliv-ref-${id}`,
    operation_id: 80 + id,
    order_id: null,
    order_no: '',
    actor_id: null,
    actor_email: '',
    note: '',
    created_at: '2026-05-01T10:00:00.000Z',
    operation_status: 'pending',
    can_verify: true,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flush(ms = 12) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('AdminTransactionsPage (A16 wallet transactions & Root delivery verification)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  const rootUser = {
    id: 1,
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

  const txOnlyAdmin = {
    ...rootUser,
    id: 42,
    is_root: false,
    email: 'tx-auditor@example.test',
    admin_permissions: ['transactions'],
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(rootUser.id);
    window.history.replaceState(null, '', '/admin/billing/transactions');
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

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminTransactionsPage />
        </QueryClientProvider>
      );
    });
    await flush();
  }

  it('renders T05 workbench with zero write buttons, 50/200/500 pagination, money-only reason options, filtered net change summary (never balance), and cash/calls separation', async () => {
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
              makeTx(1, {
                reason: 'exchange',
                delta_cents: -150,
                delta_calls: 200,
                operation_status: 'delivered',
                can_verify: false,
              }),
              makeTx(2, {
                reason: 'topup',
                delta_cents: 1000,
                delta_calls: 0,
                operation_status: 'delivered',
                can_verify: false,
              }),
            ],
            page,
            per_page: perPage,
            total: 120,
            total_pages: Math.max(1, Math.ceil(120 / perPage)),
            summary: {
              total: 120,
              inflow_cents: 50000,
              outflow_cents: 12000,
              net_cents: 38000,
              inflow_count: 45,
              outflow_count: 75,
            },
          },
        });
      })
    );

    await renderPage();

    // 工具栏无任何写按钮（无交付结算、无人工调账、无支付配置），右侧仅放只读快照导出分体按钮
    const toolbar = container.querySelector('[data-workbench-toolbar="true"]')!;
    const toolbarRight = toolbar.querySelector('.dwb-toolbar-right');
    expect(toolbarRight?.querySelector('[data-export-split="toolbar"]')).not.toBeNull();
    expect(toolbar.textContent).not.toContain('交付结算');
    expect(toolbar.textContent).not.toContain('调账');
    expect(toolbar.textContent).not.toContain('支付配置');

    // 默认分页 50，切页容量为 [50, 200, 500]
    expect(requestedUrls[0]).toContain('page=1');
    expect(requestedUrls[0]).toContain('per_page=50');
    const pageSizeTrigger = container.querySelector<HTMLButtonElement>(
      '.pagination-page-size-select .select-dropdown-trigger'
    )!;
    act(() => pageSizeTrigger.click());
    const sizeOptions = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option')
    ).map((b) => b.textContent?.trim());
    expect(sizeOptions).toEqual(['50', '200', '500']);
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '200')!
        .click()
    );
    await flush();
    expect(requestedUrls.at(-1)).toContain('per_page=200');

    // 只读汇总胶囊展示全集统计，标明「筛选净变动」（绝不称作当前余额）
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('120');
    expect(container.querySelector('[data-stat-key="inflow"] .dwb-stat-value')?.textContent).toContain('¥500.00');
    expect(container.querySelector('[data-stat-key="inflow"] .dwb-stat-value')?.textContent).toContain('45');
    expect(container.querySelector('[data-stat-key="outflow"] .dwb-stat-value')?.textContent).toContain('¥120.00');
    expect(container.querySelector('[data-stat-key="outflow"] .dwb-stat-value')?.textContent).toContain('75');
    const netPill = container.querySelector('[data-stat-key="net"]')!;
    expect(netPill.textContent).toContain('筛选净变动');
    expect(netPill.textContent).not.toContain('当前余额');
    expect(netPill.querySelector('.dwb-stat-value')?.textContent).toBe('+¥380.00');

    // 混合兑换行：货币变动 −¥1.50 与调用次数 +200 次调用分列标注，绝不混算
    expect(container.querySelector('[data-tx-money-delta="-150"]')?.textContent).toBe('−¥1.50');
    expect(container.querySelector('[data-tx-calls-delta="200"]')?.textContent).toBe('+200 次调用');

    // 变动类型下拉严禁包含 order_paid 或 api_call
    const reasonTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="变动类型"]')!;
    act(() => reasonTrigger.click());
    const reasonLabels = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option')
    ).map((b) => b.textContent?.trim());
    expect(reasonLabels).not.toContain('order_paid');
    expect(reasonLabels).not.toContain('api_call');
    expect(reasonLabels).not.toContain('调用扣次');
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '手动兑换')!
        .click()
    );
    await flush();
    expect(requestedUrls.at(-1)).toContain('reason=exchange');

    // 方向下拉与 IME 安全搜索（URL 不泄露明文，只带 has_q=1）
    const flowTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="资金方向"]')!;
    act(() => flowTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '仅支出')!
        .click()
    );
    await flush();
    expect(requestedUrls.at(-1)).toContain('flow=out');

    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => setInputValue(searchInput, 'deliv-ref-1'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('deliv-ref-1');
    expect(requestedUrls.at(-1)).toContain('q=deliv-ref-1');
  });

  it('renders explicit dash (never 0) and disables pagination on fetch error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: false, error: 'DB unavailable' }, { status: 500 }))
    );

    await renderPage();

    const statValues = Array.from(container.querySelectorAll('.dwb-stat-value')).map((el) => el.textContent);
    expect(statValues).toEqual(['—', '—', '—', '—']);
    expect(container.querySelector('[data-stats-unavailable="true"]')?.textContent).toContain('流水统计不可用');
    const navButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn'));
    expect(navButtons.every((b) => b.disabled)).toBe(true);
  });

  it('T10.1: blocks transactions-only admin from seeing verify flow or jumping to orders without orders permission', async () => {
    client.setQueryData(queryKeys.me, { user: txOnlyAdmin });
    setSearchPrivacyUserId(txOnlyAdmin.id);

    const row = makeTx(10, { can_verify: true, order_id: 901, order_no: 'JM-ORD-901' });
    const detail: AdminTransactionDetailResponse = {
      transaction: row,
      operation: {
        id: 90,
        user_id: row.user_id,
        kind: 'delivery',
        status: 'pending',
        ref: row.ref_id,
        cents: -500,
        refunded_cents: 0,
        partial: true,
        created_at: row.created_at,
        updated_at: row.created_at,
      },
      settlement: null,
      linked_order: {
        id: 901,
        order_no: 'JM-ORD-901',
        kind: 'plan',
        status: 'paid',
        amount_cents: 990,
      },
      // L3 防御深度验证：即便载荷意外带 can_verify: true，前端 isSiteRoot 仍必须彻底隐藏核实标记与核实表单
      can_verify: true,
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        if (String(rawUrl).includes('/api/admin/transactions/10')) {
          return Response.json({ success: true, data: detail });
        }
        return Response.json({
          success: true,
          data: {
            items: [row],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: {
              total: 1,
              inflow_cents: 0,
              outflow_cents: 500,
              net_cents: -500,
              inflow_count: 0,
              outflow_count: 1,
            },
          },
        });
      })
    );

    await renderPage();

    // 列表行绝不显示可核实标记
    expect(container.querySelector('[data-tx-verifiable="true"]')).toBeNull();

    // 打开详情抽屉
    act(() => container.querySelector<HTMLButtonElement>('[data-tx-detail-btn="10"]')!.click());
    await flush();

    const body = document.body.querySelector('[data-testid="tx-detail-body"]')!;
    expect(body.textContent).toContain('JM-ORD-901');
    // 无 orders 权限不展示跳转订单按钮
    expect(document.body.querySelector('[data-testid="tx-open-order-btn"]')).toBeNull();
    // 非 Root 绝不展示核实交付表单
    expect(document.body.querySelector('[data-testid="tx-verify-section"]')).toBeNull();
  });

  it('T10.1: lets Root verify an unsettled debit with read-only locked target, live refund delta, required reason, double-confirm modal, and handles 409 conflict + hides verify on refund/settled rows', async () => {
    const debitRow = makeTx(15, {
      user_id: 215,
      user_email: 'buyer@example.test',
      delta_cents: -500,
      operation_id: 88,
      operation_status: 'pending',
      can_verify: true,
    });
    const refundRow = makeTx(16, {
      user_id: 215,
      user_email: 'buyer@example.test',
      reason: 'refund',
      delta_cents: 300,
      operation_id: 88,
      operation_status: 'settled',
      can_verify: false,
    });

    let settled = false;
    let simulateConflictOnce = false;
    const settleCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        const url = String(rawUrl);
        if (url.includes('/api/admin/wallet-operations/88/settle') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          settleCalls.push({ url, body });
          if (simulateConflictOnce) {
            simulateConflictOnce = false;
            return Response.json(
              { success: false, error: 'operation already settled', code: 'CONFLICT' },
              { status: 409 }
            );
          }
          settled = true;
          return Response.json({
            success: true,
            data: {
              settled: true,
              idempotent: false,
              operation_id: 88,
              original_ledger_id: 15,
              status: 'settled',
              due_cents: body.due_cents,
              refund_cents: 500 - body.due_cents,
              refund_ledger_id: 16,
              settled_at: '2026-05-01T12:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/admin/transactions/15')) {
          const detail: AdminTransactionDetailResponse = {
            transaction: { ...debitRow, can_verify: !settled, operation_status: settled ? 'settled' : 'pending' },
            operation: {
              id: 88,
              user_id: 215,
              kind: 'delivery',
              status: settled ? 'settled' : 'pending',
              ref: 'deliv-ref-15',
              cents: -500,
              refunded_cents: settled ? 300 : 0,
              partial: true,
              created_at: debitRow.created_at,
              updated_at: debitRow.created_at,
            },
            settlement: settled
              ? {
                  operation_id: 88,
                  original_ledger_id: 15,
                  due_cents: 200,
                  refund_cents: 300,
                  refund_ledger_id: 16,
                  actor_id: 1,
                  actor_email: 'root@example.test',
                  actor_kind: 'root',
                  reason: 'Partial delivery verified',
                  settled_at: '2026-05-01T12:00:00.000Z',
                }
              : null,
            linked_order: {
              id: 700,
              order_no: 'JM-ORD-700',
              kind: 'plan',
              status: 'paid',
              amount_cents: 500,
            },
            can_verify: !settled,
          };
          return Response.json({ success: true, data: detail });
        }
        if (url.includes('/api/admin/transactions/16')) {
          const detail: AdminTransactionDetailResponse = {
            transaction: refundRow,
            operation: {
              id: 88,
              user_id: 215,
              kind: 'delivery',
              status: 'settled',
              ref: 'deliv-ref-15',
              cents: -500,
              refunded_cents: 300,
              partial: true,
              created_at: debitRow.created_at,
              updated_at: debitRow.created_at,
            },
            settlement: null,
            linked_order: null,
            can_verify: false,
          };
          return Response.json({ success: true, data: detail });
        }
        return Response.json({
          success: true,
          data: {
            items: [
              { ...debitRow, can_verify: !settled, operation_status: settled ? 'settled' : 'pending' },
              refundRow,
            ],
            page: 1,
            per_page: 50,
            total: 2,
            total_pages: 1,
            summary: {
              total: 2,
              inflow_cents: 300,
              outflow_cents: 500,
              net_cents: -200,
              inflow_count: 1,
              outflow_count: 1,
            },
          },
        });
      })
    );

    await renderPage();

    // 1. 退款行（can_verify=false）：即使 Root 也绝不展示核实交付表单
    act(() => container.querySelector<HTMLButtonElement>('[data-tx-detail-btn="16"]')!.click());
    await flush();
    expect(document.body.querySelector('[data-testid="tx-verify-section"]')).toBeNull();
    act(() => document.body.querySelector<HTMLButtonElement>('.tx-detail-header .modal-close-btn')!.click());
    await flush();

    // 2. 原扣款行（can_verify=true）：Root 可见关联订单跳转、只读锁定对象、实时差额计算与必填原因
    act(() => container.querySelector<HTMLButtonElement>('[data-tx-detail-btn="15"]')!.click());
    await flush();

    expect(document.body.querySelector('[data-testid="tx-open-order-btn"]')).not.toBeNull();
    const readonlyBox = document.body.querySelector('[data-testid="tx-verify-readonly"]')!;
    expect(readonlyBox.querySelectorAll('input')).toHaveLength(0);
    expect(readonlyBox.textContent).toContain('buyer@example.test');
    expect(readonlyBox.textContent).toContain('#88');
    expect(readonlyBox.textContent).toContain('#15');
    expect(readonlyBox.textContent).toContain('¥5.00');

    const dueInput = document.body.querySelector<HTMLInputElement>('input[aria-label="最终应收（元）"]')!;
    const reasonInput = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="核实原因"]')!;
    const reviewBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="tx-verify-review-btn"]')!;

    // 初始必填校验阻止提交
    expect(reviewBtn.disabled).toBe(true);

    // 输入全额 5.00 -> 实时提示「全额交付，无退款」
    act(() => setInputValue(dueInput, '5.00'));
    expect(document.body.querySelector('[data-testid="tx-verify-refund-preview"]')?.textContent).toContain('全额交付，无退款');

    // 改为 2.00 -> 实时提示退回差额 ¥3.00；缺少原因仍禁用
    act(() => setInputValue(dueInput, '2.00'));
    expect(document.body.querySelector('[data-testid="tx-verify-refund-preview"]')?.textContent).toContain('¥3.00');
    expect(reviewBtn.disabled).toBe(true);

    // 超出 240 UTF-8 字节禁用
    act(() => setInputValue(reasonInput, '核'.repeat(81)));
    expect(reviewBtn.disabled).toBe(true);

    // 填入合法原因后点击核实交付 -> 先弹二次确认框，绝不直接发 POST
    act(() => setInputValue(reasonInput, '  Partial delivery verified  '));
    expect(reviewBtn.disabled).toBe(false);
    act(() => reviewBtn.click());
    await flush();

    expect(settleCalls).toHaveLength(0);
    const confirmSummary = document.body.querySelector('[data-testid="tx-verify-confirm-summary"]')!;
    expect(confirmSummary.textContent).toContain('#88');
    expect(confirmSummary.textContent).toContain('#15');
    expect(confirmSummary.textContent).toContain('¥5.00');
    expect(confirmSummary.textContent).toContain('¥2.00');
    expect(confirmSummary.textContent).toContain('¥3.00');
    expect(confirmSummary.textContent).toContain('Partial delivery verified');

    // 3. 模拟 409 冲突：关闭确认窗并展示明确冲突提示
    simulateConflictOnce = true;
    const confirmSubmitBtn = () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '确认提交核实结算'
      )!;
    act(() => confirmSubmitBtn().click());
    await flush(30);
    expect(settleCalls).toHaveLength(1);
    expect(document.body.querySelector('[data-testid="tx-verify-feedback"]')?.textContent).toContain('核实未受理');

    // 4. 再次提交成功：携带 original_ledger_id、刷新详情后隐藏核实表单并展示不可变结算凭据
    act(() => reviewBtn.click());
    await flush();
    act(() => confirmSubmitBtn().click());
    await flush(40);

    expect(settleCalls).toHaveLength(2);
    expect(settleCalls[1].body).toEqual({
      user_id: 215,
      original_ledger_id: 15,
      due_cents: 200,
      reason: 'Partial delivery verified',
    });
    expect(document.body.querySelector('[data-testid="tx-verify-section"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="tx-settlement-evidence"]')?.textContent).toContain('Partial delivery verified');
  });

  it('enforces full-or-zero validation when operation.partial is false', async () => {
    const debitRow = makeTx(21, { delta_cents: -400, operation_id: 99, can_verify: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        if (String(rawUrl).includes('/api/admin/transactions/21')) {
          return Response.json({
            success: true,
            data: {
              transaction: debitRow,
              operation: {
                id: 99,
                user_id: debitRow.user_id,
                kind: 'delivery',
                status: 'pending',
                ref: debitRow.ref_id,
                cents: -400,
                refunded_cents: 0,
                partial: false,
                created_at: debitRow.created_at,
                updated_at: debitRow.created_at,
              },
              settlement: null,
              linked_order: null,
              can_verify: true,
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [debitRow],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: {
              total: 1,
              inflow_cents: 0,
              outflow_cents: 400,
              net_cents: -400,
              inflow_count: 0,
              outflow_count: 1,
            },
          },
        });
      })
    );

    await renderPage();
    act(() => container.querySelector<HTMLButtonElement>('[data-tx-detail-btn="21"]')!.click());
    await flush();

    const dueInput = document.body.querySelector<HTMLInputElement>('input[aria-label="最终应收（元）"]')!;
    const reasonInput = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="核实原因"]')!;
    const reviewBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="tx-verify-review-btn"]')!;

    act(() => {
      setInputValue(dueInput, '1.50');
      setInputValue(reasonInput, 'Non-partial check');
    });
    expect(document.body.textContent).toContain('不支持部分交付');
    expect(reviewBtn.disabled).toBe(true);

    act(() => setInputValue(dueInput, '0'));
    expect(reviewBtn.disabled).toBe(false);
    expect(document.body.querySelector('[data-testid="tx-verify-refund-preview"]')?.textContent).toContain('¥4.00');
  });

  it('T10 (L1): prevents synchronous double-submit on confirm click and refreshes detail + warns on uncertain 5xx settlement errors', async () => {
    const debitRow = makeTx(31, {
      user_id: 231,
      user_email: 'double@example.test',
      delta_cents: -600,
      operation_id: 131,
      operation_status: 'pending',
      can_verify: true,
    });

    let detailFetches = 0;
    let settleRequests = 0;
    let resolveSettle!: (res: Response) => void;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        const url = String(rawUrl);
        if (url.includes('/api/admin/wallet-operations/131/settle') && init?.method === 'POST') {
          settleRequests += 1;
          return new Promise<Response>((resolve) => {
            resolveSettle = resolve;
          });
        }
        if (url.includes('/api/admin/transactions/31')) {
          detailFetches += 1;
          return Response.json({
            success: true,
            data: {
              transaction: debitRow,
              operation: {
                id: 131,
                user_id: 231,
                kind: 'delivery',
                status: 'pending',
                ref: debitRow.ref_id,
                cents: -600,
                refunded_cents: 0,
                partial: true,
                created_at: debitRow.created_at,
                updated_at: debitRow.created_at,
              },
              settlement: null,
              linked_order: null,
              can_verify: true,
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [debitRow],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: {
              total: 1,
              inflow_cents: 0,
              outflow_cents: 600,
              net_cents: -600,
              inflow_count: 0,
              outflow_count: 1,
            },
          },
        });
      })
    );

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    await renderPage();

    act(() => container.querySelector<HTMLButtonElement>('[data-tx-detail-btn="31"]')!.click());
    await flush();
    expect(detailFetches).toBe(1);

    const dueInput = document.body.querySelector<HTMLInputElement>('input[aria-label="最终应收（元）"]')!;
    const reasonInput = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="核实原因"]')!;
    const reviewBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="tx-verify-review-btn"]')!;

    act(() => {
      setInputValue(dueInput, '2.00');
      setInputValue(reasonInput, 'Verify double click and 5xx recovery');
    });
    act(() => reviewBtn.click());
    await flush();

    // 同一渲染周期连续同步点击两次确认提交 -> 仅发送 1 次 POST
    const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '确认提交核实结算'
    )!;
    await act(async () => {
      confirmBtn.click();
      confirmBtn.click();
    });
    await flush();
    expect(settleRequests).toBe(1);

    // 服务端返回 502（结果未明）-> 主动失效刷新详情与列表，并提示先核对当前结算状态再决定是否重试
    await act(async () => {
      resolveSettle(
        Response.json({ success: false, error: 'Bad Gateway' }, { status: 502 })
      );
    });
    await flush(30);

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.admin.transactionsRoot });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.admin.transactionDetail(31) });
    expect(detailFetches).toBeGreaterThanOrEqual(2);
    const feedback = document.body.querySelector('[data-testid="tx-verify-feedback"]')?.textContent || '';
    expect(feedback).toContain('核实结算结果待确认');
    expect(feedback).toContain('核对当前结算状态');
  });

  it('T16: submits matching .xlsx export by visible columnOrder excluding hidden/UI columns & draft search, opens history drawer, and hides export without exports permission', async () => {
    const txExportAdmin = {
      ...rootUser,
      id: 501,
      is_root: false,
      email: 'tx-export@example.test',
      admin_permissions: ['transactions', 'exports'],
    };

    const prefKey = buildTableViewStorageKey({
      userId: txExportAdmin.id,
      mode: 'admin',
      tableId: 'admin-transactions',
    });
    localStorage.setItem(
      prefKey,
      JSON.stringify({
        hiddenColumnKeys: ['actor', 'operation'],
        columnOrder: ['select', 'id', 'delta_cents', 'user', 'reason', 'ref', 'created', 'actor', 'operation', 'actions'],
        columnWidths: {},
        density: 'compact',
      })
    );

    client.setQueryData(queryKeys.me, { user: txExportAdmin });
    setSearchPrivacyUserId(txExportAdmin.id);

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
                task_ref: 'admin_export_tx_1',
                export_id: 'exp-tx-1',
                accepted_at: '2026-05-01T12:00:00Z',
                row_count: 64,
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
            items: [makeTx(101), makeTx(102)],
            page: 1,
            per_page: 50,
            total: 64,
            total_pages: 2,
            summary: {
              total: 64,
              inflow_cents: 2000,
              outflow_cents: 8000,
              net_cents: -6000,
              inflow_count: 10,
              outflow_count: 54,
            },
          },
        });
      })
    );

    await renderPage();

    // 选择方向=仅支出，提交关键词后，再输入未提交草稿
    const flowTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="资金方向"]')!;
    act(() => flowTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '仅支出')!
        .click()
    );
    await flush();

    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => setInputValue(searchInput, 'APPLIED-TX-KEY'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    act(() => setInputValue(searchInput, 'DRAFT-TX-SHOULD-NOT-SEND'));
    await flush();

    const toolbarSplit = container.querySelector('[data-export-split="toolbar"]')!;
    expect(toolbarSplit).not.toBeNull();
    expect(toolbarSplit.textContent).toContain('匹配 64 条');

    act(() => {
      toolbarSplit.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
    });
    await flush(30);

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(exportPosts).toHaveLength(1);
    expect(exportPosts[0]).toMatchObject({
      resource: 'admin_transactions',
      scope_mode: 'matching',
      format: 'xlsx',
      filters: { flow: 'out', q: 'APPLIED-TX-KEY' },
      columns: ['id', 'delta_cents', 'user_email', 'reason', 'ref_id', 'created_at'],
      page: 1,
      per_page: 50,
      sort: 'created_at',
      direction: 'desc',
    });
    expect('selected_ids' in exportPosts[0]).toBe(false);
    expect(JSON.stringify(exportPosts[0])).not.toContain('DRAFT-TX-SHOULD-NOT-SEND');

    // 打开导出记录抽屉（按 admin_transactions 过滤）
    act(() => {
      toolbarSplit.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!.click();
    });
    act(() => {
      document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!.click();
    });
    await flush(30);
    expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();
    expect(historyGets.some((u) => u.includes('resource=admin_transactions'))).toBe(true);
    act(() => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭抽屉"]')?.click();
    });
    await flush();

    // 切换为仅持有 transactions 权限、无 exports 的管理员 -> 工具栏与底部 Dock 均无导出按钮
    act(() => {
      client.setQueryData(queryKeys.me, { user: txOnlyAdmin });
    });
    await flush();

    expect(container.querySelector('.dwb-toolbar-right')).toBeNull();
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();
    act(() => {
      container.querySelector<HTMLInputElement>('input[aria-label="勾选 #101"]')!.click();
    });
    expect(container.querySelector('.bulk-dock')).not.toBeNull();
    expect(container.querySelector('[data-export-split="dock"]')).toBeNull();
  });

  it('T16: supports row multi-selection, BulkActionDock selected export with query meta, member-change clear, zero-match disable, and Q7 pause disable', async () => {
    const toastInfoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '');
    const exportPosts: Array<Record<string, unknown>> = [];
    let currentItems = [makeTx(301), makeTx(302), makeTx(303)];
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
                task_ref: 'admin_export_tx_sel',
                export_id: 'exp-tx-sel',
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
              summary: {
                total: 0,
                inflow_cents: 0,
                outflow_cents: 0,
                net_cents: 0,
                inflow_count: 0,
                outflow_count: 0,
              },
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: currentItems,
            page,
            per_page: perPage,
            total: 90,
            total_pages: 2,
            summary: {
              total: 90,
              inflow_cents: 4000,
              outflow_cents: 9000,
              net_cents: -5000,
              inflow_count: 20,
              outflow_count: 70,
            },
          },
        });
      })
    );

    window.history.replaceState(
      null,
      '',
      '/admin/billing/transactions?page=2&pageSize=50&sort=delta_cents&direction=asc'
    );
    await renderPage();

    // 勾选 #301 和 #303 后，BulkActionDock 渲染导出所选并携带准确分页排序上下文
    act(() => {
      container.querySelector<HTMLInputElement>('input[aria-label="勾选 #301"]')!.click();
      container.querySelector<HTMLInputElement>('input[aria-label="勾选 #303"]')!.click();
    });

    const dock = container.querySelector('.bulk-dock')!;
    expect(dock).not.toBeNull();
    expect(dock.textContent).toContain('2');
    const dockSplit = dock.querySelector('[data-export-split="dock"]')!;
    expect(dockSplit).not.toBeNull();

    act(() => {
      dockSplit.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
    });
    await flush(30);

    expect(exportPosts).toHaveLength(1);
    expect(exportPosts[0]).toMatchObject({
      resource: 'admin_transactions',
      scope_mode: 'selected',
      format: 'xlsx',
      selected_ids: ['301', '303'],
      page: 2,
      per_page: 50,
      sort: 'delta_cents',
      direction: 'asc',
      columns: ['id', 'user_email', 'reason', 'delta_cents', 'operation_id', 'ref_id', 'actor_email', 'created_at'],
    });

    // 同页刷新成员变更（#302 -> #304）-> 自动清空勾选并收起 Dock，弹出提示
    currentItems = [makeTx(301), makeTx(304), makeTx(303)];
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!;
    act(() => refreshBtn.click());
    await flush();
    expect(container.querySelector('.bulk-dock')).toBeNull();
    expect(toastInfoSpy).toHaveBeenCalledTimes(1);

    // 零匹配态：工具栏导出按钮禁用且点击不提交
    zeroMatch = true;
    act(() => refreshBtn.click());
    await flush();

    const zeroPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(zeroPrimary.disabled).toBe(true);
    act(() => zeroPrimary.click());
    await flush();
    expect(exportPosts).toHaveLength(1);

    // Q7 暂停态（?has_q=1 缺词）：复选框与导出按钮均强制禁用
    zeroMatch = false;
    act(() => root.unmount());
    client.clear();
    client.setQueryData(queryKeys.me, { user: rootUser });
    window.history.replaceState(null, '', '/admin/billing/transactions?has_q=1');
    root = createRoot(container);
    await renderPage();

    const pausedPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(pausedPrimary.disabled).toBe(true);
    const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('table input[type="checkbox"]'));
    expect(checkboxes.length).toBeGreaterThan(1);
    expect(checkboxes.every((cb) => cb.disabled)).toBe(true);
  });
});
