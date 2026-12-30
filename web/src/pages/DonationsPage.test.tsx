import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../api';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import type { AppDonationsPageResponse, DonateLedger, DonateMe } from '../features/donate/types';
import { DonationsPage } from './DonationsPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const USER: User = {
  id: 7,
  email: 'owner@example.test',
  nickname: 'owner',
  role: 'user',
  enabled: true,
  daily_limit: 0,
  total_limit: 0,
  used_today: 0,
  total_used: 0,
  public_mailbox_created: 0,
  public_mailbox_today: 0,
  private_mailbox_created: 0,
  created_at: '2026-01-01T00:00:00Z',
};

const LEDGER_ACTIVE: DonateLedger = {
  id: 41,
  domain_id: 11,
  domain: 'alpha.example.test',
  status: 'active',
  stage: 'junior',
  factor_bps: 10000,
  reward_eligible: true,
  reward_cents: 500,
  reward_api_calls: 200,
  reward_draws: 3,
  min_stay_days: 7,
  commitment_days: 30,
  repair_days: 7,
  violation_days: 90,
  eligible_from: '2026-12-20T00:00:00Z',
  commit_until: '2027-01-12T00:00:00Z',
  created_at: '2026-12-13T00:00:00Z',
};

const LEDGER_EXITED: DonateLedger = {
  ...LEDGER_ACTIVE,
  id: 42,
  domain_id: 12,
  domain: 'beta.example.test',
  status: 'exited_user',
  qualified_at: '2026-11-10T00:00:00Z',
  granted_at: '2026-11-11T00:00:00Z',
  exited_at: '2026-12-01T00:00:00Z',
  created_at: '2026-11-01T00:00:00Z',
};

const ME_FIXTURE: DonateMe = {
  donate_blocked: false,
  donate_exit_count: 1,
  exit_limit: 3,
  min_stay_days: 7,
  commitment_days: 30,
  repair_days: 7,
  violation_days: 90,
  ledgers: [LEDGER_ACTIVE],
  history: [LEDGER_EXITED],
  violations: [
    {
      id: 9,
      ledger_id: 42,
      reason: 'exited_user',
      expires_at: '2027-03-01T00:00:00Z',
    },
  ],
  dns: { mx: { priority: 10, value: 'mail.example.test.' } },
  account: {
    stage: 'junior',
    factor_bps: 10000,
    growth_days: 12,
    bonus_days: 2,
    growing: true,
    draws_available: 2,
  },
  last_draw: {
    draw_id: 88,
    payload_json: JSON.stringify({ id: 'bal', kind: 'balance', weight: 3, cents: 500 }),
    created_at: '2026-12-18T08:00:00Z',
  },
  machine_json: JSON.stringify({
    base_cents: 100,
    base_api_calls: 200,
    base_draws: 3,
    levels: [
      { name: 'junior', days: 0, factor_bps: 10000 },
      { name: 'middle', days: 30, factor_bps: 12500 },
    ],
    prizes: [
      { id: 'api', kind: 'api_calls', weight: 1, api_calls: 200 },
      { id: 'bal', kind: 'balance', weight: 3, cents: 500 },
    ],
  }),
};

const PAGE_FIXTURE: AppDonationsPageResponse = {
  items: [LEDGER_ACTIVE, LEDGER_EXITED],
  page: 1,
  per_page: 50,
  total: 2,
  total_pages: 1,
  summary: {
    total: 2,
    active: 1,
    cooling: 1,
    qualified: 0,
    granted: 1,
    paused: 0,
    exited: 1,
    total_reward_cents: 1000,
    total_reward_api_calls: 400,
    total_reward_draws: 6,
  },
};

const ok = (data: unknown) => Response.json({ success: true, data });

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe('DonationsPage (W07)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  let handle: (url: string, method: string, body?: unknown) => Response | Promise<Response>;

  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState(null, '', '/app/donations');
    sessionStorage.clear();
    localStorage.clear();
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    handle = (url) => {
      if (url === '/api/donate-rewards/me') return ok(ME_FIXTURE);
      if (url.startsWith('/api/app/donations')) return ok(PAGE_FIXTURE);
      throw new Error(`Unexpected request: ${url}`);
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, body });
        return handle(url, method, body);
      })
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DonationsPage user={USER} />
        </QueryClientProvider>
      );
    });
    await settle();
  }

  it('renders growth KPIs, prize guide, idempotent draw, and server-paginated donations table', async () => {
    let drawAttempt = 0;
    handle = (url, method) => {
      if (url === '/api/donate-rewards/me') return ok(ME_FIXTURE);
      if (url.startsWith('/api/app/donations')) return ok(PAGE_FIXTURE);
      if (url === '/api/donate-rewards/draws' && method === 'POST') {
        drawAttempt += 1;
        if (drawAttempt === 1) {
          return Response.json({ success: false, error: 'timeout' }, { status: 502 });
        }
        return ok({
          draw_id: 89,
          prize_id: 'api',
          prize_kind: 'api_calls',
          prize: { id: 'api', kind: 'api_calls', weight: 1, api_calls: 200 },
          granted: true,
          draws_available: 1,
          stage: 'junior',
          growth_days: 12,
        });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    };

    await renderPage();

    // 成长进度 KPI 与违规状态
    expect(container.querySelector('[data-donate-kpi="level"]')?.textContent).toContain('junior');
    expect(container.querySelector('[data-donate-kpi="level"]')?.textContent).toContain('距 middle 还差 18 天');
    expect(container.querySelector('[data-donate-kpi="growth-days"]')?.textContent).toContain('12');
    expect(container.querySelector('[data-donate-kpi="violations"]')?.textContent).toContain('1/3');
    expect(container.querySelector('[data-donate-kpi="draws"]')?.textContent).toContain('2');
    expect(container.textContent).toContain('alpha.example.test');
    expect(container.textContent).toContain('beta.example.test');
    expect(container.textContent).toContain('MX 10 mail.example.test.');

    // 跨页服务端汇总胶囊
    expect(container.querySelector('[data-stat-key="total"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-stat-key="active"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-stat-key="granted"]')?.textContent).toContain('1');

    // 打开奖池说明
    const guideBtn = container.querySelector<HTMLButtonElement>('.donate-guide-trigger')!;
    await act(async () => guideBtn.click());
    expect(document.body.textContent).toContain('API +200 次');
    expect(document.body.textContent).toContain('余额 ¥5.00');
    const closeGuide = document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label]');
    if (closeGuide) await act(async () => closeGuide.click());

    // 抽奖失败重试复用同一 request_id（需等待滚轮复位后再点重试）
    vi.useFakeTimers();
    try {
      const lever = container.querySelector<HTMLButtonElement>('.donate-slot-lever')!;
      await act(async () => {
        lever.click();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
        await Promise.resolve();
      });
      await act(async () => {
        lever.click();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }

    const drawCalls = calls.filter((c) => c.url === '/api/donate-rewards/draws');
    expect(drawCalls).toHaveLength(2);
    const req1 = (drawCalls[0].body as { request_id: string }).request_id;
    const req2 = (drawCalls[1].body as { request_id: string }).request_id;
    expect(req1).toMatch(/^[a-f0-9]{32}$/);
    expect(req2).toBe(req1);
  });

  it('supports Q7 private search without leaking keyword to URL and focuses ?donation_id with clear button', async () => {
    window.history.replaceState(null, '', '/app/donations?donation_id=41');
    handle = (url) => {
      if (url === '/api/donate-rewards/me') return ok(ME_FIXTURE);
      if (url.startsWith('/api/app/donations')) {
        const parsed = new URL(url, window.location.origin);
        if (parsed.searchParams.get('donation_id') === '41') {
          return ok({ ...PAGE_FIXTURE, items: [LEDGER_ACTIVE], total: 1 });
        }
        return ok(PAGE_FIXTURE);
      }
      throw new Error(`Unexpected ${url}`);
    };

    await renderPage();

    // 聚焦 banner 与高亮行
    const banner = container.querySelector('[data-donation-focus-banner="true"]');
    expect(banner?.textContent).toContain('#41');
    expect(container.querySelector('[data-donation-focused="true"]')).not.toBeNull();
    expect(calls.some((c) => c.url.includes('donation_id=41'))).toBe(true);

    // 清除定位回到全部列表
    const clearBtn = banner!.querySelector<HTMLButtonElement>('button')!;
    await act(async () => clearBtn.click());
    await settle();
    expect(window.location.search).not.toContain('donation_id=');
    expect(container.querySelector('[data-donation-focus-banner="true"]')).toBeNull();

    // Q7 手动提交搜索：自由词绝不进入 URL，只写 has_q=1
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'alpha.example'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submitBtn = container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!;
    await act(async () => submitBtn.click());
    await settle();

    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('alpha.example');
    expect(calls.some((c) => c.url.includes('q=alpha.example'))).toBe(true);
  });

  it('withdraws an active donation with ConfirmModal and calls leave-pool', async () => {
    handle = (url, method) => {
      if (url === '/api/donate-rewards/me') return ok(ME_FIXTURE);
      if (url.startsWith('/api/app/donations')) return ok(PAGE_FIXTURE);
      if (url === '/api/domains/11/leave-pool' && method === 'POST') return ok({ ok: true });
      throw new Error(`Unexpected ${method} ${url}`);
    };

    await renderPage();

    const leaveButtons = container.querySelectorAll<HTMLButtonElement>(
      'tbody .donate-ledger-leave-btn'
    );
    // 只有 active 记录展示退池按钮，已退池记录不展示
    expect(leaveButtons).toHaveLength(1);
    await act(async () => leaveButtons[0].click());

    const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]')!;
    expect(dialog.textContent).toContain('#41');
    expect(dialog.textContent).toContain('剩余抽数保留');

    const confirmBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('改回仅自己用')
    )!;
    await act(async () => confirmBtn.click());
    await settle();

    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/domains/11/leave-pool')).toBe(
      true
    );
    const leaveCall = calls.find((c) => c.url === '/api/domains/11/leave-pool')!;
    expect(leaveCall.body).toEqual({ ledger_id: 41 });
  });

  it('renders empty state guiding to /app/domains when user has no donations and never fakes zeros on error', async () => {
    handle = (url) => {
      if (url === '/api/donate-rewards/me') return ok({ ...ME_FIXTURE, ledgers: [], history: [] });
      if (url.startsWith('/api/app/donations')) {
        return ok({
          items: [],
          page: 1,
          per_page: 50,
          total: 0,
          total_pages: 1,
          summary: {
            total: 0,
            active: 0,
            cooling: 0,
            qualified: 0,
            granted: 0,
            paused: 0,
            exited: 0,
            total_reward_cents: 0,
            total_reward_api_calls: 0,
            total_reward_draws: 0,
          },
        });
      }
      throw new Error(`Unexpected ${url}`);
    };

    await renderPage();
    expect(container.textContent).toContain('还没有捐赠记录');
    const goDomainsBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.empty-state button')).find(
      (b) => b.textContent?.includes('前往我的域名')
    )!;
    expect(goDomainsBtn).toBeTruthy();
    await act(async () => goDomainsBtn.click());
    expect(window.location.pathname).toBe('/app/domains');

    // 验证失败态：统计胶囊显式显示「—」而非冒充 0，分页控件禁用
    window.history.replaceState(null, '', '/app/donations');
    client.clear();
    handle = (url) => {
      if (url === '/api/donate-rewards/me') {
        return Response.json({ success: false, error: 'me failed' }, { status: 500 });
      }
      return Response.json({ success: false, error: 'list failed' }, { status: 500 });
    };
    await renderPage();

    expect(container.querySelector('[data-stats-unavailable="true"]')).not.toBeNull();
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-donate-kpi="draws"] .donate-stat-value')?.textContent).toBe('—');
    const pagerBtn = container.querySelector<HTMLButtonElement>(
      'nav.pagination .pagination-page-size-select button'
    );
    expect(pagerBtn).not.toBeNull();
    expect(pagerBtn!.disabled).toBe(true);
    // 确认 queryKeys.donate.me 仍被使用
    expect(client.getQueryState(queryKeys.donate.me)).toBeDefined();
  });
});
