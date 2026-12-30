import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { ApiError, type User } from '../api';
import { createAppQueryClient } from '../lib/queryClient';
import { syncAuthzUser } from '../lib/authzGeneration';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import type { MeResponse } from '../types';
import * as exportsApi from '../features/exports/api';
import {
  formatTaskDuration,
  formatTaskLocalDateTime,
  type ConsoleTaskDetail,
  type ConsoleTaskPage,
  type ConsoleTaskSummary,
  type TaskStreamPayload,
} from '../features/tasks';
import { WorkspaceTasksPage } from './WorkspaceTasksPage';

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

vi.mock('../lib/sse', () => {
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

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 7,
    email: 'member@example.test',
    nickname: 'Member',
    role: 'user',
    is_root: false,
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

function makeRefreshSummary(overrides: Partial<ConsoleTaskSummary> = {}): ConsoleTaskSummary {
  return {
    task_ref: 'app_remote_refresh_11',
    side: 'app',
    kind: 'remote_refresh',
    source_id: 11,
    title: 'Outlook 批量刷新 #11',
    family: 'outlook',
    origin: 'manual',
    status: 'waiting_worker',
    source_status: 'waiting_worker',
    revision: 3,
    stop_requested: false,
    total: 10,
    processed: 4,
    succeeded: 2,
    failed: 1,
    skipped: 0,
    unknown: 1,
    progress_percent: 40,
    detail_path: '/app/external-accounts',
    available_actions: ['view_detail', 'stop'],
    accepted_at: '2026-12-28T10:00:00Z',
    started_at: '2026-12-28T10:00:02Z',
    finished_at: null,
    updated_at: '2026-12-28T10:01:00Z',
    ...overrides,
  };
}

function makeImportSummary(overrides: Partial<ConsoleTaskSummary> = {}): ConsoleTaskSummary {
  return {
    task_ref: 'app_remote_import_22',
    side: 'app',
    kind: 'remote_import',
    source_id: 22,
    title: 'Gmail 批量导入 #22',
    family: 'gmail',
    origin: 'manual',
    status: 'stopped',
    source_status: 'stopped',
    revision: 4,
    stop_requested: true,
    total: 50,
    processed: 30,
    succeeded: 20,
    failed: 4,
    skipped: 6,
    unknown: 0,
    progress_percent: 60,
    detail_path: '/app/external-accounts',
    public_reason: 'IMPORT_NOT_RESUMABLE_RESUBMIT',
    available_actions: ['view_detail'],
    accepted_at: '2026-12-28T09:00:00Z',
    started_at: '2026-12-28T09:00:05Z',
    finished_at: '2026-12-28T09:02:05Z',
    updated_at: '2026-12-28T09:02:05Z',
    ...overrides,
  };
}

function makeBatchSummary(overrides: Partial<ConsoleTaskSummary> = {}): ConsoleTaskSummary {
  return {
    task_ref: 'app_batch_review_33',
    side: 'app',
    kind: 'batch_review',
    source_id: 33,
    title: '发货核对批次',
    origin: 'manual',
    status: 'running',
    source_status: 'running',
    revision: 2,
    stop_requested: false,
    total: 5,
    processed: 2,
    succeeded: 2,
    failed: 0,
    skipped: 0,
    unknown: 0,
    progress_percent: 40,
    round_id: 88,
    check_until: '2026-12-28T12:00:00Z',
    detail_path: '/app/batch-review/33',
    available_actions: ['view_detail', 'stop'],
    accepted_at: '2026-12-28T08:00:00Z',
    started_at: '2026-12-28T08:00:10Z',
    finished_at: null,
    updated_at: '2026-12-28T08:05:00Z',
    ...overrides,
  };
}

function makeAppExportSummary(overrides: Partial<ConsoleTaskSummary> = {}): ConsoleTaskSummary {
  return {
    task_ref: 'app_export_55',
    side: 'app',
    kind: 'export',
    source_id: 55,
    title: '批量核对结果导出 #55',
    origin: 'manual',
    status: 'completed',
    source_status: 'completed',
    revision: 3,
    stop_requested: false,
    total: 1200,
    processed: 1200,
    succeeded: 1200,
    failed: 0,
    skipped: 0,
    unknown: 0,
    progress_percent: 100,
    detail_path: '/app/batch-review/33',
    available_actions: ['view_detail', 'download'],
    file_status: 'ready',
    expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
    dataset: 'app_batch_results',
    format: 'xlsx',
    artifact_filename: 'batch_results_55.xlsx',
    artifact_size_bytes: 51200,
    accepted_at: '2026-12-29T08:00:00Z',
    started_at: '2026-12-29T08:00:01Z',
    finished_at: '2026-12-29T08:00:09Z',
    updated_at: '2026-12-29T08:00:09Z',
    ...overrides,
  };
}

const ok = (data: unknown) => Response.json({ success: true, data });

async function flush(rounds = 15) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function waitForCondition(check: () => boolean, attempts = 30) {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });
  }
}

describe('WorkspaceTasksPage (W02)', () => {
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
    window.history.replaceState(null, '', '/app/tasks');
    useAppStore.setState({ language: 'zh-CN' });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mountPage(user = makeUser(), reconnectBaseDelayMs = 20) {
    const queryClient = createAppQueryClient();
    const mePayload: MeResponse = { installed: true, user };
    queryClient.setQueryData(queryKeys.me, mePayload);
    syncAuthzUser(queryClient, user);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <WorkspaceTasksPage reconnectBaseDelayMs={reconnectBaseDelayMs} />
        </QueryClientProvider>
      );
    });
    return queryClient;
  }

  it('renders server summary stats, supports 50/200/500 page size and manual Q7 search, and never shows universal retry buttons', async () => {
    const requestedUrls: string[] = [];
    const pageData: ConsoleTaskPage = {
      items: [makeRefreshSummary(), makeImportSummary(), makeBatchSummary()],
      page: 1,
      per_page: 50,
      total: 128,
      total_pages: 3,
      summary: {
        total: 128,
        active: 9,
        completed: 100,
        attention: 12,
        stopped: 7,
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);
      if (url.startsWith('/api/app/tasks?')) {
        return ok(pageData);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountPage();
    await waitForCondition(() =>
      Boolean(container.querySelector('[data-stat-key="total"]')?.textContent?.includes('128'))
    );

    // 默认页容量 50
    expect(requestedUrls[0]).toContain('per_page=50');
    // 消费服务端 summary 统计（而非本页 3 条切片）
    expect(container.querySelector('[data-stat-key="total"]')?.textContent).toContain('128');
    expect(container.querySelector('[data-stat-key="active"]')?.textContent).toContain('9');
    expect(container.querySelector('[data-stat-key="completed"]')?.textContent).toContain('100');
    expect(container.querySelector('[data-stat-key="attention"]')?.textContent).toContain('12');
    expect(container.querySelector('[data-stat-key="stopped"]')?.textContent).toContain('7');
    expect(container.textContent).toContain('等待执行节点');

    // 绝不渲染任何万能重试按钮
    const buttonsText = Array.from(container.querySelectorAll('button')).map((b) => b.textContent || '');
    expect(buttonsText.some((label) => label.includes('重试'))).toBe(false);

    // Q7 手动提交搜索：键入草稿不发请求，点击搜索按钮才提交并写入 has_q=1（不含明文关键词）
    const searchInput = container.querySelector<HTMLInputElement>('input.dwb-search-input');
    expect(searchInput).not.toBeNull();
    const countBeforeTyping = requestedUrls.length;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'Outlook');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush(3);
    expect(requestedUrls.length).toBe(countBeforeTyping);

    const submitBtn = container.querySelector<HTMLButtonElement>('[data-search-submit="true"]');
    expect(submitBtn).not.toBeNull();
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    expect(requestedUrls.some((u) => u.includes('q=Outlook'))).toBe(true);
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('Outlook');
  });

  it('merges live stream events without regressing on late revisions and refetches list + open drawer on reconnect onOpen', async () => {
    let listFetchCount = 0;
    let detailFetchCount = 0;
    let currentSummary = makeRefreshSummary({
      revision: 3,
      status: 'running',
      processed: 4,
      progress_percent: 40,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith('/api/app/tasks?')) {
        listFetchCount += 1;
        return ok({
          items: [currentSummary],
          page: 1,
          per_page: 50,
          total: 1,
          total_pages: 1,
          summary: {
            total: 1,
            active: currentSummary.status === 'completed' ? 0 : 1,
            completed: currentSummary.status === 'completed' ? 1 : 0,
            attention: 0,
            stopped: 0,
          },
        } satisfies ConsoleTaskPage);
      }
      if (url === '/api/app/tasks/app_remote_refresh_11') {
        detailFetchCount += 1;
        return ok({
          ...currentSummary,
          detail: {
            family: 'outlook',
            concurrency: 20,
            has_persisted_items: true,
            item_counts: {
              not_started: 0,
              running: 0,
              succeeded: 9,
              failed: 0,
              skipped: 0,
              unknown: 1,
              canceled: 0,
            },
            recent_logs: [],
          },
        } satisfies ConsoleTaskDetail);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountPage(makeUser(), 25);
    await waitForCondition(() => Boolean(container.querySelector('[data-task-view-detail="app_remote_refresh_11"]')));

    expect(streamState.connectUrls).toEqual(['/api/app/tasks/stream']);
    expect(listFetchCount).toBe(1);

    // 打开详情抽屉
    const detailBtn = container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_remote_refresh_11"]');
    expect(detailBtn).not.toBeNull();
    await act(async () => {
      detailBtn!.click();
    });
    await waitForCondition(() => detailFetchCount === 1);
    expect(detailFetchCount).toBe(1);

    // 推送新 revision 终态事件
    currentSummary = makeRefreshSummary({
      revision: 6,
      status: 'completed',
      processed: 10,
      succeeded: 9,
      unknown: 1,
      progress_percent: 100,
      available_actions: ['view_detail'],
    });

    await act(async () => {
      streamState.controllers[0].push({
        side: 'app',
        task_ref: 'app_remote_refresh_11',
        kind: 'remote_refresh',
        revision: 6,
        status: 'completed',
      });
    });
    await waitForCondition(() => Boolean(container.textContent?.includes('已完成')) && listFetchCount >= 2);
    expect(container.textContent).toContain('已完成');
    const fetchesAfterCompleted = listFetchCount;

    // 推送迟到低 revision=4 的 running 事件：绝不倒退也不触发多余补读
    await act(async () => {
      streamState.controllers[0].push({
        side: 'app',
        task_ref: 'app_remote_refresh_11',
        kind: 'remote_refresh',
        revision: 4,
        status: 'running',
      });
    });
    await flush(15);
    expect(container.textContent).toContain('已完成');
    expect(listFetchCount).toBe(fetchesAfterCompleted);

    // 模拟断线并触发受控退避重连：新流 onOpen 后必须补读列表与打开中的详情抽屉
    const listBeforeReconnect = listFetchCount;
    const detailBeforeReconnect = detailFetchCount;
    await act(async () => {
      streamState.controllers[0].fail(new Error('network dropped'));
    });
    await waitForCondition(
      () =>
        streamState.connectUrls.length >= 2 &&
        listFetchCount > listBeforeReconnect &&
        detailFetchCount > detailBeforeReconnect,
      50
    );

    expect(streamState.connectUrls.length).toBe(2);
    expect(listFetchCount).toBeGreaterThan(listBeforeReconnect);
    expect(detailFetchCount).toBeGreaterThan(detailBeforeReconnect);
  });

  it('shows category recovery hints, sends authorized stop calls, navigates batch review, and never calls /stop when closing drawer', async () => {
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    const navigateSpy = vi.fn(() => true);
    useAppStore.setState({ navigatePath: navigateSpy });

    const refreshDetail: ConsoleTaskDetail = {
      ...makeRefreshSummary({ status: 'queued', unknown: 2 }),
      detail: {
        family: 'outlook',
        concurrency: 20,
        has_persisted_items: true,
        item_counts: {
          not_started: 6,
          running: 0,
          succeeded: 2,
          failed: 0,
          skipped: 0,
          unknown: 2,
          canceled: 0,
        },
        recent_logs: [],
      },
    };
    const importDetail: ConsoleTaskDetail = {
      ...makeImportSummary(),
      detail: {
        family: 'gmail',
        verify_live: true,
        concurrency: 5,
        total: 50,
        processed: 30,
        created: 20,
        skipped: 6,
        rejected: 2,
        degraded: 3,
        storage_stopped: 1,
        failed: 2,
        resumable: false,
        resubmit_hint_code: 'IMPORT_NOT_RESUMABLE_RESUBMIT',
        recent_logs: [],
      },
    };
    const batchDetail: ConsoleTaskDetail = {
      ...makeBatchSummary(),
      detail: {
        mode: 'precise',
        duration_minutes: 30,
        round_id: 88,
        check_until: '2026-12-28T12:00:00Z',
        result_counts: {
          total: 5,
          confirmed: 2,
          waiting: 2,
          review: 1,
          missed: 0,
          incomplete: 0,
          stopped: 0,
          pending: 0,
          corrected: 0,
        },
        rounds: [
          {
            id: 88,
            status: 'running',
            started_at: '2026-12-28T08:00:10Z',
            deadline: '2026-12-28T08:30:10Z',
            check_until: '2026-12-28T12:00:00Z',
          },
        ],
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      fetchCalls.push({
        url,
        method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url.startsWith('/api/app/tasks?')) {
        return ok({
          items: [
            makeRefreshSummary({ status: 'queued', unknown: 2 }),
            makeImportSummary(),
            makeBatchSummary(),
          ],
          page: 1,
          per_page: 50,
          total: 3,
          total_pages: 1,
          summary: { total: 3, active: 2, completed: 0, attention: 0, stopped: 1 },
        } satisfies ConsoleTaskPage);
      }
      if (url === '/api/app/tasks/app_remote_refresh_11') return ok(refreshDetail);
      if (url === '/api/app/tasks/app_remote_import_22') return ok(importDetail);
      if (url === '/api/app/tasks/app_batch_review_33') return ok(batchDetail);
      if (url === '/api/remote-connections/refresh-jobs/11/stop?family=outlook' && method === 'POST') {
        return ok({ ok: true, stop_requested: true });
      }
      if (url === '/api/batch-tasks/33/stop' && method === 'POST') {
        return ok({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    mountPage();
    await waitForCondition(() => Boolean(container.querySelector('[data-task-view-detail="app_remote_refresh_11"]')));

    // 1. 打开刷新详情：校验七态、unknown 高亮警示，并按 Esc 关闭抽屉（绝不发 stop！）
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_remote_refresh_11"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-refresh-unknown-warning="true"]')));

    expect(document.body.querySelector('[data-refresh-unknown-warning="true"]')?.textContent).toContain(
      '存在在途未明项，不会自动重跑，请独立核对'
    );
    expect(document.body.querySelector('[data-refresh-state="not_started"]')?.textContent).toContain('6');
    expect(document.body.querySelector('[data-refresh-state="unknown"]')?.textContent).toContain('2');

    // Esc 关闭抽屉，验证未发任何 stop 请求
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await waitForCondition(() => document.body.querySelector('[data-task-detail-drawer]') === null);
    expect(document.body.querySelector('[data-task-detail-drawer]')).toBeNull();
    expect(fetchCalls.some((c) => c.url.includes('/stop'))).toBe(false);

    // 再次打开刷新详情并主动点击受权停止按钮（排队态支持停止）
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_remote_refresh_11"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-task-drawer-stop="true"]')));
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-task-drawer-stop="true"]')?.click();
    });
    await waitForCondition(() =>
      fetchCalls.some(
        (c) =>
          c.method === 'POST' &&
          c.url === '/api/remote-connections/refresh-jobs/11/stop?family=outlook'
      )
    );
    expect(
      fetchCalls.some(
        (c) =>
          c.method === 'POST' &&
          c.url === '/api/remote-connections/refresh-jobs/11/stop?family=outlook'
      )
    ).toBe(true);

    // 点击关闭按钮关闭抽屉，不再产生额外 stop
    const stopCallsAfterRefreshStop = fetchCalls.filter((c) => c.url.includes('/stop')).length;
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')?.click();
    });
    await waitForCondition(() => document.body.querySelector('[data-task-detail-drawer]') === null);
    expect(fetchCalls.filter((c) => c.url.includes('/stop')).length).toBe(stopCallsAfterRefreshStop);

    // 2. 打开导入详情：校验不可续跑提示与子集标注，绝无重跑/重试按钮
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_remote_import_22"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-import-not-resumable="true"]')));
    const importNotice = document.body.querySelector('[data-import-not-resumable="true"]')?.textContent ?? '';
    expect(importNotice).toContain('导入任务不保存待导入凭据');
    expect(importNotice).toContain('重新提交原文件');
    expect(document.body.querySelector('[data-import-metric="degraded"]')?.textContent).toContain('子集');
    expect(document.body.querySelector('[data-import-metric="storage_stopped"]')?.textContent).toContain('子集');
    expect(document.body.querySelector('[data-task-drawer-stop="true"]')).toBeNull();

    // 点击遮罩关闭抽屉
    await act(async () => {
      const backdrop = document.body.querySelector<HTMLDivElement>('.modal-backdrop');
      backdrop?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    await waitForCondition(() => document.body.querySelector('[data-task-detail-drawer]') === null);
    expect(document.body.querySelector('[data-task-detail-drawer]')).toBeNull();

    // 3. 打开批量核对详情：验证 round_id 停止载荷以及直达 D02 按钮
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_batch_review_33"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-task-drawer-stop="true"]')));
    expect(document.body.textContent).toContain('#88');

    // 点击停止按钮，校验必须带 { round_id: 88 }
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-task-drawer-stop="true"]')?.click();
    });
    await waitForCondition(() =>
      fetchCalls.some((c) => c.method === 'POST' && c.url === '/api/batch-tasks/33/stop')
    );
    const batchStopCall = fetchCalls.find(
      (c) => c.method === 'POST' && c.url === '/api/batch-tasks/33/stop'
    );
    expect(batchStopCall).toBeDefined();
    expect(JSON.parse(batchStopCall!.body || '{}')).toEqual({ round_id: 88 });

    // 点击前往核对页按钮 -> 跳转 /app/batch-review/33
    const openBatchBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('前往核对页')
    );
    expect(openBatchBtn).toBeDefined();
    await act(async () => {
      openBatchBtn!.click();
    });
    expect(navigateSpy).toHaveBeenCalledWith('/app/batch-review/33');
  });

  it('marks stats unavailable with dashes and omits pagination totalItems on API error', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return Response.json({ success: false, error: 'backend unavailable' }, { status: 500 });
    });

    mountPage();
    await flush();

    expect(container.querySelector('[data-stats-unavailable="true"]')).not.toBeNull();
    expect(container.querySelector('[data-stat-key="total"]')?.textContent).toContain('—');
    expect(container.querySelector('.pagination-total')).toBeNull();
  });

  it('R2-H1: does not regress task row back to running when a delayed stale list response arrives after SSE advanced it to terminal', async () => {
    let fetchAttempt = 0;
    let resolveDelayedStaleList!: (response: Response) => void;

    const initialRunning = makeRefreshSummary({
      revision: 3,
      status: 'running',
      processed: 4,
      progress_percent: 40,
      available_actions: ['view_detail', 'stop'],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith('/api/app/tasks?')) {
        fetchAttempt += 1;
        if (fetchAttempt === 1) {
          return ok({
            items: [initialRunning],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: { total: 1, active: 1, completed: 0, attention: 0, stopped: 0 },
          } satisfies ConsoleTaskPage);
        }
        // 第 2 次列表查询延迟返回旧态 revision=3, running
        return new Promise<Response>((resolve) => {
          resolveDelayedStaleList = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountPage();
    await waitForCondition(() => Boolean(container.textContent?.includes('执行中')));
    expect(fetchAttempt).toBe(1);

    // 主动点击刷新按钮，发起在途的第 2 次列表查询
    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]');
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn!.click();
    });
    await waitForCondition(() => fetchAttempt === 2 && typeof resolveDelayedStaleList === 'function');

    // 第 2 次列表查询尚未返回时，流事件将任务推进到更高 revision=6 的终态 completed
    await act(async () => {
      streamState.controllers[0].push({
        side: 'app',
        task_ref: 'app_remote_refresh_11',
        kind: 'remote_refresh',
        revision: 6,
        status: 'completed',
      });
    });
    await waitForCondition(() => Boolean(container.textContent?.includes('已完成')));
    expect(container.textContent).toContain('已完成');

    // 延迟的旧列表响应（revision=3, running）此时到达：绝不能把页面行倒退回「执行中」
    await act(async () => {
      resolveDelayedStaleList(
        ok({
          items: [initialRunning],
          page: 1,
          per_page: 50,
          total: 1,
          total_pages: 1,
          summary: { total: 1, active: 1, completed: 0, attention: 0, stopped: 0 },
        } satisfies ConsoleTaskPage)
      );
    });
    await flush(15);

    expect(container.textContent).toContain('已完成');
    expect(container.textContent).not.toContain('执行中');
    expect(container.querySelector('[data-task-stop="app_remote_refresh_11"]')).toBeNull();
  });

  it.each([401, 403, 404])(
    'R2-M1: permanently stops stream on HTTP %i and issues zero extra fetches on online or visibilitychange',
    async (statusCode) => {
      let listFetchCount = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.startsWith('/api/app/tasks?')) {
          listFetchCount += 1;
          return ok({
            items: [makeRefreshSummary()],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: { total: 1, active: 1, completed: 0, attention: 0, stopped: 0 },
          } satisfies ConsoleTaskPage);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      mountPage(makeUser(), 15);
      await waitForCondition(() => listFetchCount === 1 && streamState.controllers.length === 1);

      const controller = streamState.controllers[0];
      const permanentErr = Object.assign(new Error(`SSE failed: ${statusCode}`), {
        name: statusCode === 401 ? 'SSEAuthError' : 'SSEHttpError',
        status: statusCode,
      });

      await act(async () => {
        controller.fail(permanentErr);
      });
      await waitForCondition(() => controller.aborted());
      expect(controller.aborted()).toBe(true);

      const fetchesAfterStop = listFetchCount;
      const connectsAfterStop = streamState.connectUrls.length;

      // 永久停流后触发 online 与 visibilitychange(visible)：绝不能补发请求或重连
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((resolve) => window.setTimeout(resolve, 60));
      });

      expect(listFetchCount).toBe(fetchesAfterStop);
      expect(streamState.connectUrls.length).toBe(connectsAfterStop);
    }
  );

  it('R2-L2 & R2-L3: renders en-US copy, en-US local datetime/duration formatting, and explicit batch review modes', async () => {
    useAppStore.setState({ language: 'en-US' });

    const importTask = makeImportSummary({
      accepted_at: '2026-12-28T09:00:00Z',
      started_at: '2026-12-28T09:00:05Z',
      finished_at: '2026-12-28T09:02:05Z',
    });
    const batchTask = makeBatchSummary();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith('/api/app/tasks?')) {
        return ok({
          items: [makeRefreshSummary(), importTask, batchTask],
          page: 1,
          per_page: 50,
          total: 3,
          total_pages: 1,
          summary: { total: 3, active: 2, completed: 0, attention: 0, stopped: 1 },
        } satisfies ConsoleTaskPage);
      }
      if (url === '/api/app/tasks/app_batch_review_33') {
        return ok({
          ...batchTask,
          detail: {
            mode: '',
            duration_minutes: 30,
            round_id: 88,
            check_until: '2026-12-28T12:00:00Z',
            result_counts: {
              total: 5,
              confirmed: 2,
              waiting: 2,
              review: 1,
              missed: 0,
              incomplete: 0,
              stopped: 0,
              pending: 0,
              corrected: 0,
            },
            rounds: [],
          },
        } satisfies ConsoleTaskDetail);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountPage();
    await waitForCondition(() => Boolean(container.textContent?.includes('Waiting for worker')));

    // 英文标题、统计标签与状态/类型文案
    expect(container.textContent).toContain('Task Center');
    expect(container.querySelector('[data-stat-key="total"]')?.textContent).toContain('Total');
    expect(container.querySelector('[data-stat-key="active"]')?.textContent).toContain('Active');
    expect(container.querySelector('[data-stat-key="completed"]')?.textContent).toContain('Completed');
    expect(container.querySelector('[data-stat-key="attention"]')?.textContent).toContain('Attention');
    expect(container.querySelector('[data-stat-key="stopped"]')?.textContent).toContain('Stopped');
    expect(container.textContent).toContain('Remote refresh');
    expect(container.textContent).toContain('Waiting for worker');
    expect(container.textContent).toContain('Details');
    expect(container.textContent).toContain('Stop task');

    // 英文时间与耗时格式化断言
    const expectedAccepted = formatTaskLocalDateTime(importTask.accepted_at, 'en-US');
    const expectedDuration = formatTaskDuration(importTask.started_at, importTask.finished_at, 'en-US');
    expect(expectedDuration).toBe('2m');
    expect(container.textContent).toContain(expectedAccepted);
    expect(container.textContent).toContain(expectedDuration);

    // 打开核对详情抽屉：空 mode 显式回退为 "—"，绝不误显 "Precise"
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_batch_review_33"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-batch-count="total"]')));
    const drawerText = document.body.querySelector('[data-task-detail-drawer="app_batch_review_33"]')?.textContent ?? '';
    expect(drawerText).toContain('Review Rounds & Result Counts');
    expect(drawerText).toContain('Mode: —');
    expect(drawerText).not.toContain('Mode: Precise');
  });

  it('T16: supports export kind filter and renders ExportDetailSection for ready, expired, interrupted, and revoked exports with controlled download', async () => {
    const requestedUrls: string[] = [];
    let listFetchCount = 0;
    let readyDetailFetchCount = 0;
    const errorToastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'err');
    const successToastSpy = vi.spyOn(toast, 'success').mockImplementation(() => 'ok');
    const downloadSpy = vi
      .spyOn(exportsApi, 'downloadConsoleExport')
      .mockResolvedValueOnce({
        filename: 'batch_results_55.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: 51200,
      })
      .mockRejectedValueOnce(new ApiError('Export file expired', 410));

    const readyExport = makeAppExportSummary();
    const expiredExport = makeAppExportSummary({
      task_ref: 'app_export_56',
      source_id: 56,
      title: '批量核对结果导出 #56',
      status: 'completed',
      file_status: 'expired',
      expires_at: '2026-12-28T08:00:09Z',
      available_actions: ['view_detail'],
      public_reason: 'EXPORT_FILE_EXPIRED',
      artifact_filename: 'batch_results_56.csv',
      format: 'csv',
    });
    const interruptedExport = makeAppExportSummary({
      task_ref: 'app_export_57',
      source_id: 57,
      title: '批量核对结果导出 #57',
      status: 'failed',
      source_status: 'interrupted',
      processed: 600,
      succeeded: 600,
      progress_percent: 50,
      file_status: 'none',
      expires_at: null,
      available_actions: ['view_detail'],
      public_reason: 'EXPORT_GENERATION_INTERRUPTED',
      artifact_filename: undefined,
      artifact_size_bytes: undefined,
    });
    const parentDeletedExport = makeAppExportSummary({
      task_ref: 'app_export_58',
      source_id: 58,
      title: '批量核对结果导出 #58',
      status: 'completed',
      file_status: 'revoked',
      available_actions: ['view_detail'],
      public_reason: 'EXPORT_PARENT_DELETED',
    });

    const readyDetail: ConsoleTaskDetail = {
      ...readyExport,
      detail: {
        export_id: '55',
        dataset: 'app_batch_results',
        format: 'xlsx',
        scope_mode: 'matching',
        row_count: 1200,
        written_rows: 1200,
        file_status: 'ready',
        artifact_filename: 'batch_results_55.xlsx',
        artifact_size_bytes: 51200,
        retention_hours: 24,
        expires_at: readyExport.expires_at,
        download_path: '/api/app/exports/55/download',
        downloadable: true,
        reason_code: '',
        resumable: false,
      },
    };
    const expiredDetail: ConsoleTaskDetail = {
      ...expiredExport,
      detail: {
        export_id: '56',
        dataset: 'app_batch_results',
        format: 'csv',
        scope_mode: 'selected',
        row_count: 25,
        written_rows: 25,
        file_status: 'expired',
        artifact_filename: 'batch_results_56.csv',
        artifact_size_bytes: 4096,
        retention_hours: 24,
        expires_at: expiredExport.expires_at,
        downloadable: false,
        reason_code: 'EXPORT_FILE_EXPIRED',
        resumable: false,
      },
    };
    const interruptedDetail: ConsoleTaskDetail = {
      ...interruptedExport,
      detail: {
        export_id: '57',
        dataset: 'app_batch_results',
        format: 'xlsx',
        scope_mode: 'matching',
        row_count: 1200,
        written_rows: 600,
        file_status: 'none',
        retention_hours: 24,
        expires_at: null,
        downloadable: false,
        reason_code: 'EXPORT_GENERATION_INTERRUPTED',
        resumable: false,
      },
    };
    const parentDeletedDetail: ConsoleTaskDetail = {
      ...parentDeletedExport,
      detail: {
        export_id: '58',
        dataset: 'app_batch_results',
        format: 'xlsx',
        scope_mode: 'matching',
        row_count: 1200,
        written_rows: 1200,
        file_status: 'revoked',
        downloadable: false,
        reason_code: 'EXPORT_PARENT_DELETED',
        resumable: false,
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);
      if (url.startsWith('/api/app/tasks?')) {
        listFetchCount += 1;
        return ok({
          items: [readyExport, expiredExport, interruptedExport, parentDeletedExport],
          page: 1,
          per_page: 50,
          total: 4,
          total_pages: 1,
          summary: { total: 4, active: 0, completed: 3, attention: 1, stopped: 0 },
        } satisfies ConsoleTaskPage);
      }
      if (url === '/api/app/tasks/app_export_55') {
        readyDetailFetchCount += 1;
        return ok(readyDetail);
      }
      if (url === '/api/app/tasks/app_export_56') return ok(expiredDetail);
      if (url === '/api/app/tasks/app_export_57') return ok(interruptedDetail);
      if (url === '/api/app/tasks/app_export_58') return ok(parentDeletedDetail);
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountPage();
    await waitForCondition(() => Boolean(container.querySelector('[data-task-view-detail="app_export_55"]')));

    // 1. W02 类型筛选包含「数据导出」并向后端传 kind=export
    const kindTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="类型"]');
    expect(kindTrigger).not.toBeNull();
    await act(async () => {
      kindTrigger!.click();
    });
    const exportOption = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('数据导出')
    );
    expect(exportOption).toBeDefined();
    await act(async () => {
      exportOption!.click();
    });
    await waitForCondition(
      () =>
        requestedUrls.some((u) => u.includes('kind=export')) &&
        Boolean(container.querySelector('[data-task-view-detail="app_export_55"]'))
    );
    expect(requestedUrls.some((u) => u.includes('kind=export'))).toBe(true);

    // 2. 打开可下载导出详情：校验完整字段、受控下载按钮、绝无 <a href> 直链或重试按钮
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_export_55"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-export-detail-section="true"]')));

    const drawerEl = document.body.querySelector('[data-task-detail-drawer="app_export_55"]')!;
    expect(drawerEl.querySelector('[data-export-meta="dataset"]')?.textContent).toContain('批量核对结果');
    expect(drawerEl.querySelector('[data-export-meta="format"]')?.textContent).toContain('XLSX');
    expect(drawerEl.querySelector('[data-export-meta="scope_mode"]')?.textContent).toContain('当前筛选');
    expect(drawerEl.querySelector('[data-export-meta="rows"]')?.textContent).toContain('1,200 / 1,200');
    expect(drawerEl.querySelector('[data-export-meta="filename"]')?.textContent).toContain('batch_results_55.xlsx');
    expect(drawerEl.querySelector('[data-export-meta="size"]')?.textContent).toContain('50.0 KB');
    expect(drawerEl.querySelector('[data-export-meta="expires_at"]')?.textContent).toContain('保留 24 小时');
    expect(drawerEl.querySelector('[data-export-detail-file-status="ready"]')?.textContent).toContain('可下载');
    expect(drawerEl.querySelectorAll('a[href]')).toHaveLength(0);
    expect(drawerEl.textContent).not.toContain('/api/app/exports/55/download');

    const drawerDownloadBtn = drawerEl.querySelector<HTMLButtonElement>('[data-export-drawer-download="true"]');
    expect(drawerDownloadBtn).not.toBeNull();
    expect(drawerDownloadBtn?.textContent).toContain('下载文件');

    // 点击受控下载 -> 走 downloadConsoleExport
    await act(async () => {
      drawerDownloadBtn!.click();
    });
    await waitForCondition(() => downloadSpy.mock.calls.length === 1);
    expect(downloadSpy).toHaveBeenCalledWith('app', '55', {
      fallbackFilename: 'batch_results_55.xlsx',
    });
    expect(successToastSpy).toHaveBeenCalled();

    // 再次点击下载返回 410 -> 失效详情与列表缓存并弹出提示
    const detailFetchesBefore410 = readyDetailFetchCount;
    const listFetchesBefore410 = listFetchCount;
    await act(async () => {
      drawerDownloadBtn!.click();
    });
    await waitForCondition(
      () => readyDetailFetchCount > detailFetchesBefore410 && listFetchCount > listFetchesBefore410
    );
    expect(errorToastSpy).toHaveBeenCalled();
    expect(readyDetailFetchCount).toBeGreaterThan(detailFetchesBefore410);
    expect(listFetchCount).toBeGreaterThan(listFetchesBefore410);

    // 关闭抽屉（绝不发 stop）
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')?.click();
    });
    await waitForCondition(() => document.body.querySelector('[data-task-detail-drawer]') === null);

    // 3. 打开已过期导出详情：展示已完成与文件已过期分离，无下载按钮，显示过期提示
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_export_56"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-export-reason-code="EXPORT_FILE_EXPIRED"]')));
    const expiredDrawer = document.body.querySelector('[data-task-detail-drawer="app_export_56"]')!;
    expect(expiredDrawer.querySelector('[data-export-detail-file-status="expired"]')?.textContent).toContain('文件已过期');
    expect(expiredDrawer.querySelector('[data-export-meta="format"]')?.textContent).toContain('CSV');
    expect(expiredDrawer.querySelector('[data-export-meta="scope_mode"]')?.textContent).toContain('本页已选');
    expect(expiredDrawer.querySelector('[data-export-reason-code="EXPORT_FILE_EXPIRED"]')?.textContent).toContain(
      '文件已过期，任务历史保留，可返回原列表重新导出'
    );
    expect(expiredDrawer.querySelector('[data-export-drawer-download="true"]')).toBeNull();

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')?.click();
    });
    await waitForCondition(() => document.body.querySelector('[data-task-detail-drawer]') === null);

    // 4. 打开生成中断导出详情：明确提示不可续跑，绝无重试/续跑/下载按钮
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_export_57"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-export-not-resumable="true"]')));
    const interruptedDrawer = document.body.querySelector('[data-task-detail-drawer="app_export_57"]')!;
    expect(interruptedDrawer.querySelector('[data-export-not-resumable="true"]')?.textContent).toContain(
      '生成已中断，无法续跑，请返回原表格重新导出'
    );
    expect(interruptedDrawer.querySelector('[data-export-drawer-download="true"]')).toBeNull();
    expect(interruptedDrawer.querySelector('[data-task-drawer-stop="true"]')).toBeNull();
    const interruptedButtons = Array.from(interruptedDrawer.querySelectorAll('button')).map(
      (b) => b.textContent || ''
    );
    expect(interruptedButtons.some((label) => label.includes('重试') || label.includes('续跑'))).toBe(false);

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')?.click();
    });
    await waitForCondition(() => document.body.querySelector('[data-task-detail-drawer]') === null);

    // 5. 打开源任务删除导致撤权的导出详情：提示权限或归属范围已变更且无下载按钮
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-task-view-detail="app_export_58"]')?.click();
    });
    await waitForCondition(() => Boolean(document.body.querySelector('[data-export-reason-code="EXPORT_PARENT_DELETED"]')));
    const revokedDrawer = document.body.querySelector('[data-task-detail-drawer="app_export_58"]')!;
    expect(revokedDrawer.querySelector('[data-export-detail-file-status="revoked"]')?.textContent).toContain('已撤销');
    expect(revokedDrawer.querySelector('[data-export-reason-code="EXPORT_PARENT_DELETED"]')?.textContent).toContain(
      '权限或归属范围已变更'
    );
    expect(revokedDrawer.querySelector('[data-export-drawer-download="true"]')).toBeNull();
  });
});
