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
import type { MeResponse } from '../../../types';
import {
  RootWorkerOfflineBanner,
  useRootWorkerStatus,
  type AdminWorkerStatusResponse,
  type RootWorkerOfflineBannerProps,
} from './RootWorkerOfflineBanner';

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
        waiting_jobs: 2,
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
        healthy_instances: 2,
        draining_instances: 0,
        waiting_jobs: 4,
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

async function waitForCondition(check: () => boolean, attempts = 30) {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });
  }
}

async function settle(ms = 25) {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, ms));
  });
}

describe('RootWorkerOfflineBanner (T17)', () => {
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

  function mountBanner(user: User | null, props: RootWorkerOfflineBannerProps = {}) {
    const queryClient = createAppQueryClient();
    const mePayload: MeResponse = { installed: true, user };
    queryClient.setQueryData(queryKeys.me, mePayload);
    syncAuthzUser(queryClient, user);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RootWorkerOfflineBanner {...props} />
        </QueryClientProvider>
      );
    });
    return queryClient;
  }

  it('renders localized offline roles, queued job total (offline roles only), and /admin/tasks link for site root in zh-CN and en-US', async () => {
    const navigateSpy = vi.fn(() => true);
    useAppStore.setState({ navigatePath: navigateSpy });

    const payload = makeWorkerStatus({
      offline_roles: ['inbound', 'refresh', 'review', 'export'],
      roles: [
        {
          role: 'inbound',
          mode: 'external',
          config_epoch: 11,
          online: false,
          healthy_instances: 0,
          draining_instances: 0,
          waiting_jobs: 2,
        },
        {
          role: 'refresh',
          mode: 'external',
          config_epoch: 12,
          online: false,
          healthy_instances: 0,
          draining_instances: 0,
          waiting_jobs: 5,
        },
        {
          role: 'review',
          mode: 'external',
          config_epoch: 13,
          online: false,
          healthy_instances: 0,
          draining_instances: 0,
          waiting_jobs: 1,
        },
        {
          role: 'export',
          mode: 'external',
          config_epoch: 14,
          online: false,
          healthy_instances: 0,
          draining_instances: 0,
          waiting_jobs: 4,
        },
      ],
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url === '/api/admin/workers/status') return ok(payload);
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountBanner(makeUser({ is_root: true }), { showTasksLink: true });
    await waitForCondition(() => Boolean(container.querySelector('[data-root-worker-offline-banner="true"]')));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const banner = container.querySelector('[data-root-worker-offline-banner="true"]');
    expect(banner).not.toBeNull();
    expect(banner?.className).toContain('dashboard-alert');
    expect(banner?.className).toContain('dashboard-alert-warning');
    expect(banner?.getAttribute('role')).toBe('alert');

    // 中文离线职责全集与汇总排队数（2 + 5 + 1 + 4 = 12），且不泄露 config_epoch / 实例细节
    expect(banner?.textContent).toContain('入站邮件处理');
    expect(banner?.textContent).toContain('外部邮箱刷新');
    expect(banner?.textContent).toContain('批量收件核对');
    expect(banner?.textContent).toContain('后台数据导出');
    expect(banner?.textContent).toContain('12');
    expect(banner?.textContent).toContain('新任务仍会正常排队');
    expect(banner?.textContent).not.toContain('epoch');

    const linkBtn = container.querySelector<HTMLButtonElement>('[data-root-worker-tasks-link="true"]');
    expect(linkBtn).not.toBeNull();
    expect(linkBtn?.textContent).toContain('查看管理任务中心');

    await act(async () => {
      linkBtn!.click();
    });
    expect(navigateSpy).toHaveBeenCalledWith('/admin/tasks');

    // 切换英文：校验英文四类职责名称、排队数与英文跳转文案
    await act(async () => {
      useAppStore.setState({ language: 'en-US' });
    });
    expect(banner?.textContent).toContain('Inbound mail');
    expect(banner?.textContent).toContain('Remote refresh');
    expect(banner?.textContent).toContain('Batch review');
    expect(banner?.textContent).toContain('Background export');
    expect(banner?.textContent).toContain('12 queued jobs waiting');
    expect(banner?.textContent).toContain('New tasks will still queue normally');
    expect(linkBtn?.textContent).toContain('Open Admin Tasks');
  });

  it('omits waiting job count when offline roles have zero waiting jobs and hides link when showTasksLink is false', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url === '/api/admin/workers/status') {
        return ok(
          makeWorkerStatus({
            offline_roles: ['refresh'],
            roles: [
              {
                role: 'inbound',
                mode: 'local',
                config_epoch: 1,
                online: true,
                healthy_instances: 1,
                draining_instances: 0,
                waiting_jobs: 9,
              },
              {
                role: 'refresh',
                mode: 'external',
                config_epoch: 2,
                online: false,
                healthy_instances: 0,
                draining_instances: 0,
                waiting_jobs: 0,
              },
            ],
          })
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountBanner(makeUser({ is_root: true }), { showTasksLink: false });
    await waitForCondition(() => Boolean(container.querySelector('[data-root-worker-offline-banner="true"]')));

    const banner = container.querySelector('[data-root-worker-offline-banner="true"]');
    expect(banner?.textContent).toContain('外部邮箱刷新');
    // 在线 local 职责的 waiting_jobs (9) 不应计入离线职责待排队数
    expect(banner?.textContent).not.toContain('9');
    expect(banner?.textContent).not.toContain('待排队作业');
    expect(banner?.textContent).toContain('新任务仍会正常排队');
    expect(container.querySelector('[data-root-worker-tasks-link="true"]')).toBeNull();
  });

  it('renders zero DOM for site root when all roles are local or all external roles are online', async () => {
    let payload: AdminWorkerStatusResponse = makeWorkerStatus({
      has_external_roles: false,
      has_offline_external_roles: false,
      offline_roles: [],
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
      ],
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url === '/api/admin/workers/status') return ok(payload);
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const queryClient = mountBanner(makeUser({ is_root: true }), { showTasksLink: true });
    await waitForCondition(() => fetchSpy.mock.calls.length === 1);
    await settle();
    expect(container.innerHTML).toBe('');

    // 所有拆出职责均在线 -> 同样零 DOM 占位
    payload = makeWorkerStatus({
      has_external_roles: true,
      has_offline_external_roles: false,
      offline_roles: [],
      roles: [
        {
          role: 'refresh',
          mode: 'external',
          config_epoch: 2,
          online: true,
          healthy_instances: 2,
          draining_instances: 0,
          waiting_jobs: 0,
        },
        {
          role: 'export',
          mode: 'external',
          config_epoch: 2,
          online: true,
          healthy_instances: 1,
          draining_instances: 0,
          waiting_jobs: 0,
        },
      ],
    });

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.admin.workersRoot });
    });
    await waitForCondition(() => fetchSpy.mock.calls.length === 2);
    await settle();
    expect(container.innerHTML).toBe('');
  });

  it('makes zero network requests and renders zero DOM for delegated non-root admins and regular users', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      throw new Error(`Non-root user must not request worker status: ${String(input)}`);
    });

    // 1. 普通委派管理员（持 overview + domains + exports）
    const delegatedAdmin = makeUser({
      id: 42,
      email: 'ops@example.test',
      role: 'admin',
      is_root: false,
      admin_permissions: ['overview', 'domains', 'exports'],
    });
    const adminClient = mountBanner(delegatedAdmin, { showTasksLink: true });
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe('');
    expect(adminClient.getQueryCache().findAll({ queryKey: queryKeys.admin.workersRoot })).toHaveLength(0);

    // 2. 普通个人用户
    const regularUser = makeUser({
      id: 88,
      email: 'user@example.test',
      role: 'user',
      is_root: false,
      admin_permissions: [],
    });
    mountBanner(regularUser, { showTasksLink: true });
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe('');

    // 3. 直接调用 useRootWorkerStatus() Hook 在非 Root 身份下同样严格关闭（0 网络请求）
    function DirectHookProbe() {
      const query = useRootWorkerStatus();
      return <span data-probe-status={query.fetchStatus}>{query.data ? 'has-data' : 'empty'}</span>;
    }
    const probeClient = createAppQueryClient();
    probeClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: delegatedAdmin });
    syncAuthzUser(probeClient, delegatedAdmin);
    act(() => {
      root.render(
        <QueryClientProvider client={probeClient}>
          <DirectHookProbe />
        </QueryClientProvider>
      );
    });
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-probe-status]')?.getAttribute('data-probe-status')).toBe('idle');
    expect(container.textContent).toBe('empty');
  });

  it('hides banner and evicts admin-workers cache immediately when site root loses root status', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url === '/api/admin/workers/status') return ok(makeWorkerStatus());
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const queryClient = mountBanner(makeUser({ id: 1, is_root: true }), { showTasksLink: true });
    await waitForCondition(() => Boolean(container.querySelector('[data-root-worker-offline-banner="true"]')));
    expect(container.querySelector('[data-root-worker-offline-banner="true"]')).not.toBeNull();

    const demotedAdmin = makeUser({
      id: 1,
      is_root: false,
      admin_permissions: ['overview', 'domains'],
      authz_revision: 2,
    });
    await act(async () => {
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: demotedAdmin });
      syncAuthzUser(queryClient, demotedAdmin);
    });
    await settle();

    expect(container.innerHTML).toBe('');
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.workersRoot })).toHaveLength(0);
  });

  it('returns null safely when rendered without a QueryClientProvider', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    act(() => {
      root.render(<RootWorkerOfflineBanner showTasksLink />);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe('');
  });
});
