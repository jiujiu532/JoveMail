import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { ApiError, type User } from '../../../api';
import { createAppQueryClient } from '../../../lib/queryClient';
import { syncAuthzUser } from '../../../lib/authzGeneration';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import type { MeResponse } from '../../../types';
import * as exportsApi from '../../exports/api';
import type {
  ConsoleTaskDetail,
  ConsoleTaskPage,
  ConsoleTaskSummary,
  TaskStreamPayload,
} from '../../tasks';
import { AdminTasksPage } from './AdminTasksPage';

type StreamController = {
  url: string;
  push: (event: TaskStreamPayload) => void;
  close: () => void;
  fail: (error: Error) => void;
  aborted: () => boolean;
};

const streamState = {
  controllers: [] as StreamController[],
  connectUrls: [] as string[],
};

vi.mock('../../../lib/sse', () => {
  class SSEAuthError extends Error {
    status: number;
    constructor(status: number) {
      super('SSE authentication failed');
      this.name = 'SSEAuthError';
      this.status = status;
    }
  }
  class SSEHttpError extends Error {
    status: number;
    constructor(status: number, message?: string) {
      super(message ?? `SSE failed: ${status}`);
      this.name = 'SSEHttpError';
      this.status = status;
    }
  }
  return {
    SSEAuthError,
    SSEHttpError,
    sseStream: async function* <T>(
      url: string,
      options?: { signal?: AbortSignal; onOpen?: () => void }
    ): AsyncGenerator<T> {
      streamState.connectUrls.push(url);
      const queue: T[] = [];
      let closed = false;
      let failure: Error | null = null;
      let notify: (() => void) | null = null;
      const wake = () => {
        notify?.();
        notify = null;
      };

      const controller: StreamController = {
        url,
        push: (event) => {
          queue.push(event as unknown as T);
          wake();
        },
        close: () => {
          closed = true;
          wake();
        },
        fail: (error) => {
          failure = error;
          wake();
        },
        aborted: () => Boolean(options?.signal?.aborted),
      };
      streamState.controllers.push(controller);
      options?.onOpen?.();

      try {
        while (!options?.signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          if (failure) throw failure;
          if (closed) return;
          await new Promise<void>((resolve) => {
            notify = resolve;
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      } finally {
        const idx = streamState.controllers.indexOf(controller);
        if (idx >= 0) streamState.controllers.splice(idx, 1);
      }
    },
  };
});

function makeAdmin(overrides: Partial<User> = {}): User {
  return {
    id: 50,
    email: 'domains-admin@example.test',
    nickname: 'DomainsAdmin',
    role: 'admin',
    is_root: false,
    enabled: true,
    authz_revision: 3,
    admin_permissions: ['domains', 'orders'],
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

function makeDomainCheckSummary(overrides: Partial<ConsoleTaskSummary> = {}): ConsoleTaskSummary {
  return {
    task_ref: 'admin_domain_check_401',
    side: 'admin',
    kind: 'domain_check',
    source_id: 401,
    title: '域名定时巡检 #401',
    origin: 'system',
    status: 'partial',
    source_status: 'success',
    revision: 2,
    stop_requested: false,
    total: 8,
    processed: 8,
    succeeded: 7,
    failed: 1,
    skipped: 0,
    unknown: 0,
    progress_percent: 100,
    detail_path: '/admin/domains/inspections',
    available_actions: ['view_detail'],
    accepted_at: '2026-12-28T06:00:00Z',
    started_at: '2026-12-28T06:00:00Z',
    finished_at: '2026-12-28T06:00:12Z',
    updated_at: '2026-12-28T06:00:12Z',
    ...overrides,
  };
}

function makeAdminExportSummary(overrides: Partial<ConsoleTaskSummary> = {}): ConsoleTaskSummary {
  return {
    task_ref: 'admin_export_701',
    side: 'admin',
    kind: 'export',
    source_id: 701,
    title: '订单列表导出 #701',
    origin: 'manual',
    status: 'completed',
    source_status: 'completed',
    revision: 3,
    stop_requested: false,
    total: 5000,
    processed: 5000,
    succeeded: 5000,
    failed: 0,
    skipped: 0,
    unknown: 0,
    progress_percent: 100,
    detail_path: '/admin/billing/orders',
    available_actions: ['view_detail', 'download'],
    file_status: 'ready',
    expires_at: new Date(Date.now() + 6 * 3600_000).toISOString(),
    dataset: 'admin_orders',
    format: 'xlsx',
    artifact_filename: 'admin_orders_701.xlsx',
    artifact_size_bytes: 204800,
    accepted_at: '2026-12-29T10:00:00Z',
    started_at: '2026-12-29T10:00:02Z',
    finished_at: '2026-12-29T10:00:15Z',
    updated_at: '2026-12-29T10:00:15Z',
    ...overrides,
  };
}

const ok = (data: unknown) => Response.json({ success: true, data });

async function waitForCondition(check: () => boolean, attempts = 30) {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });
  }
}

describe('AdminTasksPage (A02)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    streamState.controllers.length = 0;
    streamState.connectUrls.length = 0;
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '/admin/tasks');
    useAppStore.setState({ language: 'zh-CN' });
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
          <AdminTasksPage reconnectBaseDelayMs={20} />
        </QueryClientProvider>
      );
    });
    return queryClient;
  }

  it('shows cross-admin shared domain inspections strictly read-only with zero personal tasks and no stop/retry buttons', async () => {
    const requestedUrls: string[] = [];
    const navigateSpy = vi.fn(() => true);
    useAppStore.setState({ navigatePath: navigateSpy });

    const pageData: ConsoleTaskPage = {
      items: [makeDomainCheckSummary()],
      page: 1,
      per_page: 50,
      total: 1,
      total_pages: 1,
      summary: { total: 1, active: 0, completed: 0, attention: 1, stopped: 0 },
    };
    const detailData: ConsoleTaskDetail = {
      ...makeDomainCheckSummary(),
      detail: {
        trigger: 'scheduled',
        origin: 'system',
        total: 8,
        checked: 8,
        passed: 7,
        failed: 1,
        recent_records: [
          {
            id: 9001,
            domain_id: 12,
            domain: 'mx.example.test',
            expected_mx: 'mail.example.test',
            mx_verified: true,
            wildcard_ok: true,
            status: 'ok',
            duration_ms: 42,
            created_at: '2026-12-28T06:00:05Z',
          },
        ],
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);
      if (url.startsWith('/api/admin/tasks?')) return ok(pageData);
      if (url === '/api/admin/tasks/admin_domain_check_401') return ok(detailData);
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountPage(makeAdmin());
    await waitForCondition(() => Boolean(container.querySelector('[data-task-view-detail="admin_domain_check_401"]')));

    // 仅请求管理端接口与管理流，绝不请求任何个人任务接口
    expect(requestedUrls.some((u) => u.startsWith('/api/admin/tasks?'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/api/app/tasks'))).toBe(false);
    expect(streamState.connectUrls).toEqual(['/api/admin/tasks/stream']);

    expect(container.textContent).toContain('域名定时巡检 #401');
    expect(container.querySelector('[data-task-stop]')).toBeNull();

    // 打开巡检详情抽屉：确认逐域 MX 记录、只读提示、跳转巡检页按钮，且绝无停止/重试按钮
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="admin_domain_check_401"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-domain-check-readonly="true"]')));

    expect(document.body.querySelector('[data-domain-check-readonly="true"]')).not.toBeNull();
    expect(document.body.textContent).toContain('mx.example.test');
    expect(document.body.querySelector('[data-task-drawer-stop="true"]')).toBeNull();

    const drawerButtons = Array.from(document.body.querySelectorAll('[data-task-detail-drawer] button')).map(
      (btn) => btn.textContent || ''
    );
    expect(drawerButtons.some((label) => label.includes('停止') || label.includes('重试'))).toBe(false);

    const openInspectionBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('前往巡检页')
    );
    expect(openInspectionBtn).toBeDefined();
    await act(async () => {
      openInspectionBtn!.click();
    });
    expect(navigateSpy).toHaveBeenCalledWith('/admin/domains/inspections');
  });

  it('renders clear empty state with zero domain inspection requests when admin lacks domains permission', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      throw new Error(`Should not fetch without visible sources: ${String(input)}`);
    });

    mountPage(
      makeAdmin({
        admin_permissions: ['orders'],
      })
    );
    await waitForCondition(() => Boolean(container.querySelector('[data-admin-tasks-no-sources="true"]')));

    expect(container.querySelector('[data-admin-tasks-no-sources="true"]')).not.toBeNull();
    expect(container.textContent).toContain('当前账号暂无可见的站点任务来源');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(streamState.connectUrls).toEqual([]);
  });

  it('closes open detail drawer, clears admin-tasks cache, and aborts stream upon dynamic revocation', async () => {
    const adminWithDomains = makeAdmin({
      authz_revision: 3,
      admin_permissions: ['domains', 'orders'],
    });
    const adminRevokedDomains = makeAdmin({
      authz_revision: 4,
      admin_permissions: ['orders'],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith('/api/admin/tasks?')) {
        return ok({
          items: [makeDomainCheckSummary()],
          page: 1,
          per_page: 50,
          total: 1,
          total_pages: 1,
          summary: { total: 1, active: 0, completed: 0, attention: 1, stopped: 0 },
        } satisfies ConsoleTaskPage);
      }
      if (url === '/api/admin/tasks/admin_domain_check_401') {
        return ok({
          ...makeDomainCheckSummary(),
          detail: {
            trigger: 'scheduled',
            origin: 'system',
            total: 8,
            checked: 8,
            passed: 7,
            failed: 1,
            recent_records: [],
          },
        } satisfies ConsoleTaskDetail);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const queryClient = mountPage(adminWithDomains);
    await waitForCondition(() => Boolean(container.querySelector('[data-task-view-detail="admin_domain_check_401"]')));

    // 打开详情抽屉并确认已写入 admin-tasks 缓存
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="admin_domain_check_401"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-task-detail-drawer="admin_domain_check_401"]')));
    expect(document.body.querySelector('[data-task-detail-drawer="admin_domain_check_401"]')).not.toBeNull();
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.tasksRoot }).length).toBeGreaterThan(0);

    const activeController = streamState.controllers[0];
    expect(activeController).toBeDefined();

    // 1. 流推送 authz_changed 事件 -> 立即中止流并关闭抽屉
    await act(async () => {
      activeController.push({
        reason: 'authorization_changed',
        authz_revision: 4,
      });
    });
    await waitForCondition(() => activeController.aborted() && document.body.querySelector('[data-task-detail-drawer]') === null);
    expect(activeController.aborted()).toBe(true);
    expect(document.body.querySelector('[data-task-detail-drawer]')).toBeNull();

    // 2. 更新 ['me'] 快照撤掉 domains 权限 -> 页面立即切为无可见来源空态且 admin-tasks 缓存清空
    await act(async () => {
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: adminRevokedDomains });
      syncAuthzUser(queryClient, adminRevokedDomains);
    });
    await waitForCondition(
      () =>
        Boolean(container.querySelector('[data-admin-tasks-no-sources="true"]')) &&
        queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.tasksRoot }).length === 0
    );

    expect(container.querySelector('[data-admin-tasks-no-sources="true"]')).not.toBeNull();
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.tasksRoot })).toHaveLength(0);
  });

  it('R2-H2: partial revocation (domains revoked, orders kept) with active me observer and in-flight /api/admin/tasks discards late response, clears admin-tasks cache, and closes drawer', async () => {
    let currentAdmin = makeAdmin({
      authz_revision: 3,
      admin_permissions: ['domains', 'orders'],
    });
    let listFetchCount = 0;
    let resolveInFlightAdminTasks!: (response: Response) => void;

    const queryClient = createAppQueryClient();
    const meObserver = new QueryObserver<MeResponse>(queryClient, {
      queryKey: queryKeys.me,
      queryFn: async () => ({ installed: true, user: currentAdmin }),
      retry: false,
    });
    const unsubMe = meObserver.subscribe(() => {});
    await meObserver.refetch();

    // 预置仍有权的 orders 缓存，用于验证局部撤权不误伤 orders
    queryClient.setQueryData(['admin-orders', 'all', 1, 50], { items: [{ id: 88 }] });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith('/api/admin/tasks?')) {
        listFetchCount += 1;
        if (listFetchCount === 1) {
          return ok({
            items: [makeDomainCheckSummary()],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: { total: 1, active: 0, completed: 0, attention: 1, stopped: 0 },
          } satisfies ConsoleTaskPage);
        }
        // 第 2 次列表请求在途挂起（故意忽略 AbortSignal，验证 authzGeneration 拦截丢弃）
        return new Promise<Response>((resolve) => {
          resolveInFlightAdminTasks = resolve;
        });
      }
      if (url === '/api/admin/tasks/admin_domain_check_401') {
        return ok({
          ...makeDomainCheckSummary(),
          detail: {
            trigger: 'scheduled',
            origin: 'system',
            total: 8,
            checked: 8,
            passed: 7,
            failed: 1,
            recent_records: [],
          },
        } satisfies ConsoleTaskDetail);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AdminTasksPage reconnectBaseDelayMs={20} />
        </QueryClientProvider>
      );
    });

    await waitForCondition(() => Boolean(container.querySelector('[data-task-view-detail="admin_domain_check_401"]')));

    // 打开巡检详情抽屉
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="admin_domain_check_401"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-task-detail-drawer="admin_domain_check_401"]')));

    // 触发第 2 次 /api/admin/tasks 请求使其处于飞行中
    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]');
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn!.click();
    });
    await waitForCondition(() => listFetchCount === 2 && typeof resolveInFlightAdminTasks === 'function');

    // 撤掉 domains 权限（保留 orders），经由流推送 authz_changed 驱动 ['me'] 活跃 observer 重核
    currentAdmin = makeAdmin({
      authz_revision: 4,
      admin_permissions: ['orders'],
    });
    const activeController = streamState.controllers[0];
    expect(activeController).toBeDefined();

    await act(async () => {
      activeController.push({
        reason: 'authorization_changed',
        authz_revision: 4,
      });
    });

    await waitForCondition(
      () =>
        activeController.aborted() &&
        document.body.querySelector('[data-task-detail-drawer]') === null &&
        Boolean(container.querySelector('[data-admin-tasks-no-sources="true"]')) &&
        queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.tasksRoot }).length === 0
    );

    // 迟到的在途 /api/admin/tasks 响应此时返回：必须被彻底丢弃，绝不写回缓存
    await act(async () => {
      resolveInFlightAdminTasks(
        ok({
          items: [makeDomainCheckSummary({ title: '已失权迟到巡检' })],
          page: 1,
          per_page: 50,
          total: 1,
          total_pages: 1,
          summary: { total: 1, active: 0, completed: 0, attention: 1, stopped: 0 },
        } satisfies ConsoleTaskPage)
      );
      await new Promise((resolve) => window.setTimeout(resolve, 30));
    });

    expect(document.body.querySelector('[data-task-detail-drawer]')).toBeNull();
    expect(container.querySelector('[data-admin-tasks-no-sources="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain('已失权迟到巡检');
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.admin.tasksRoot })).toHaveLength(0);
    // 保留仍有权的 orders 缓存
    expect(queryClient.getQueryData(['admin-orders', 'all', 1, 50])).toEqual({ items: [{ id: 88 }] });

    unsubMe();
  });

  it('T16: allows orders + exports admin (without domains) into A02, separates completed/expired statuses, downloads via downloadConsoleExport, and invalidates cache on 410', async () => {
    let listFetchCount = 0;
    const errorToastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'err');
    const successToastSpy = vi.spyOn(toast, 'success').mockImplementation(() => 'ok');
    const downloadSpy = vi
      .spyOn(exportsApi, 'downloadConsoleExport')
      .mockResolvedValueOnce({
        filename: 'admin_orders_701.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: 204800,
      })
      .mockRejectedValueOnce(new ApiError('Export file expired', 410));

    const readyTask = makeAdminExportSummary();
    const expiredTask = makeAdminExportSummary({
      task_ref: 'admin_export_702',
      source_id: 702,
      title: '订单列表导出 #702',
      status: 'completed',
      file_status: 'expired',
      expires_at: '2026-12-28T09:00:00Z',
      available_actions: ['view_detail'],
      artifact_filename: 'admin_orders_702.xlsx',
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith('/api/admin/tasks?')) {
        listFetchCount += 1;
        return ok({
          items: [readyTask, expiredTask],
          page: 1,
          per_page: 50,
          total: 2,
          total_pages: 1,
          summary: { total: 2, active: 0, completed: 2, attention: 0, stopped: 0 },
        } satisfies ConsoleTaskPage);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 仅有 orders + exports，无 domains 权限 -> 必须正常进入 A02
    mountPage(
      makeAdmin({
        admin_permissions: ['orders', 'exports'],
      })
    );
    await waitForCondition(() => Boolean(container.querySelector('[data-task-download="admin_export_701"]')));

    expect(container.querySelector('[data-admin-tasks-no-sources="true"]')).toBeNull();
    expect(streamState.connectUrls).toEqual(['/api/admin/tasks/stream']);

    // A02 类型筛选仅展示当前有权看到的管理任务分类（export，不含 domain_check）
    const kindTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="类型"]');
    expect(kindTrigger).not.toBeNull();
    await act(async () => {
      kindTrigger!.click();
    });
    const optionTexts = Array.from(document.body.querySelectorAll('[role="option"]')).map(
      (el) => el.textContent || ''
    );
    expect(optionTexts).toContain('数据导出');
    expect(optionTexts).not.toContain('域名巡检');
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    // 校验任务终态与文件状态严格分离：已完成 + 可下载 / 已完成 + 文件已过期
    expect(container.querySelector('[data-task-file-status="ready"]')?.textContent).toContain('可下载');
    expect(container.querySelector('[data-task-file-status="expired"]')?.textContent).toContain('文件已过期');
    expect(container.querySelector('[data-task-download="admin_export_701"]')).not.toBeNull();
    expect(container.querySelector('[data-task-download="admin_export_702"]')).toBeNull();
    expect(container.querySelector('[data-task-stop]')).toBeNull();

    // 绝不渲染重试/续跑按钮
    const buttonLabels = Array.from(container.querySelectorAll('button')).map(
      (b) => b.textContent || ''
    );
    expect(buttonLabels.some((label) => label.includes('重试') || label.includes('续跑'))).toBe(false);

    // 1. 可下载项点击调用受控 downloadConsoleExport
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-download="admin_export_701"]')?.click();
    });
    await waitForCondition(() => downloadSpy.mock.calls.length === 1);
    expect(downloadSpy).toHaveBeenCalledWith('admin', '701', {
      fallbackFilename: 'admin_orders_701.xlsx',
    });
    expect(successToastSpy).toHaveBeenCalled();

    // 2. 再次点击触发 HTTP 410：立即弹出过期错误提示并失效当前任务中心缓存触发补读
    const fetchesBefore410 = listFetchCount;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-download="admin_export_701"]')?.click();
    });
    await waitForCondition(() => listFetchCount > fetchesBefore410);
    expect(errorToastSpy).toHaveBeenCalled();
    expect(listFetchCount).toBeGreaterThan(fetchesBefore410);
  });

  it('T16: keeps no-visible-sources empty state when admin lacks both domains and exports or holds exports without any business permission', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      throw new Error(`Should not fetch without visible sources: ${String(input)}`);
    });

    // 仅持有 exports 但无任何业务管理权 -> hasAdminPermission 返回 false -> 无可见来源
    mountPage(
      makeAdmin({
        admin_permissions: ['exports'],
      })
    );
    await waitForCondition(() => Boolean(container.querySelector('[data-admin-tasks-no-sources="true"]')));

    expect(container.querySelector('[data-admin-tasks-no-sources="true"]')).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(streamState.connectUrls).toEqual([]);
  });

  it('T17: shows root worker offline banner on A02 (without self-link) for root while non-root admin makes zero /api/admin/workers/status requests', async () => {
    const rootRequestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      rootRequestedUrls.push(url);
      if (url === '/api/admin/workers/status') {
        return ok({
          checked_at: '2026-12-30T10:00:00Z',
          has_external_roles: true,
          has_offline_external_roles: true,
          offline_roles: ['export', 'refresh'],
          roles: [
            {
              role: 'export',
              mode: 'external',
              config_epoch: 2,
              online: false,
              healthy_instances: 0,
              draining_instances: 0,
              waiting_jobs: 4,
            },
            {
              role: 'refresh',
              mode: 'external',
              config_epoch: 2,
              online: false,
              healthy_instances: 0,
              draining_instances: 0,
              waiting_jobs: 2,
            },
          ],
        });
      }
      if (url.startsWith('/api/admin/tasks?')) {
        return ok({
          items: [makeDomainCheckSummary()],
          page: 1,
          per_page: 50,
          total: 1,
          total_pages: 1,
          summary: { total: 1, active: 0, completed: 0, attention: 1, stopped: 0 },
        } satisfies ConsoleTaskPage);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. 站长 Root 访问 A02：看到离线告警条且无自跳链接
    mountPage(
      makeAdmin({
        id: 1,
        email: 'root@example.test',
        is_root: true,
        admin_permissions: [],
      })
    );
    await waitForCondition(
      () =>
        Boolean(container.querySelector('[data-root-worker-offline-banner="true"]')) &&
        Boolean(container.querySelector('[data-task-view-detail="admin_domain_check_401"]'))
    );

    expect(rootRequestedUrls).toContain('/api/admin/workers/status');
    const banner = container.querySelector('[data-root-worker-offline-banner="true"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('后台数据导出');
    expect(banner?.textContent).toContain('外部邮箱刷新');
    expect(banner?.textContent).toContain('6');
    expect(container.querySelector('[data-root-worker-tasks-link="true"]')).toBeNull();

    // 2. 非 Root 委派管理员（持 domains + orders + exports）访问 A02：绝不请求 /api/admin/workers/status 且零告警 DOM
    const nonRootRequestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      nonRootRequestedUrls.push(url);
      if (url.startsWith('/api/admin/tasks?')) {
        return ok({
          items: [makeDomainCheckSummary(), makeAdminExportSummary()],
          page: 1,
          per_page: 50,
          total: 2,
          total_pages: 1,
          summary: { total: 2, active: 0, completed: 1, attention: 1, stopped: 0 },
        } satisfies ConsoleTaskPage);
      }
      throw new Error(`Unexpected fetch for non-root admin: ${url}`);
    });

    mountPage(
      makeAdmin({
        id: 50,
        is_root: false,
        admin_permissions: ['domains', 'orders', 'exports'],
      })
    );
    await waitForCondition(() => Boolean(container.querySelector('[data-task-view-detail="admin_export_701"]')));

    expect(nonRootRequestedUrls.some((url) => url.includes('/api/admin/workers/status'))).toBe(false);
    expect(container.querySelector('[data-root-worker-offline-banner="true"]')).toBeNull();
  });
});
