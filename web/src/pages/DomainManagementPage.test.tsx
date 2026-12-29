import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Domain, User } from '../api';
import { queryKeys } from '../lib/queryKeys';
import { DomainManagementPage } from './DomainManagementPage';
import drawOnly from '../../../internal/domainpool/testdata/draws-only.json';
import { parseMachineJSON, type DonateMe } from '../features/donate/types';

const donateDomain = vi.fn();
const leavePoolDomain = vi.fn();
const fetchDonateMe = vi.fn();
const drawDonateReward = vi.fn();
const previewDonation = vi.fn();

vi.mock('../features/donate/api', () => ({
  previewDonation: (...args: unknown[]) => previewDonation(...args),
  donateDomain: (...args: unknown[]) => donateDomain(...args),
  leavePoolDomain: (...args: unknown[]) => leavePoolDomain(...args),
  fetchDonateMe: (...args: unknown[]) => fetchDonateMe(...args),
  drawDonateReward: (...args: unknown[]) => drawDonateReward(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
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

const DOMAIN: Domain = {
  id: 11,
  domain: 'keep.example.test',
  mode: 'public',
  pool_membership: 'none',
  owner_id: 7,
  active: true,
  mx_verified: true,
  wildcard_enabled: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const ME: DonateMe = {
  donate_blocked: true,
  donate_exit_count: 3,
  exit_limit: 3,
  min_stay_days: 7,
  ledgers: [],
  history: [],
  commitment_days: 30,
  repair_days: 7,
  violation_days: 90,
  revision: 'abc',
  violations: [],
  dns: { mx: { priority: 10, value: 'mail.example.test.' } },
  account: {
    stage: 'basic',
    factor_bps: 10000,
    growth_days: 9,
    bonus_days: 0,
    growing: false,
    draws_available: 2,
  },
  machine_json: JSON.stringify({
    base_cents: 100,
    base_api_calls: 200,
    base_draws: 3,
    levels: [{ name: 'basic', days: 0, factor_bps: 10000 }],
    prizes: [
      { id: 'api', kind: 'api_calls', weight: 1, api_calls: 200 },
      { id: 'bal', kind: 'balance', weight: 3, cents: 500 },
    ],
  }),
};

describe('DomainManagementPage donate axis', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    donateDomain.mockReset();
    previewDonation.mockReset();
    leavePoolDomain.mockReset();
    fetchDonateMe.mockReset();
    drawDonateReward.mockReset();
    fetchDonateMe.mockResolvedValue(ME);
    client.setQueryData(queryKeys.domains.all, [DOMAIN]);
    client.setQueryData(queryKeys.donate.me, ME);
    client.setQueryData(queryKeys.installStatus, { config: { expected_mx: 'mail.example.test' } });
    client.setQueryData(['user-onboarding', USER.id], { required: false });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    container.remove();
    client.clear();
  });

  it('opens donate confirm and disables donate when blocked', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={USER} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('奖励结算稍后开放');
    expect(container.textContent).toContain('仅自己用');
    const donateBtn = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('捐入站点池')
    );
    expect(donateBtn).toBeTruthy();
    expect((donateBtn as HTMLButtonElement).disabled).toBe(true);
    const keepBtn = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('仅自己用')
    );
    expect(keepBtn).toBeTruthy();
    expect(container.textContent).not.toContain('管理我的 DNS 提供商');
    // 主表工具栏不重复渲染与 h1 同名的 h2 标题
    const h1 = container.querySelector('h1');
    const duplicateH2 = Array.from(container.querySelectorAll('h2')).find(
      (node) => node.textContent?.trim() === h1?.textContent?.trim()
    );
    expect(duplicateH2).toBeUndefined();
    expect(container.querySelector('.domain-section-count')?.textContent).toContain('1');
  });

  it('keeps DNS provider entry out of the workspace domain page even for admins', async () => {
    const admin: User = { ...USER, role: 'admin' };
    client.setQueryData(['user-onboarding', admin.id], { required: false });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={admin} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('管理我的 DNS 提供商');
  });

  it('paginates managed domains and donate growth ledgers', async () => {
    const manyDomains: Domain[] = Array.from({ length: 12 }, (_, index) => ({
      ...DOMAIN,
      id: 100 + index,
      domain: `d${String(index + 1).padStart(2, '0')}.example.test`,
      pool_membership: index < 8 ? 'in' : 'none',
    }));
    const manyLedgers = Array.from({ length: 10 }, (_, index) => ({
      id: 200 + index,
      domain_id: 100 + index,
      user_id: USER.id,
      status: 'active',
      domain: `d${String(index + 1).padStart(2, '0')}.example.test`,
      stage: (index % 3 === 0 ? 'junior' : index % 3 === 1 ? 'middle' : 'senior') as
        | 'junior'
        | 'middle'
        | 'senior',
      reward_eligible: true,
      reward_cents: 100,
      reward_api_calls: 200,
      reward_draws: 3,
      factor_bps: 10000,
      min_stay_days: 7,
      commitment_days: 30,
      repair_days: 7,
      violation_days: 90,
      eligible_from: '2026-01-01T00:00:00Z',
      created_at: '2026-01-01T00:00:00Z',
    }));
    const meWithLedgers: DonateMe = {
      ...ME,
      donate_blocked: false,
      donate_exit_count: 0,
      machine_json: JSON.stringify(drawOnly),
      ledgers: manyLedgers,
    };
    fetchDonateMe.mockResolvedValue(meWithLedgers);
    client.setQueryData(queryKeys.domains.all, manyDomains);
    client.setQueryData(queryKeys.donate.me, meWithLedgers);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={USER} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 默认每页 10 条域名 + 每页 8 条捐域成长
    expect(container.textContent).toContain('d01.example.test');
    expect(container.textContent).not.toContain('d11.example.test');
    expect(container.querySelectorAll('[data-donation-ledger]').length).toBe(8);
    expect(container.querySelectorAll('.donate-slot').length).toBe(1);

    const paginations = container.querySelectorAll('nav.pagination');
    expect(paginations.length).toBe(2);

    // 切换到域名表第 2 页
    const domainPage2 = Array.from(paginations[0].querySelectorAll('button.pagination-page')).find(
      (btn) => btn.textContent?.trim() === '2'
    ) as HTMLButtonElement | undefined;
    expect(domainPage2).toBeTruthy();
    await act(async () => {
      domainPage2!.click();
    });
    expect(container.textContent).toContain('d11.example.test');
    expect(container.textContent).toContain('d12.example.test');

    // 切换到捐域成长第 2 页
    const donatePage2 = Array.from(paginations[1].querySelectorAll('button.pagination-page')).find(
      (btn) => btn.textContent?.trim() === '2'
    ) as HTMLButtonElement | undefined;
    expect(donatePage2).toBeTruthy();
    await act(async () => {
      donatePage2!.click();
    });
    expect(container.querySelectorAll('[data-donation-ledger]').length).toBe(2);
    expect(container.querySelectorAll('.donate-slot').length).toBe(1);

    // 卡片底部不再重复堆叠「奖池一览」，改为头部统一「奖池说明」入口
    expect(container.querySelectorAll('.donate-slot-prizes').length).toBe(0);
    const guideBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('奖池说明')
    ) as HTMLButtonElement | undefined;
    expect(guideBtn).toBeTruthy();
    await act(async () => {
      guideBtn!.click();
    });
    expect(document.body.textContent).toContain('全站统一奖池');
    expect(document.body.textContent).toContain('25%');
    expect(document.body.textContent).toContain('75%');
    expect(
      document.querySelectorAll('.donate-guide-prize-list .donate-slot-prize-item')
    ).toHaveLength(2);
    expect(document.body.textContent).toContain('API +200 次');
    expect(document.body.textContent).toContain('余额 ¥5.00');
  });

  it('defaults only omitted base awards to zero', () => {
    expect(parseMachineJSON(JSON.stringify(drawOnly))).toMatchObject({
      base_cents: 0,
      base_api_calls: 0,
      base_draws: 1,
    });
    for (const bad of [null, '0', false, 1.5, -1]) {
      expect(parseMachineJSON(JSON.stringify({ ...drawOnly, base_cents: bad }))).toBeNull();
    }
  });

  it.each(['table', 'panel'])(
    'keeps the %s withdrawal bound to the displayed ledger',
    async (source) => {
      const ledger = {
        id: 41,
        domain_id: DOMAIN.id,
        domain: DOMAIN.domain,
        status: 'active',
        stage: 'basic',
        factor_bps: 10000,
        reward_eligible: true,
        reward_cents: 0,
        reward_api_calls: 0,
        reward_draws: 1,
        min_stay_days: 7,
        commitment_days: 30,
        repair_days: 7,
        violation_days: 90,
        eligible_from: '2026-01-08T00:00:00Z',
        created_at: '2026-01-01T00:00:00Z',
      };
      client.setQueryData(queryKeys.domains.all, [{ ...DOMAIN, pool_membership: 'in' }]);
      client.setQueryData(queryKeys.donate.me, { ...ME, ledgers: [ledger] });
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <DomainManagementPage user={USER} />
          </QueryClientProvider>
        );
      });
      const open =
        source === 'panel'
          ? container.querySelector<HTMLButtonElement>('[data-donation-ledger] button')
          : Array.from(container.querySelectorAll('button')).find(
              (b) => b.textContent?.trim() === '仅自己用'
            );
      await act(async () => {
        open!.click();
      });
      await act(async () => {
        client.setQueryData(queryKeys.donate.me, { ...ME, ledgers: [{ ...ledger, id: 42 }] });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(container.querySelector('[data-donation-ledger="42"]')).toBeTruthy();
      const confirm = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[role="dialog"] button, [role="alertdialog"] button'
        )
      ).find((b) => b.textContent?.includes('改回仅自己用'));
      await act(async () => {
        confirm!.click();
      });
      expect(leavePoolDomain).toHaveBeenCalledExactlyOnceWith(DOMAIN.id, ledger.id);
    }
  );

  it('keeps the shared draw action available while blocked with no active donations', async () => {
    drawDonateReward.mockResolvedValue({
      prize: { id: 'empty', kind: 'empty', weight: 1 },
      prize_kind: 'empty',
      granted: false,
      draws_available: 1,
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={USER} />
        </QueryClientProvider>
      );
    });
    const button = container.querySelector<HTMLButtonElement>('.donate-slot-lever');
    expect(button?.disabled).toBe(false);
    await act(async () => {
      button?.click();
      button?.click();
    });
    expect(drawDonateReward).toHaveBeenCalledOnce();
    expect(drawDonateReward).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{32}$/));
  });

  it('confirms only the previewed offer with both MX instructions visible', async () => {
    const response = { ...ME, donate_blocked: false, donate_exit_count: 0 };
    client.setQueryData(queryKeys.donate.me, response);
    fetchDonateMe.mockResolvedValue(response);
    const d = { ...DOMAIN, domain: 'example.com', wildcard_enabled: true };
    client.setQueryData(queryKeys.domains.all, [d]);
    const offer = {
      stage: 'basic',
      factor_bps: 10000,
      reward_cents: 103,
      reward_api_calls: 101,
      reward_draws: 3,
      reward_eligible: true,
      min_stay_days: 7,
      commitment_days: 30,
      repair_days: 7,
      violation_days: 90,
      exit_limit: 3,
    };
    previewDonation.mockResolvedValue({ domain_id: d.id, domain: d.domain, offer });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={USER} />
        </QueryClientProvider>
      );
    });
    expect(container.textContent).toContain('MX 10 mail.example.test.');
    const choose = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('捐入站点池')
    )!;
    await act(async () => {
      choose.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(previewDonation).toHaveBeenCalledWith(d.id);
    expect(donateDomain).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('最低承诺 30 天');
    expect(document.body.textContent).toContain('¥1.03');
    const confirm = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button, [role="alertdialog"] button'
      )
    ).find((b) => b.textContent?.includes('捐入站点池'))!;
    await act(async () => {
      confirm.click();
    });
    expect(donateDomain).toHaveBeenCalledWith(d.id, offer);
  });

  it('requests wildcard verification explicitly and never donates on a failed MX check', async () => {
    const response = { ...ME, donate_blocked: false, donate_exit_count: 0 };
    client.setQueryData(queryKeys.donate.me, response);
    fetchDonateMe.mockResolvedValue(response);
    const d = { ...DOMAIN, domain: 'example.com', wildcard_requested: false };
    client.setQueryData(queryKeys.domains.all, [d]);
    previewDonation.mockRejectedValue(new Error('both root and wildcard MX must be verified'));
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH' || init?.method === 'POST')
          calls.push(`${init.method} ${url} ${init.body}`);
        return new Response(
          JSON.stringify({
            success: true,
            data: init?.method === 'POST' ? { mx_verified: true, wildcard_enabled: false } : [d],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={USER} />
        </QueryClientProvider>
      );
    });
    const choose = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('捐入站点池')
    )!;
    await act(async () => {
      choose.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('开启泛域检查')
    );
    expect(button).toBeTruthy();
    expect(document.body.textContent).toContain('* MX 10 mail.example.test.');
    expect(calls).toEqual([]);
    await act(async () => {
      button?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(calls).toEqual([
      'PATCH /api/domains/11 {"wildcard_enabled":true}',
      'POST /api/domains/check-mx {"domain":"example.com"}',
    ]);
    expect(donateDomain).not.toHaveBeenCalled();
  });

  it('keeps only the primary CTA in the header and filters domains via the independent toolbar', async () => {
    const sampleDomains: Domain[] = [
      { ...DOMAIN, id: 21, domain: 'alpha.example.test', mode: 'public', pool_membership: 'in' },
      { ...DOMAIN, id: 22, domain: 'beta.example.test', mode: 'private', pool_membership: 'none' },
    ];
    client.setQueryData(queryKeys.domains.all, sampleDomains);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={USER} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 页头不放主按钮，「添加域名」主 CTA 统一收口到工具栏 Row 1 右侧
    expect(container.querySelector('.domain-management-actions')).toBeNull();

    const toolbar = container.querySelector('.domain-toolbar-card');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.querySelectorAll('.domain-stat-pill').length).toBeGreaterThanOrEqual(3);
    expect(toolbar?.querySelector('.domain-toolbar-maint button.icon-btn')).not.toBeNull();

    // Row 1 右侧依次为「复制 MX」与「添加域名」（行批量操作已收进底部 BulkActionDock）
    const row1ActionNodes = Array.from(toolbar?.querySelectorAll('.domain-toolbar-actions button') ?? []);
    expect(row1ActionNodes.map((btn) => btn.textContent?.trim())).toEqual(['复制 MX', '添加域名']);
    expect(row1ActionNodes[1]?.getAttribute('data-onboarding-target')).toBe('add-domain');

    // 在独立工具栏搜索并验证重置按钮动态出现与还原
    const searchInput = toolbar?.querySelector<HTMLInputElement>('input[type="search"]');
    expect(searchInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'beta');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('beta.example.test');
    expect(container.textContent).not.toContain('alpha.example.test');

    const resetBtn = toolbar?.querySelector<HTMLButtonElement>('.domain-toolbar-reset');
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
    });
    expect(container.textContent).toContain('alpha.example.test');
    expect(container.textContent).toContain('beta.example.test');
  });

  it('copies MX target, refreshes list from Row 2 Right, and runs bulk actions via BulkActionDock only for checked domains', async () => {
    const sampleDomains: Domain[] = [
      { ...DOMAIN, id: 21, domain: 'alpha.example.test', mode: 'private', pool_membership: 'none' },
      { ...DOMAIN, id: 22, domain: 'beta.example.test', mode: 'public', pool_membership: 'none' },
      { ...DOMAIN, id: 23, domain: 'gamma.example.test', mode: 'public', pool_membership: 'in' },
    ];
    client.setQueryData(queryKeys.domains.all, sampleDomains);

    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ method, url, body: init?.body ? String(init.body) : undefined });
        if (method === 'POST' && url === '/api/domains/check-mx') {
          return Response.json({ success: true, data: { mx_verified: true, wildcard_enabled: false } });
        }
        if (method === 'PATCH' && url.startsWith('/api/domains/')) {
          return Response.json({ success: true, data: {} });
        }
        return Response.json({ success: true, data: sampleDomains });
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DomainManagementPage user={USER} />
        </QueryClientProvider>
      );
    });

    const toolbar = container.querySelector('.domain-toolbar-card')!;
    const actionButtons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('.domain-toolbar-actions button'));
    expect(actionButtons.map((btn) => btn.textContent?.trim())).toEqual(['复制 MX', '添加域名']);
    const copyBtn = actionButtons[0];
    const refreshListBtn = toolbar.querySelector<HTMLButtonElement>('.domain-toolbar-maint button.icon-btn')!;

    await act(async () => {
      copyBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith('mail.example.test');
    expect(copyBtn.textContent).toContain('已复制');

    calls.length = 0;
    await act(async () => {
      refreshListBtn.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.some((call) => call.method === 'GET' && call.url === '/api/domains')).toBe(true);
    expect(calls.some((call) => call.method === 'POST' && call.url === '/api/domains/check-mx')).toBe(false);

    // 未勾选时底部 BulkActionDock 不渲染
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 勾选第一行（alpha.example.test，私有）
    const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]'));
    expect(checkboxes).toHaveLength(3);
    await act(async () => {
      checkboxes[0].click();
    });

    const dock = container.querySelector('.bulk-dock');
    expect(dock).not.toBeNull();
    const dockButtons = Array.from(dock!.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn'));
    expect(dockButtons.map((btn) => btn.textContent?.trim())).toEqual(['检测 MX', '设为公开', '设为私有']);
    const [checkMxBtn, setPublicBtn, setPrivateBtn] = dockButtons;
    expect(checkMxBtn.disabled).toBe(false);
    expect(setPublicBtn.disabled).toBe(false);
    expect(setPrivateBtn.disabled).toBe(true);

    // 点击「检测 MX」仅检查勾选的 alpha.example.test
    calls.length = 0;
    await act(async () => {
      checkMxBtn.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const mxCalls = calls.filter((call) => call.method === 'POST' && call.url === '/api/domains/check-mx');
    expect(mxCalls).toEqual([{ method: 'POST', url: '/api/domains/check-mx', body: '{"domain":"alpha.example.test"}' }]);

    // 再勾选 beta（公开非池）与 gamma（公开在池），点击「设为私有」仅更新 beta 并安全跳过 gamma
    await act(async () => {
      checkboxes[1].click();
      checkboxes[2].click();
    });
    expect(setPrivateBtn.disabled).toBe(false);
    calls.length = 0;
    await act(async () => {
      setPrivateBtn.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const patchCalls = calls.filter((call) => call.method === 'PATCH');
    expect(patchCalls).toEqual([{ method: 'PATCH', url: '/api/domains/22', body: '{"mode":"private"}' }]);
  });
});
