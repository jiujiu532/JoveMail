import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Domain, User } from '../api';
import { queryKeys } from '../lib/queryKeys';
import { DomainManagementPage } from './DomainManagementPage';
import type { DonateMe } from '../features/donate/types';

const donateDomain = vi.fn();
const leavePoolDomain = vi.fn();
const fetchDonateMe = vi.fn();
const drawDonateReward = vi.fn();

vi.mock('../features/donate/api', () => ({
  donateDomain: (...args: unknown[]) => donateDomain(...args),
  leavePoolDomain: (...args: unknown[]) => leavePoolDomain(...args),
  fetchDonateMe: (...args: unknown[]) => fetchDonateMe(...args),
  drawDonateReward: (...args: unknown[]) => drawDonateReward(...args)
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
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
  created_at: '2026-01-01T00:00:00Z'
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
  updated_at: '2026-01-01T00:00:00Z'
};

const ME: DonateMe = {
  donate_blocked: true,
  donate_exit_count: 3,
  exit_limit: 3,
  min_stay_days: 7,
  ledgers: [],
  history: [],
  machine_json: '{}'
};

describe('DomainManagementPage donate axis', () => {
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
    donateDomain.mockReset();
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
  });

  it('shows DNS provider entry for admins', async () => {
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
    expect(container.textContent).toContain('管理我的 DNS 提供商');
  });
});
