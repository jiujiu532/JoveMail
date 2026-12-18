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
    expect(container.textContent).toContain('grown.example.test');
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
});
