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
  unblockDonateUser: (...args: unknown[]) => unblockDonateUser(...args)
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}));

const SETTINGS: DonateRewardSettings = {
  min_stay_days: 7,
  exit_limit: 3,
  machine_json: '{"junior":{"prizes":[{"id":"empty","kind":"empty","weight":1}]}}'
};

const LEDGERS: PaginatedResponse<DonateLedger> = {
  items: [
    {
      id: 4,
      user_id: 8,
      domain: 'grown.example.test',
      stage: 'junior',
      growth_days: 2,
      eligible_from: '2026-01-08T00:00:00Z',
      draws_available: 1,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z'
    }
  ],
  page: 1,
  per_page: 20,
  total: 1,
  total_pages: 1
};

describe('AdminDomainRewardsPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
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

    const configTab = container.querySelector<HTMLButtonElement>('[role="tab"][data-segmented-tab-value="config"]');
    const ledgersTab = container.querySelector<HTMLButtonElement>('[role="tab"][data-segmented-tab-value="ledgers"]');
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
});
