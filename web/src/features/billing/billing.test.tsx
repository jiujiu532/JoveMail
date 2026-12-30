import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_VERSION_MISMATCH_CODE, resetConsoleContractMismatch } from '../../api';
import { useAppStore } from '../../store';
import { queryKeys } from '../../lib/queryKeys';
import { BillingPage } from '../../pages/BillingPage';
import { PricingPage } from '../../pages/PricingPage';
import { AdminOrdersPage } from '../admin/pages/AdminOrdersPage';
import { AdminPlansPage } from '../admin/pages/AdminPlansPage';
import { ApiKeysFeature } from '../api-keys';
import { apiKeyMailboxStatsQueryKey, apiKeysQueryKey } from '../api-keys/queries';
import { keyDraft, keyPolicy } from '../api-keys/keyPolicy';
import {
  parseCents,
  wholeNumber,
  yuan,
  type BillingPlan,
  type BillingTimelineItem,
  type BillingTimelinePage,
  type BillingTimelineSummary
} from './contracts';
import { effectiveTier, reducedBenefits } from './planBenefits';

const user = {
  id: 7, role: 'admin' as const, is_root: true, enabled: true, nickname: 'test', email: 'test@example.test',
  daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0, public_mailbox_created: 0,
  public_mailbox_today: 0, private_mailbox_created: 0, created_at: '2026-01-01T00:00:00Z'
};
const plan: BillingPlan = {
  id: 3, code: 'plus', name: 'Plus', tier: 1, domain_free_monthly: 4, rental_discount_bps: 200,
  sort_order: 0, is_active: true, duration_days: 30, price_monthly_cents: 995, price_quarterly_cents: 0,
  price_yearly_cents: 10888, quota_json: JSON.stringify({ domain_mailbox_daily: 50 })
};
const higher = { ...plan, id: 4, code: 'pro', name: 'Pro', tier: 2, domain_free_monthly: 0, rental_discount_bps: 0 };
const order = {
  id: 47, order_no: 'JM-test47', user_id: 7, kind: 'plan', plan_id: 3, plan_name: 'Plus', duration: 'monthly',
  amount_cents: 995, provider: 'manual', created_at: user.created_at, expire_at: '2099-01-01T00:00:00Z', status: 'pending'
};
const page = <T,>(items: T[]) => ({ items, total: items.length, page: 1, per_page: 10, total_pages: 1 });
const timelinePage = (
  items: BillingTimelineItem[],
  summary: Partial<BillingTimelineSummary> = {}
): BillingTimelinePage => ({
  ...page(items),
  summary: {
    total: items.length,
    pending_action: items.filter(item => item.status === 'pending' || item.status === 'manual_review').length,
    credit_count: items.filter(item => item.delta_cents > 0 || item.delta_calls > 0).length,
    debit_count: items.filter(item => item.delta_cents < 0 || item.delta_calls < 0).length,
    api_calls_total: items.reduce((acc, item) => acc + (item.call_count || 0), 0),
    ...summary
  }
});
const pendingManualOrderItem: BillingTimelineItem = {
  id: 'order:47',
  record_type: 'order',
  category: 'orders',
  reason: 'plan_order',
  status: 'pending',
  amount_cents: 995,
  delta_cents: 0,
  delta_calls: 0,
  call_count: 0,
  order_id: 47,
  order_no: 'JM-test47',
  order_kind: 'plan',
  plan_id: 3,
  plan_name: 'Plus',
  duration: 'monthly',
  provider: 'manual',
  expire_at: '2099-01-01T00:00:00Z',
  created_at: user.created_at
};
const autoExchangeItem: BillingTimelineItem = {
  id: 'ledger:1',
  record_type: 'ledger',
  category: 'wallet',
  reason: 'auto_exchange',
  status: 'completed',
  amount_cents: 0,
  delta_cents: -150,
  delta_calls: 200,
  call_count: 0,
  api_key_id: 2,
  api_key_name: 'Scheduler',
  ref_id: 'exchange-1',
  created_at: user.created_at
};
const externalPaidPlanItem: BillingTimelineItem = {
  id: 'order:52',
  record_type: 'order',
  category: 'orders',
  reason: 'plan_order',
  status: 'paid',
  amount_cents: 1900,
  delta_cents: 0,
  delta_calls: 0,
  call_count: 0,
  order_id: 52,
  order_no: 'JM-epay52',
  order_kind: 'plan',
  plan_id: 4,
  plan_name: 'Pro',
  duration: 'monthly',
  provider: 'epay',
  created_at: user.created_at
};
const apiCallSummaryItem: BillingTimelineItem = {
  id: 'api_call_summary:2:2026-04-19',
  record_type: 'api_call_summary',
  category: 'api_calls',
  reason: 'api_call',
  status: 'completed',
  amount_cents: 0,
  delta_cents: 0,
  delta_calls: -300,
  call_count: 300,
  api_key_id: 2,
  api_key_name: 'Scheduler',
  ref_id: '2026-04-19',
  created_at: user.created_at
};
const rawApiCallItems: BillingTimelineItem[] = [
  {
    id: 'ledger:901',
    record_type: 'ledger',
    category: 'api_calls',
    reason: 'api_call',
    status: 'completed',
    amount_cents: 0,
    delta_cents: 0,
    delta_calls: -1,
    call_count: 1,
    api_key_id: 2,
    api_key_name: 'Scheduler',
    ref_id: 'req-901',
    created_at: user.created_at
  },
  {
    id: 'ledger:902',
    record_type: 'ledger',
    category: 'api_calls',
    reason: 'api_call',
    status: 'completed',
    amount_cents: 0,
    delta_cents: 0,
    delta_calls: -1,
    call_count: 1,
    api_key_id: 2,
    api_key_name: 'Scheduler',
    ref_id: 'req-902',
    created_at: user.created_at
  }
];
const wallet = {
  balance_cents: 2500, api_calls: 50, api_pack_cents: 150, api_pack_calls: 200, topup_cents: 500,
  exchange_available: true, domain_free_remaining: 3, domain_free_reset_at: '2026-11-01T00:00:00Z',
  effective_plan: plan, plan_expires_at: null,
  entries: page([{ id: 1, reason: 'auto_exchange', ref_id: 'exchange-1', api_key_id: 2, created_at: user.created_at, delta_cents: -150, delta_calls: 200 }])
};
const apiKey = {
  id: 2, name: 'Scheduler', key_prefix: 'masked', enabled: true, daily_limit: 10, total_limit: 100,
  used_today: 1, total_used: 2, created_at: user.created_at, allow_api_wallet: false, auto_exchange: false,
  exchange_daily_cents: 0, exchange_monthly_cents: 0, allow_mailbox_spend: false
};
const response = (data: unknown) => Response.json({ success: true, data });
const failure = (status: number) => Response.json({ success: false, error: 'Request failed' }, { status });

let client: QueryClient;
let host: HTMLDivElement;
let root: Root;
type Write = { path: string; body: Record<string, unknown>; method: string };
let writes: Write[];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetConsoleContractMismatch();
  useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData(queryKeys.me, { user });
  writes = [];
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
  resetConsoleContractMismatch();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function requests(handler: (path: string, body: Record<string, unknown>, url: string) => Response | Promise<Response> | undefined) {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const rawUrl = String(url);
    const path = rawUrl.split('?')[0];
    const body = JSON.parse(String(init.body || '{}'));
    if (init.method && init.method !== 'GET') writes.push({ path, body, method: init.method });
    const result = handler(path, body, rawUrl);
    if (result) return result;
    if (path === '/api/billing/balance') return response(wallet);
    if (path === '/api/billing/timeline') return response(timelinePage([pendingManualOrderItem, autoExchangeItem]));
    if (path === '/api/billing/orders' || path === '/api/admin/orders') return response(page([order]));
    if (path === '/api/plans' || path === '/api/admin/plans') return response({ plans: [plan, higher] });
    if (path === '/api/api-keys') return response([apiKey]);
    if (path === '/api/quota/usage') return response([]);
    return failure(404);
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
async function render(node: ReactNode) {
  await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await flush();
}
async function flush() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
}
function get<T extends HTMLElement = HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
}
function button(label: string, parent: ParentNode = document) {
  const target = Array.from(parent.querySelectorAll('button')).find(b => b.textContent?.trim() === label);
  if (!target) throw new Error(`Missing button ${label}`);
  return target;
}
async function click(node: HTMLElement) {
  await act(async () => node.click());
  await flush();
}
function input(node: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function field(label: string) {
  const row = Array.from(document.querySelectorAll('label')).find(item => item.textContent?.includes(label));
  const node = row?.querySelector('input');
  if (!node) throw new Error(`Missing field ${label}`);
  return node;
}

describe('billing and orders', () => {
  it('reads separate balances and exchanges the confirmed pack once, then refreshes the unified timeline', async () => {
    let resolveReceipt!: (value: Response) => void;
    const receipt = new Promise<Response>(resolve => { resolveReceipt = resolve; });
    const manualExchangeItem: BillingTimelineItem = {
      id: 'ledger:2',
      record_type: 'ledger',
      category: 'wallet',
      reason: 'exchange',
      status: 'completed',
      amount_cents: 0,
      delta_cents: -150,
      delta_calls: 200,
      call_count: 0,
      operation_id: 1,
      ref_id: 'exchange-2',
      created_at: user.created_at
    };
    requests(path => {
      if (path === '/api/billing/exchange') return receipt;
      if (path === '/api/billing/balance' && writes.length) return response({ ...wallet, api_calls: 250, balance_cents: 2350 });
      if (path === '/api/billing/timeline' && writes.length) {
        return response(timelinePage([manualExchangeItem, pendingManualOrderItem, autoExchangeItem]));
      }
    });
    await render(<BillingPage />);
    expect(host.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(host.textContent).toContain('账单流水');
    expect(host.textContent).toContain('¥25.00');
    expect(host.textContent).toContain('本月免费建箱剩余 3');
    expect(host.textContent).toContain('自动兑换');
    expect(host.textContent).toContain('Scheduler · Key #2');
    expect(host.textContent).toContain('−¥1.50');
    expect(host.textContent).toContain('+200');
    await click(button('手动兑换'));
    expect(writes).toEqual([]);
    const confirm = button('确认兑换');
    await act(async () => { confirm.click(); confirm.click(); });
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toEqual({ expected_calls: 200, expected_cents: 150, request_id: expect.stringMatching(/^[a-f0-9]{32}$/) });
    resolveReceipt(response({ operation_id: 1, request_id: writes[0].body.request_id, amount_cents: 150, calls: 200 }));
    await flush();
    expect(host.textContent).toContain('¥23.50');
    expect(host.textContent).toContain('250');
    expect(host.textContent).toContain('exchange-2');
  });

  it('renders unified Effect B rollup, paid external orders, and switches to raw api_calls details', async () => {
    const fetcher = requests((path, _body, url) => {
      if (path !== '/api/billing/timeline') return undefined;
      const params = new URLSearchParams(url.split('?')[1] || '');
      if (params.get('category') === 'api_calls') {
        return response(timelinePage(rawApiCallItems, { total: 300, debit_count: 300, api_calls_total: 300 }));
      }
      return response(
        timelinePage(
          [apiCallSummaryItem, externalPaidPlanItem, pendingManualOrderItem],
          { total: 3, pending_action: 1, credit_count: 0, debit_count: 1, api_calls_total: 300 }
        )
      );
    });
    await render(<BillingPage />);
    expect(host.querySelector('.billing-block-title')?.textContent).toBe('账单流水');
    expect(host.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(host.textContent).not.toContain('我的订单');
    expect(host.textContent).not.toContain('钱包流水');
    expect(host.textContent).toContain('API 调用汇总');
    expect(host.textContent).toContain('共 300 次');
    expect(host.textContent).toContain('−300');
    expect(host.textContent).toContain('Scheduler · Key #2');
    expect(host.textContent).toContain('实付 ¥19.00');
    expect(host.textContent).toContain('填入核销申请');

    const statusTrigger = get<HTMLButtonElement>('[role="combobox"][aria-label="按状态筛选"]');
    expect(statusTrigger.disabled).toBe(false);

    await click(get('[role="combobox"][aria-label="按类型筛选"]'));
    const apiCallsOption = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find(option => option.textContent?.trim() === '调用扣次明细');
    expect(apiCallsOption).toBeDefined();
    await click(apiCallsOption!);

    expect(
      fetcher.mock.calls.some(([url]) => String(url).includes('/api/billing/timeline?') && String(url).includes('category=api_calls'))
    ).toBe(true);
    expect(statusTrigger.disabled).toBe(true);
    expect(host.textContent).toContain('当前展示逐条 API 调用扣次明细');
    expect(host.textContent).toContain('调用扣次');
    expect(host.textContent).toContain('−1');
    expect(host.textContent).toContain('req-901');
    expect(host.textContent).not.toContain('API 调用汇总');
  });

  it('never displays a failed balance request as zero and keeps rejected orders visible', async () => {
    requests(path => {
      if (path === '/api/billing/balance') return failure(503);
      if (path === '/api/billing/timeline') {
        return response(timelinePage([{
          ...pendingManualOrderItem,
          status: 'cancelled',
          rejection_reason: 'Reference mismatch'
        }]));
      }
    });
    await render(<BillingPage />);
    expect(host.textContent).toContain('余额暂时无法核实');
    expect(host.textContent).not.toContain('¥0.00');
    expect(host.textContent).toContain('Reference mismatch');
    expect(host.textContent).not.toContain('手动兑换');
  });

  it('uses a fixed top-up, confirms its manual order, and submits the same payment reference', async () => {
    const topup = { ...order, kind: 'topup', plan_id: 0, duration: '', amount_cents: 500 };
    const topupItem: BillingTimelineItem = {
      ...pendingManualOrderItem,
      reason: 'topup',
      order_kind: 'topup',
      plan_id: 0,
      plan_name: '',
      duration: '',
      amount_cents: 500
    };
    requests(path => {
      if (path === '/api/billing/checkout') return response({ provider: 'manual', order: topup, instructions: 'Check the receipt' });
      if (path === '/api/billing/orders') return response(page([topup]));
      if (path === '/api/billing/timeline') return response(timelinePage([topupItem]));
      if (path === '/api/billing/manual-claim') return response({ ...topup, status: 'manual_review' });
    });
    await render(<BillingPage />);
    await click(button('充值 ¥5.00'));
    await click(button('站点支付'));
    expect(writes[0].body).toEqual({ kind: 'topup', expected_cents: 500, request_id: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect(document.body.textContent).toContain('Check the receipt');
    await click(get('.modal-footer button:last-child'));
    expect(document.querySelector('#payment-title')).toBeNull();
    expect(document.querySelector('.billing-claim-dialog')).not.toBeNull();
    expect(get<HTMLInputElement>('.billing-claim-form input').value).toBe(topup.order_no);
    const proof = get<HTMLInputElement>('.billing-claim-form .billing-field:nth-child(2) input');
    input(proof, '尾'.repeat(167));
    expect(proof.getAttribute('aria-invalid')).toBe('true');
    const submit = get<HTMLButtonElement>('.billing-claim-form [type=submit]');
    expect(submit.disabled).toBe(true);
    input(proof, ' Bank reference 42 ');
    await click(submit);
    expect(writes[1]).toEqual({ method: 'POST', path: '/api/billing/manual-claim', body: { order_no: topup.order_no, note: 'Bank reference 42' } });
    expect(document.querySelector('.billing-claim-dialog')).toBeNull();
  });

  it('keeps manual claim out of the page body on initial render and opens it from the unified toolbar or row', async () => {
    requests(() => undefined);
    await render(<BillingPage />);
    expect(host.querySelector('.billing-claim-strip')).toBeNull();
    expect(document.querySelector('.billing-claim-dialog')).toBeNull();
    expect(document.querySelector('.billing-claim-form')).toBeNull();

    await click(button('人工核销'));
    expect(document.querySelector('.billing-claim-dialog')).not.toBeNull();
    expect(get<HTMLInputElement>('.billing-claim-form input').value).toBe('');
    await click(get('.billing-claim-dialog .modal-close-btn'));
    expect(document.querySelector('.billing-claim-dialog')).toBeNull();

    await click(button('填入核销申请'));
    expect(document.querySelector('.billing-claim-dialog')).not.toBeNull();
    expect(get<HTMLInputElement>('.billing-claim-form input').value).toBe(order.order_no);
    await click(button('取消', get('.billing-claim-dialog')));
    expect(document.querySelector('.billing-claim-dialog')).toBeNull();
  });

  it('locks all plan actions and the cycle, uses the quarterly quote and never replays a lost wallet response', async () => {
    useAppStore.setState({ language: 'en-US' });
    requests(path => {
      if (path === '/api/billing/checkout') return failure(502);
      if (path === '/api/billing/balance') return response({ ...wallet, balance_cents: 3000 });
    });
    await render(<PricingPage />);
    await click(get('.pricing-cycle-btn:nth-child(2)'));
    await click(get('.pricing-spec-mini-cta'));
    const selectors = '.pricing-card-cta, .pricing-spec-mini-cta, .pricing-cycle-btn';
    expect(Array.from(host.querySelectorAll<HTMLButtonElement>(selectors)).every(b => b.disabled)).toBe(true);
    expect(document.body.textContent).toContain('¥26.87');
    await click(button('Pay from wallet'));
    expect(writes[0].body).toEqual({ plan_id: 3, duration: 'quarterly', provider: 'wallet', expected_cents: 2687, request_id: expect.any(String) });
    expect(document.body.textContent).toContain('Payment is unconfirmed');
    await click(button('Close', get('.modal-footer')));
    expect(writes).toHaveLength(1);
    expect(get<HTMLButtonElement>('.pricing-card-cta').disabled).toBe(false);
  });

  it('submits the displayed site price and requires a fresh confirmation after repricing', async () => {
    requests(path => {
      if (path === '/api/billing/checkout') {
        return Response.json({ success: false, error: 'price or entitlement changed, request a new quote' }, { status: 409 });
      }
      if (path === '/api/plans' && writes.length) return response({ plans: [{ ...plan, price_monthly_cents: 1200 }] });
    });
    await render(<PricingPage />);
    await click(get('.pricing-card-cta'));
    expect(get('.modal-body').textContent).toContain('¥9.95');
    await click(button('站点支付'));
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toEqual({ plan_id: 3, duration: 'monthly', expected_cents: 995, request_id: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect(get('.modal-body [role="alert"]').textContent).toContain('价格或权益已变更');
    await click(get('.modal-footer button:first-child'));
    await click(get('.pricing-card-cta'));
    expect(get('.modal-body').textContent).toContain('¥12.00');
    expect(writes).toHaveLength(1);
    await click(button('站点支付'));
    expect(writes).toHaveLength(2);
    expect(writes[1].body.expected_cents).toBe(1200);
    expect(writes[1].body.request_id).not.toBe(writes[0].body.request_id);
  });

  it('does not present instructions for a checkout already superseded by another tab', async () => {
    requests(path => {
      if (path === '/api/billing/checkout') return response({ provider: 'manual', order, instructions: 'stale instructions' });
      if (path === '/api/billing/orders') return response(page([{ ...order, status: 'cancelled' }]));
    });
    await render(<PricingPage />);
    await click(get('.pricing-card-cta'));
    await click(button('站点支付'));
    expect(writes).toHaveLength(1);
    expect(document.body.textContent).not.toContain('stale instructions');
    expect(document.body.textContent).toContain('结果待核对');
  });

  it('refreshes both records and the wallet after a paid plan without opening a manual claim', async () => {
    let paid = false;
    requests((path, body) => {
      if (path === '/api/billing/checkout') {
        paid = true;
        return response({ provider: 'wallet', order: { ...order, status: 'paid', provider: body.provider } });
      }
      if (paid && path === '/api/billing/balance') return response({ ...wallet, balance_cents: 1505 });
    });
    client.setQueryData(queryKeys.billing.orders(1, 10), page([]));
    await render(<PricingPage />);
    await click(get('.pricing-card-cta'));
    await click(button('余额支付'));
    expect(writes).toHaveLength(1);
    expect(client.getQueryState(queryKeys.billing.orders(1, 10))?.isInvalidated).toBe(true);
    expect(client.getQueryData(queryKeys.billing.balance(1, 10))).toMatchObject({ balance_cents: 1505 });
    expect(document.querySelector('#payment-title')).toBeNull();
  });

  it('keeps unavailable pricing free of sample tiers and offers retry', async () => {
    requests(() => failure(503));
    await render(<PricingPage variant="public" />);
    expect(host.querySelector('.pricing-card')).toBeNull();
    expect(host.textContent).toContain('暂时无法读取');
    expect(writes).toHaveLength(0);
  });

  it('locks current_benefit_id on plan checkout and invalidates plans on backend 409 without code', async () => {
    let benefitVersion = 101;
    requests((path, body) => {
      if (path === '/api/plans') {
        return response({ plans: [{ ...plan, current_benefit_id: benefitVersion, current_benefit_version_no: benefitVersion === 101 ? 1 : 2 }] });
      }
      if (path === '/api/billing/checkout') {
        if (body.expected_benefit_id === 101) {
          benefitVersion = 102;
          // 贴合后端 billing.ErrPriceChanged 真实 409 载荷（无 code 字段）
          return Response.json(
            { success: false, error: 'price or entitlement changed, request a new quote' },
            { status: 409 }
          );
        }
        return response({ provider: 'wallet', order: { ...order, status: 'paid', provider: 'wallet', benefit_id: 102 } });
      }
      if (path === '/api/billing/balance') return response(wallet);
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    await render(<PricingPage />);
    await click(get('.pricing-card-cta'));
    await click(button('余额支付'));
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toEqual({
      plan_id: 3,
      duration: 'monthly',
      provider: 'wallet',
      expected_cents: 995,
      expected_benefit_id: 101,
      request_id: expect.stringMatching(/^[a-f0-9]{32}$/)
    });
    expect(get('.modal-body [role="alert"]').textContent).toContain('价格或权益已变更');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.plans });

    await click(get('.modal-footer button:first-child'));
    await click(get('.pricing-card-cta'));
    await click(button('余额支付'));
    expect(writes).toHaveLength(2);
    expect(writes[1].body).toMatchObject({
      plan_id: 3,
      duration: 'monthly',
      provider: 'wallet',
      expected_cents: 995,
      expected_benefit_id: 102
    });
    expect(writes[1].body.request_id).not.toBe(writes[0].body.request_id);
  });

  it('also handles 409 VERSION_CONFLICT on plan checkout and invalidates plans', async () => {
    let benefitVersion = 201;
    requests((path, body) => {
      if (path === '/api/plans') {
        return response({ plans: [{ ...plan, current_benefit_id: benefitVersion, current_benefit_version_no: benefitVersion === 201 ? 1 : 2 }] });
      }
      if (path === '/api/billing/checkout') {
        if (body.expected_benefit_id === 201) {
          benefitVersion = 202;
          return Response.json(
            { success: false, error: 'benefit version changed', code: 'VERSION_CONFLICT' },
            { status: 409 }
          );
        }
        return response({ provider: 'wallet', order: { ...order, status: 'paid', provider: 'wallet', benefit_id: 202 } });
      }
      if (path === '/api/billing/balance') return response(wallet);
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    await render(<PricingPage />);
    await click(get('.pricing-card-cta'));
    await click(button('余额支付'));
    expect(get('.modal-body [role="alert"]').textContent).toContain('价格或权益已变更');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.plans });
  });

  it('T10.2: blocks silent completion on 409 repricing for top-up and requires fresh confirmation of updated amount', async () => {
    let topupPrice = 500;
    requests((path, body) => {
      if (path === '/api/billing/balance') return response({ ...wallet, topup_cents: topupPrice });
      if (path === '/api/billing/checkout') {
        if (body.expected_cents === 500) {
          topupPrice = 800;
          return Response.json(
            { success: false, error: 'price changed', code: 'VERSION_CONFLICT' },
            { status: 409 }
          );
        }
        const refreshedTopup = { ...order, kind: 'topup', plan_id: 0, duration: '', amount_cents: 800 };
        return response({ provider: 'manual', order: refreshedTopup, instructions: 'Transfer updated ¥8.00' });
      }
      if (path === '/api/billing/orders') {
        return response(page([{ ...order, kind: 'topup', plan_id: 0, duration: '', amount_cents: 800 }]));
      }
      return undefined;
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await render(<BillingPage />);
    await click(button('充值 ¥5.00'));
    await click(button('站点支付'));

    expect(writes).toHaveLength(1);
    expect(writes[0].body.expected_cents).toBe(500);
    expect(get('.modal-body [role="alert"]').textContent).toContain('充值报价已变更');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.plans });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.billing.balanceRoot });
    // 关闭并重新点击最新价格 ¥8.00 才可携带新 request_id 重新提交
    await click(get('.modal-footer button:first-child'));
    await click(button('充值 ¥8.00'));
    await click(button('站点支付'));
    expect(writes).toHaveLength(2);
    expect(writes[1].body.expected_cents).toBe(800);
    expect(writes[1].body.request_id).not.toBe(writes[0].body.request_id);
  });

  it('T10.2: blocks silent completion on 409 repricing for call-pack exchange and requires fresh confirmation', async () => {
    let packCents = 150;
    let packCalls = 200;
    requests((path, body) => {
      if (path === '/api/billing/balance') {
        return response({ ...wallet, api_pack_cents: packCents, api_pack_calls: packCalls });
      }
      if (path === '/api/billing/exchange') {
        if (body.expected_cents === 150) {
          packCents = 200;
          packCalls = 250;
          return Response.json(
            { success: false, error: 'quote changed, request a new quote' },
            { status: 409 }
          );
        }
        return response({
          operation_id: 99,
          request_id: body.request_id,
          amount_cents: 200,
          calls: 250,
        });
      }
      return undefined;
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await render(<BillingPage />);
    await click(button('手动兑换'));
    await click(button('确认兑换'));

    expect(writes).toHaveLength(1);
    expect(writes[0].body).toMatchObject({ expected_cents: 150, expected_calls: 200 });
    expect(get('.modal-body [role="alert"]').textContent).toContain('兑换包报价或次数已变更');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.plans });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.billing.balanceRoot });

    // 必须关闭并以最新报价（¥2.00 / 250 次）与新 request_id 重新确认
    await click(get('.modal-footer button:first-child'));
    await click(button('手动兑换'));
    expect(get('.modal-body').textContent).toContain('¥2.00');
    expect(get('.modal-body').textContent).toContain('250');
    await click(button('确认兑换'));
    expect(writes).toHaveLength(2);
    expect(writes[1].body).toMatchObject({ expected_cents: 200, expected_calls: 250 });
    expect(writes[1].body.request_id).not.toBe(writes[0].body.request_id);
  });

  it('T10 (M2): shows version mismatch message (not price changed) on 409 CLIENT_VERSION_MISMATCH', async () => {
    requests(path => {
      if (path === '/api/billing/checkout') {
        return Response.json(
          {
            success: false,
            code: CLIENT_VERSION_MISMATCH_CODE,
            error: '控制台版本已过期，请手动刷新页面后再试'
          },
          { status: 409 }
        );
      }
      return undefined;
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    await render(<PricingPage />);
    await click(get('.pricing-card-cta'));
    await click(button('站点支付'));

    const alert = get('.modal-body [role="alert"]');
    expect(alert.textContent).toContain('控制台版本已过期，请手动刷新页面后再试');
    expect(alert.textContent).not.toContain('价格已变更');
    expect(alert.textContent).not.toContain('价格或权益已变更');
    expect(alert.textContent).not.toContain('报价已变更');
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: queryKeys.plans });
  });
});

describe('admin billing', () => {
  it('limits a delegated reviewer to manual orders and requires a UTF-8 bounded rejection reason', async () => {
    client.setQueryData(queryKeys.me, { user: { ...user, is_root: false, admin_permissions: ['orders'] } });
    const fetcher = requests(path => {
      if (path === '/api/admin/orders') return response(page([{ ...order, status: 'manual_review' }]));
      if (path.endsWith('/manual-reject')) return response({ ...order, status: 'cancelled' });
    });
    await render(<AdminOrdersPage />);
    expect(host.textContent).not.toContain('支付配置');
    expect(host.textContent).not.toContain('交付结算');
    expect(fetcher.mock.calls.some(([url]) => url.includes('billing-settings'))).toBe(false);
    await click(button('拒绝'));
    const reason = get<HTMLTextAreaElement>('.modal-body textarea');
    const submit = button('拒绝人工核销');
    expect(submit.disabled).toBe(true);
    input(reason, '字'.repeat(81));
    expect(submit.disabled).toBe(true);
    input(reason, ' 付款编号不符 ');
    await click(submit);
    expect(writes).toEqual([{ path: '/api/admin/orders/47/manual-reject', method: 'POST', body: { reason: '付款编号不符' } }]);
  });

  it('keeps service credits separate from top-ups and requires a reviewed amount', async () => {
    requests((path, body) => {
      if (path === '/api/admin/orders') return response(page([{ ...order, status: 'paid' }, { ...order, id: 48, status: 'paid', kind: 'topup' }]));
      if (path === `/api/admin/orders/${order.id}`) {
        return response({
          order: {
            ...order,
            status: 'paid',
            compensated_cents: 0,
            remaining_compensatable_cents: order.amount_cents
          }
        });
      }
      if (path.endsWith('/compensate')) return response({ operation_id: 9, order_id: order.id, amount_cents: body.amount_cents });
    });
    await render(<AdminOrdersPage />);
    expect(get('tbody tr:first-child').textContent).toContain('服务补偿');
    expect(get('tbody tr:nth-child(2)').textContent).not.toContain('服务补偿');
    await click(button('服务补偿'));
    input(field('补偿金额'), '10');
    input(get<HTMLTextAreaElement>('textarea'), 'Support case 5');
    expect(button('核对明细').disabled).toBe(true);
    input(field('补偿金额'), '2.05');
    await click(button('核对明细'));
    expect(writes).toHaveLength(0);
    await click(button('发放服务补偿'));
    expect(writes[0]).toEqual({ method: 'POST', path: '/api/admin/orders/47/compensate', body: {
      amount_cents: 205, reason: 'Support case 5', request_id: expect.any(String)
    } });
  });

  it('saves tier, monthly allowance and basis points and warns about lower benefits', async () => {
    requests((path, body) => path.endsWith('/plans/4') ? response({ ...higher, ...body }) : undefined);
    await render(<AdminPlansPage />);
    await click(button('编辑', get('tbody tr:nth-child(2)')));
    expect(document.body.textContent).toContain('高档 pro');
    input(field('会员等级'), '5');
    input(field('公共域名每月免费建箱'), '20');
    expect(field('今日域名开箱').value).toBe('50');
    const draft = get<HTMLTextAreaElement>('textarea');
    input(draft, '{');
    expect(field('域名邮箱单批上限').disabled).toBe(true);
    expect(draft.getAttribute('aria-invalid')).toBe('true');
    input(draft, '{"public_mailbox_daily":3}');
    expect(get<HTMLButtonElement>('.modal-footer button[type="submit"]').disabled).toBe(true);
    input(draft, '{"domain_mailbox_daily":50,"domain_mailbox_batch":3}');
    expect(field('域名邮箱单批上限').value).toBe('3');
    expect(draft.hasAttribute('aria-invalid')).toBe(false);
    input(field('域名邮箱单批上限'), '1.5');
    expect(get<HTMLButtonElement>('.modal-footer button[type="submit"]').disabled).toBe(true);
    input(field('域名邮箱单批上限'), '4');
    input(field('高级邮箱单批租用上限'), '2');
    input(field('高级邮箱租金减免'), '100');
    expect(get<HTMLButtonElement>('.modal-footer button[type="submit"]').disabled).toBe(true);
    input(field('高级邮箱租金减免'), '12.5');
    await click(get('.modal-footer button[type="submit"]'));
    expect(writes[0].body).toMatchObject({ tier: 5, domain_free_monthly: 20, rental_discount_bps: 1250 });
    expect(JSON.parse(String(writes[0].body.quota_json))).toEqual({
      domain_mailbox_daily: 50, domain_mailbox_batch: 4, advanced_lease_batch: 2
    });
  });
});

describe('key billing', () => {
  beforeEach(() => {
    client.setQueryData(apiKeysQueryKey, [apiKey]);
    client.setQueryData(apiKeyMailboxStatsQueryKey, { domain_mailbox_today: 8, domain_mailbox_daily_limit: 10, domain_mailbox_remaining: 2 });
  });
  it('creates a key with all five policy fields explicitly off and no hidden allowance', async () => {
    requests(path => path === '/api/api-keys' && writes.length === 1 ? failure(400) : undefined);
    await render(<ApiKeysFeature user={user} />);
    await click(get('[data-onboarding-target="create-api-key"]'));
    const fields = document.querySelectorAll<HTMLInputElement>('.api-key-form .api-key-field input');
    input(fields[0], 'nightly');
    input(fields[1], '22');
    input(fields[2], '95');
    await click(get('.api-key-form [type=submit]'));
    expect(writes).toEqual([{ method: 'POST', path: '/api/api-keys', body: {
      name: 'nightly', daily_limit: 22, total_limit: 95, allow_api_wallet: false, allow_mailbox_spend: false,
      scope: { operations: ['listMailboxes', 'listEmails', 'getEmail'], all_resources: true },
      auto_exchange: false, exchange_daily_cents: 0, exchange_monthly_cents: 0
    } }]);
    expect(fields[0].value).toBe('nightly');
    expect(document.body.textContent).toContain('创建被拒绝');
  });

  it('can authorize mailbox payment alone without turning on automatic exchange', async () => {
    requests((path, body) => path.endsWith('/api-keys/2') ? response({ ...apiKey, ...body }) : undefined);
    await render(<ApiKeysFeature user={user} />);
    await click(get('tbody [data-key-id="2"] button'));
    await click(get('[aria-label="允许余额购箱"]'));
    await click(button('保存授权'));
    expect(writes).toEqual([{ method: 'PATCH', path: '/api/api-keys/2', body: { allow_mailbox_spend: true } }]);
  });

  it('uses a shared domain limit and keeps mailbox spending independent from API exchange', async () => {
    requests((path, body) => path.endsWith('/api-keys/2') ? response({ ...apiKey, ...body }) : undefined);
    await render(<ApiKeysFeature user={user} />);
    expect(host.textContent).toContain('8 / 10');
    expect(host.textContent).toContain('剩余 2');
    await click(get('tbody [data-key-id="2"] button'));
    const auto = get<HTMLButtonElement>('[aria-label="允许用余额自动兑换次数"]');
    const spending = get<HTMLButtonElement>('[aria-label="允许余额购箱"]');
    expect(auto.disabled).toBe(true);
    await click(get('[aria-label="允许使用账号 API 次数余额"]'));
    expect(auto.getAttribute('aria-checked')).toBe('false');
    await click(auto);
    expect(button('保存授权').disabled).toBe(true);
    input(field('日兑换预算'), '5.05');
    input(field('月兑换预算'), '25');
    expect(spending.getAttribute('aria-checked')).toBe('false');
    await click(button('保存授权'));
    expect(writes).toEqual([{ method: 'PATCH', path: '/api/api-keys/2', body: {
      allow_api_wallet: true, auto_exchange: true, exchange_daily_cents: 505, exchange_monthly_cents: 2500
    } }]);
  });

  it('labels task-only keys and never offers mailbox spending for them', async () => {
    requests(() => undefined);
    client.setQueryData(apiKeysQueryKey, [{ ...apiKey, batch_task_id: 19, allow_api_wallet: true, auto_exchange: true,
      exchange_daily_cents: 200, exchange_monthly_cents: 2000, exchange_used_today_cents: 150, exchange_budget_low: true }]);
    await render(<ApiKeysFeature user={user} />);
    expect(host.textContent).toContain('任务 #19 专属');
    expect(host.textContent).toContain('兑换预算不足');
    await click(get('tbody [data-key-id="2"] button'));
    expect(document.querySelector('[aria-label="允许余额购箱"]')).toBeNull();
    expect(document.body.textContent).toContain('已用 ¥1.50');
    await click(get('[aria-label="允许使用账号 API 次数余额"]'));
    expect(get('[aria-label="允许用余额自动兑换次数"]').getAttribute('aria-checked')).toBe('false');
  });

  it('defaults every spending permission off and rejects non-integral prices and unsafe counts', () => {
    expect(keyPolicy(keyDraft())).toEqual({ allow_api_wallet: false, auto_exchange: false, exchange_daily_cents: 0,
      exchange_monthly_cents: 0, allow_mailbox_spend: false });
    expect(keyPolicy({ ...keyDraft(), auto: true, daily: '1', monthly: '1' })).toBeNull();
    expect(parseCents('1.005')).toBeNull();
    expect(parseCents('1e3')).toBeNull();
    expect(parseCents('10.01')).toBe(1001);
    expect(yuan(1001)).toBe('10.01');
    expect(wholeNumber('9007199254740993')).toBeNull();
    expect(effectiveTier({ code: 'pro', tier: 0 })).toBe(2);
    expect(reducedBenefits(higher, [plan])[0].fields).toEqual(['domain_free_monthly', 'rental_discount_bps']);
    expect(reducedBenefits({ ...higher, quota_json: '{}' }, [plan])[0].fields).not.toContain('domain_mailbox_daily');
  });

  it('T14.2: personal BillingPage never requests /api/admin/*, uses standard 50 page size, and keeps account summary independent of history filters', async () => {
    window.history.replaceState(null, '', '/app/billing');
    const seenUrls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.startsWith('/api/billing/balance')) {
        return response({ ...wallet, entries: page([]) });
      }
      if (url.startsWith('/api/billing/timeline')) {
        return response(timelinePage([pendingManualOrderItem, autoExchangeItem]));
      }
      return response({});
    });

    await render(<BillingPage />);

    // 绝不请求任何全站管理端接口，且个人账单流水默认 per_page=50
    expect(seenUrls.some((url) => url.startsWith('/api/admin'))).toBe(false);
    expect(seenUrls.some((url) => url.includes('/api/billing/timeline?') && url.includes('per_page=50'))).toBe(true);
    // 顶部个人余额与次数摘要正常渲染
    expect(host.textContent).toContain('¥25.00');

    // 切换筛选条件后，仅重查个人 /api/billing/timeline，绝不请求 /api/admin/*，且顶部账户概览不变
    await click(get('button[aria-label="按类型筛选"]'));
    const ordersOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (node) => node.textContent?.includes('订单与充值')
    )!;
    await click(ordersOption);
    expect(seenUrls.some((url) => url.startsWith('/api/admin'))).toBe(false);
    expect(seenUrls.some((url) => url.includes('category=orders'))).toBe(true);
    expect(host.textContent).toContain('¥25.00');
  });
});
