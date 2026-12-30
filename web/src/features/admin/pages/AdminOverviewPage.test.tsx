import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import type { User } from '../../../api';
import { syncAuthzUser } from '../../../lib/authzGeneration';
import { createAppQueryClient } from '../../../lib/queryClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import type {
  AdminStats,
  DomainCheckRunsPage,
  DomainCheckSettings,
  MeResponse,
  TimeseriesStats,
} from '../../../types';
import type { AdminWorkerStatusResponse } from '../components/RootWorkerOfflineBanner';
import { AdminOverviewPage } from './AdminOverviewPage';

const ok = (data: unknown) => Response.json({ success: true, data });

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 1,
    email: 'root@example.test',
    nickname: 'Root',
    role: 'admin',
    is_root: true,
    enabled: true,
    authz_revision: 1,
    admin_permissions: [],
    daily_limit: 100,
    total_limit: 1000,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeStats(): AdminStats {
  return {
    messages: 42,
    first_party_messages: 30,
    remote_messages: 12,
    remote_connections: 4,
    remote_connections_healthy: 4,
    mailboxes: 10,
    public_mailboxes: 6,
    private_mailboxes: 4,
    total_domains: 3,
    public_domains: 2,
    private_domains: 1,
    active_domains: 3,
    failed_domains: 0,
    users: 5,
    admin_users: 2,
    regular_users: 3,
    enabled_users: 5,
    disabled_users: 0,
    api_keys: 2,
    active_api_keys: 2,
    disabled_api_keys: 0,
    api_usage_today: 18,
    dev_mode: false,
    expected_mx: 'mail.example.com',
    message_retention_hours: 24,
  };
}

function makeTimeseries(): TimeseriesStats {
  return {
    days: ['2026-12-29', '2026-12-30'],
    messages: [10, 12],
    new_messages: [10, 12],
    new_remote_messages: [2, 3],
    domains: [2, 3],
    new_domains: [1, 1],
    new_mailboxes: [3, 4],
    new_users: [1, 2],
    api_calls: [8, 10],
  };
}

function makeDomainCheckSettings(): DomainCheckSettings {
  return {
    id: 1,
    version: 1,
    enabled: true,
    interval_minutes: 60,
    timeout_ms: 5000,
    max_concurrency: 5,
    resolver_list_json: '[]',
    resolvers: [],
    check_inactive: false,
    failure_threshold: 3,
    recovery_threshold: 1,
    recent_runs: [],
  };
}

function makeDomainCheckRuns(): DomainCheckRunsPage {
  return {
    runs: [],
    total: 0,
    page: 1,
    per_page: 10,
    total_pages: 0,
  };
}

function makeWorkerStatus(
  overrides: Partial<AdminWorkerStatusResponse> = {}
): AdminWorkerStatusResponse {
  return {
    checked_at: '2026-12-30T10:00:00Z',
    has_external_roles: true,
    has_offline_external_roles: true,
    offline_roles: ['refresh', 'export'],
    roles: [
      {
        role: 'inbound',
        mode: 'local',
        config_epoch: 1,
        online: true,
        healthy_instances: 1,
        draining_instances: 0,
        waiting_jobs: 0,
      },
      {
        role: 'refresh',
        mode: 'external',
        config_epoch: 3,
        online: false,
        healthy_instances: 0,
        draining_instances: 0,
        waiting_jobs: 5,
      },
      {
        role: 'review',
        mode: 'external',
        config_epoch: 2,
        online: true,
        healthy_instances: 1,
        draining_instances: 0,
        waiting_jobs: 0,
      },
      {
        role: 'export',
        mode: 'external',
        config_epoch: 4,
        online: false,
        healthy_instances: 0,
        draining_instances: 0,
        waiting_jobs: 3,
      },
    ],
    ...overrides,
  };
}

async function waitForCondition(check: () => boolean, attempts = 40) {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });
  }
}

async function settle(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, ms));
  });
}

describe('AdminOverviewPage worker status integration (T17)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    window.history.replaceState(null, '', '/admin/overview');
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function mountPage(user: User) {
    const queryClient = createAppQueryClient();
    const mePayload: MeResponse = { installed: true, user };
    queryClient.setQueryData(queryKeys.me, mePayload);
    syncAuthzUser(queryClient, user);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AdminOverviewPage />
        </QueryClientProvider>
      );
    });
    return queryClient;
  }

  function findRefreshButton(): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]');
  }

  it('never requests /api/admin/workers/status or renders offline banner for non-root overview admins (including after clicking refresh)', async () => {
    let statsCalls = 0;
    let workerStatusCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url === '/api/admin/workers/status') {
        workerStatusCalls += 1;
        throw new Error('Non-root admin must never request /api/admin/workers/status');
      }
      if (url === '/api/admin/stats') {
        statsCalls += 1;
        return ok(makeStats());
      }
      if (url.startsWith('/api/admin/stats/timeseries')) {
        return ok(makeTimeseries());
      }
      if (url.startsWith('/api/admin/quota-alerts')) {
        return ok({ items: [], total: 0, page: 1, per_page: 8 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const delegatedOverviewAdmin = makeUser({
      id: 42,
      email: 'overview-admin@example.test',
      nickname: 'OverviewAdmin',
      role: 'admin',
      is_root: false,
      admin_permissions: ['overview'],
    });

    const queryClient = mountPage(delegatedOverviewAdmin);

    await waitForCondition(() => statsCalls === 1 && Boolean(findRefreshButton()) && !findRefreshButton()!.disabled);
    await settle();

    expect(workerStatusCalls).toBe(0);
    expect(container.querySelector('[data-root-worker-offline-banner="true"]')).toBeNull();
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.workersRoot })).toHaveLength(0);

    // 点击顶部「刷新」按钮，仍不得请求 /api/admin/workers/status 或渲染节点告警条
    const refreshBtn = findRefreshButton();
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn!.click();
    });

    await waitForCondition(() => statsCalls === 2 && !findRefreshButton()!.disabled);
    await settle();

    expect(statsCalls).toBe(2);
    expect(workerStatusCalls).toBe(0);
    expect(container.querySelector('[data-root-worker-offline-banner="true"]')).toBeNull();
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.workersRoot })).toHaveLength(0);
  });

  it('renders offline worker banner for site root and refreshes /api/admin/workers/status when clicking refresh', async () => {
    let statsCalls = 0;
    let workerStatusCalls = 0;
    let currentWorkerStatus: AdminWorkerStatusResponse = makeWorkerStatus();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url === '/api/admin/workers/status') {
        workerStatusCalls += 1;
        return ok(currentWorkerStatus);
      }
      if (url === '/api/admin/stats') {
        statsCalls += 1;
        return ok(makeStats());
      }
      if (url.startsWith('/api/admin/stats/timeseries')) {
        return ok(makeTimeseries());
      }
      if (url.startsWith('/api/admin/quota-alerts')) {
        return ok({ items: [], total: 0, page: 1, per_page: 8 });
      }
      if (url === '/api/admin/domain-check-settings') {
        return ok(makeDomainCheckSettings());
      }
      if (url.startsWith('/api/admin/domain-check-runs')) {
        return ok(makeDomainCheckRuns());
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountPage(makeUser({ id: 1, is_root: true }));

    await waitForCondition(
      () =>
        workerStatusCalls === 1 &&
        Boolean(container.querySelector('[data-root-worker-offline-banner="true"]')) &&
        Boolean(findRefreshButton()) &&
        !findRefreshButton()!.disabled
    );

    const banner = container.querySelector('[data-root-worker-offline-banner="true"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('外部邮箱刷新');
    expect(banner?.textContent).toContain('后台数据导出');
    expect(banner?.textContent).toContain('8');

    // 模拟 export 恢复在线后点击「刷新」按钮，触发 /api/admin/workers/status 重新拉取并更新告警条
    currentWorkerStatus = makeWorkerStatus({
      offline_roles: ['refresh'],
      roles: [
        {
          role: 'inbound',
          mode: 'local',
          config_epoch: 1,
          online: true,
          healthy_instances: 1,
          draining_instances: 0,
          waiting_jobs: 0,
        },
        {
          role: 'refresh',
          mode: 'external',
          config_epoch: 3,
          online: false,
          healthy_instances: 0,
          draining_instances: 0,
          waiting_jobs: 2,
        },
        {
          role: 'review',
          mode: 'external',
          config_epoch: 2,
          online: true,
          healthy_instances: 1,
          draining_instances: 0,
          waiting_jobs: 0,
        },
        {
          role: 'export',
          mode: 'external',
          config_epoch: 4,
          online: true,
          healthy_instances: 1,
          draining_instances: 0,
          waiting_jobs: 0,
        },
      ],
    });

    const refreshBtn = findRefreshButton();
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn!.click();
    });

    await waitForCondition(
      () =>
        workerStatusCalls === 2 &&
        statsCalls === 2 &&
        Boolean(container.querySelector('[data-root-worker-offline-banner="true"]')?.textContent?.includes('2')) &&
        !findRefreshButton()!.disabled
    );

    expect(workerStatusCalls).toBe(2);
    const updatedBanner = container.querySelector('[data-root-worker-offline-banner="true"]');
    expect(updatedBanner).not.toBeNull();
    expect(updatedBanner?.textContent).toContain('外部邮箱刷新');
    expect(updatedBanner?.textContent).not.toContain('后台数据导出');
    expect(updatedBanner?.textContent).toContain('2');
  });
});
