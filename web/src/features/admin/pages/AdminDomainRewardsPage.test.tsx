import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { AdminDomainRewardsPage } from './AdminDomainRewardsPage';
import type { DonateLedger, DonateRewardSettings } from '../../donate/types';
import type { PaginatedResponse } from '../../../api';

const fetchDonateRewardSettings = vi.fn();
const listAdminDonateLedgers = vi.fn();
const saveDonateRewardSettings = vi.fn();
const unblockDonateUser = vi.fn();

vi.mock('../../donate/api', () => ({
  fetchDonateRewardSettings: (...args: unknown[]) => fetchDonateRewardSettings(...args),
  listAdminDonateLedgers: (...args: unknown[]) => listAdminDonateLedgers(...args),
  saveDonateRewardSettings: (...args: unknown[]) => saveDonateRewardSettings(...args),
  unblockDonateUser: (...args: unknown[]) => unblockDonateUser(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const SETTINGS: DonateRewardSettings = {
  min_stay_days: 7,
  exit_limit: 3,
  commitment_days: 30,
  repair_days: 7,
  violation_days: 90,
  revision: 'rev',
  machine_json: JSON.stringify({
    base_cents: 103,
    base_api_calls: 101,
    base_draws: 3,
    levels: [{ name: 'first', days: 0, factor_bps: 15000 }],
    prizes: [{ id: 'empty', kind: 'empty', weight: 1 }],
  }),
};

const LEDGERS: PaginatedResponse<DonateLedger> = {
  items: [
    {
      id: 4,
      user_id: 8,
      domain: 'grown.example.test',
      stage: 'junior',
      reward_cents: 100,
      reward_api_calls: 200,
      factor_bps: 10000,
      reward_eligible: true,
      min_stay_days: 7,
      commitment_days: 30,
      repair_days: 7,
      violation_days: 90,
      eligible_from: '2026-01-08T00:00:00Z',
      reward_draws: 1,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
  ],
  page: 1,
  per_page: 20,
  total: 1,
  total_pages: 1,
};

describe('AdminDomainRewardsPage', () => {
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
    fetchDonateRewardSettings.mockReset();
    listAdminDonateLedgers.mockReset();
    saveDonateRewardSettings.mockReset();
    unblockDonateUser.mockReset();
    fetchDonateRewardSettings.mockResolvedValue(SETTINGS);
    listAdminDonateLedgers.mockResolvedValue(LEDGERS);
    client.setQueryData(queryKeys.admin.donateSettings, SETTINGS);
    client.setQueryData(queryKeys.admin.donateLedgers('all', '', 1, 20), LEDGERS);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
  });

  it('renders config tab by default and switches to ledgers tab without comingSoon copy', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const configTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="config"]'
    );
    const ledgersTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="ledgers"]'
    );
    expect(configTab?.getAttribute('aria-selected')).toBe('true');
    expect(ledgersTab?.getAttribute('aria-selected')).toBe('false');
    expect(container.querySelector('h1')?.textContent).toBe('奖励配置');
    expect(container.textContent).toContain('奖励配置');
    expect(container.textContent).not.toContain('grown.example.test');
    expect(container.textContent).not.toContain('本轮只占入口');
    expect(container.textContent).not.toContain('账本稍后开放');

    await act(async () => {
      ledgersTab?.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ledgersTab?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('h1')?.textContent).toBe('奖励账本');
    expect(container.textContent).toContain('grown.example.test');
    // 确认入池档位本地化展示（不裸露 junior 枚举值），且表格具备列显隐视图按钮与只读统计胶囊
    expect(container.textContent).toContain('初级');
    expect(container.textContent).not.toContain('junior');
    expect(container.textContent).toContain('视图');
    expect(container.querySelector('#rewards-unblock-uid')).toBeTruthy();
    expect(container.querySelector('.rewards-toolbar-stats-row')).toBeTruthy();
    expect(container.textContent).toContain('全部账本');
    expect(container.textContent).toContain('冷却中');
    expect(container.textContent).toContain('已入账');
    expect(container.textContent).toContain('已退池');
    expect(container.querySelector('.rewards-unblock-hint')).toBeNull();
  });

  it('shows live yuan/multiplier conversions and loads starter prizes from empty prize pool stage', async () => {
    const emptyPoolSettings: DonateRewardSettings = {
      ...SETTINGS,
      machine_json: JSON.stringify({
        base_cents: 103,
        base_api_calls: 101,
        base_draws: 3,
        levels: [{ name: 'first', days: 0, factor_bps: 15000 }],
        prizes: [],
      }),
    };
    fetchDonateRewardSettings.mockResolvedValue(emptyPoolSettings);
    client.setQueryData(queryKeys.admin.donateSettings, emptyPoolSettings);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    // 实时换算：103 分 → ≈ ¥1.03；15000 基点 → 1.50×
    expect(container.textContent).toContain('≈ ¥1.03');
    expect(container.textContent).toContain('1.50×');
    // 空奖池引导舞台与温和内联校验条
    expect(container.querySelector('.rewards-prize-empty')).toBeTruthy();
    expect(container.querySelector('.rewards-validation-bar[role="alert"]')).toBeTruthy();

    const loadStarterBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '载入推荐示例奖池'
    );
    expect(loadStarterBtn).toBeTruthy();

    await act(async () => {
      loadStarterBtn!.click();
    });

    // 载入推荐示例奖池后生成 3 个可编辑奖项（含 ¥1.00 换算）并消除告警
    expect(container.querySelectorAll('.rewards-pool-row').length).toBe(3);
    expect(container.querySelector('.rewards-validation-bar')).toBeNull();
    expect(container.textContent).toContain('≈ ¥1.00');
  });

  it('fills the selected template without saving and submits the complete award pool once', async () => {
    saveDonateRewardSettings.mockResolvedValue({ ...SETTINGS, revision: 'next' });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    const click = async (label: string) => {
      const btn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === label
      );
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
    };
    expect(container.textContent).toContain('155 / 151 / 4');
    await click('宽松型');
    expect(
      Array.from(container.querySelectorAll('input[type="number"]'))
        .slice(0, 5)
        .map((e) => (e as HTMLInputElement).value)
    ).toEqual(['3', '15', '14', '30', '5']);
    await click('均衡型');
    expect(
      Array.from(container.querySelectorAll('input[type="number"]'))
        .slice(0, 5)
        .map((e) => (e as HTMLInputElement).value)
    ).toEqual(['7', '30', '7', '90', '3']);
    await click('严格型');
    expect(saveDonateRewardSettings).not.toHaveBeenCalled();
    await click('保存奖励配置');
    expect(saveDonateRewardSettings).toHaveBeenCalledOnce();
    expect(saveDonateRewardSettings).toHaveBeenCalledWith({
      ...SETTINGS,
      min_stay_days: 15,
      commitment_days: 90,
      repair_days: 3,
      violation_days: 180,
      exit_limit: 2,
    });
  });

  it('uses shared SelectDropdown, Switch and dual-mode SegmentedTabs without native select or checkbox', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    // 确认零原生 select 与零裸 checkbox
    expect(container.querySelectorAll('select').length).toBe(0);
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);

    // 确认奖池行使用 SelectDropdown (combobox) 与 Switch (role="switch")
    expect(container.querySelector('[role="combobox"]')).toBeTruthy();
    const prizeSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(prizeSwitch?.getAttribute('aria-checked')).toBe('true');

    // 切换开关后出现内嵌未保存状态条与校验告警（无可用奖项时禁止提交）
    await act(async () => {
      prizeSwitch?.click();
    });
    expect(container.textContent).toContain('未保存更改');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('至少启用一个');

    // 切换 JSON 双模 SegmentedTabs
    const jsonTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="json"]'
    );
    expect(jsonTab).toBeTruthy();
    await act(async () => {
      jsonTab?.click();
    });
    expect(container.querySelector('textarea.rewards-json-textarea')).toBeTruthy();
  });

  it('preserves both template selection and added prize when clicked synchronously in the same tick', async () => {
    saveDonateRewardSettings.mockResolvedValue({ ...SETTINGS, revision: 'next' });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    const findButton = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

    const relaxedBtn = findButton('宽松型');
    const addPrizeBtn = findButton('新增奖品');
    expect(relaxedBtn).toBeTruthy();
    expect(addPrizeBtn).toBeTruthy();
    expect(container.querySelectorAll('.rewards-pool-row').length).toBe(1);

    // 同一 tick 内连续触发模板填入与新增奖品，验证函数式更新不会因旧闭包互相覆盖
    await act(async () => {
      relaxedBtn!.click();
      addPrizeBtn!.click();
    });

    expect(
      Array.from(container.querySelectorAll('input[type="number"]'))
        .slice(0, 5)
        .map((e) => (e as HTMLInputElement).value)
    ).toEqual(['3', '15', '14', '30', '5']);
    expect(container.querySelectorAll('.rewards-pool-row').length).toBe(2);
    expect(container.textContent).not.toContain('存在未保存修改');
    expect(container.textContent).not.toContain('放弃草稿并重新读取');

    const saveBtn = findButton('保存奖励配置');
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });

    expect(saveDonateRewardSettings).toHaveBeenCalledOnce();
    const submitted = saveDonateRewardSettings.mock.calls[0][0] as DonateRewardSettings;
    expect({
      min_stay_days: submitted.min_stay_days,
      commitment_days: submitted.commitment_days,
      repair_days: submitted.repair_days,
      violation_days: submitted.violation_days,
      exit_limit: submitted.exit_limit,
    }).toEqual({
      min_stay_days: 3,
      commitment_days: 15,
      repair_days: 14,
      violation_days: 30,
      exit_limit: 5,
    });
    expect(JSON.parse(submitted.machine_json).prizes).toHaveLength(2);
  });
});
