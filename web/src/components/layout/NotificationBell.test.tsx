import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppNotification, User } from '../../api';
import { createAppQueryClient } from '../../lib/queryClient';
import { syncAuthzUser } from '../../lib/authzGeneration';
import { useAppStore } from '../../store';
import type { MeResponse } from '../../types';
import { NotificationBell, notificationReconnectDelayMs } from './NotificationBell';

type StreamController = {
  push: (event: AppNotification) => void;
  close: () => void;
  fail: (error: Error) => void;
  aborted: () => boolean;
};

type QueuedConnectBehavior =
  | { kind: 'open' }
  | { kind: 'delayed-fail'; delayMs: number; error: Error };

const streamState = {
  notification: [] as StreamController[],
  connectCount: 0,
  nextBehaviors: [] as QueuedConnectBehavior[],
};

vi.mock('../../lib/sse', () => ({
  sseStream: async function* <T>(
    url: string,
    options?: { signal?: AbortSignal; onOpen?: () => void }
  ): AsyncGenerator<T> {
    if (url !== '/api/notification-stream') {
      await new Promise<void>((resolve) => {
        options?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return;
    }

    streamState.connectCount += 1;
    const behavior = streamState.nextBehaviors.shift() ?? { kind: 'open' };
    if (behavior.kind === 'delayed-fail') {
      // 模拟真实异步网络握手（502/503/429/403）延迟后失败：绝不调用 onOpen
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, behavior.delayMs);
        options?.signal?.addEventListener(
          'abort',
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
      if (options?.signal?.aborted) return;
      throw behavior.error;
    }

    const queue: T[] = [];
    let closed = false;
    let failure: Error | null = null;
    let notify: (() => void) | null = null;
    const wake = () => {
      notify?.();
      notify = null;
    };

    const controller: StreamController = {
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
    streamState.notification.push(controller);
    // 仅在真正建立流连接之后触发 onOpen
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
      const idx = streamState.notification.indexOf(controller);
      if (idx >= 0) streamState.notification.splice(idx, 1);
    }
  },
}));

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 42,
    email: 'ops@example.test',
    nickname: 'Ops',
    role: 'admin',
    is_root: false,
    enabled: true,
    authz_revision: 1,
    admin_permissions: ['orders', 'users', 'exports'],
    daily_limit: 100,
    total_limit: 1000,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('NotificationBell authz_changed, reconnect reprobe, and stream isolation (T04.2)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: ReturnType<typeof createAppQueryClient>;

  beforeEach(() => {
    streamState.notification.length = 0;
    streamState.connectCount = 0;
    streamState.nextBehaviors.length = 0;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('unread-count')) {
          return Response.json({ success: true, data: { unread: 0 } });
        }
        return Response.json({ success: true, data: [] });
      })
    );
    client = createAppQueryClient();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    streamState.notification.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('evicts all admin and DNS caches fail-closed, invalidates me, and suppresses warning toast on standalone authz_changed', async () => {
    const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => 'warn');
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    // 预置管理端缓存与个人工作台缓存（无活跃 ['me'] 观察者时按 fail-closed 清理全部管理缓存）
    client.setQueryData(['admin-stats'], { users: 5 });
    client.setQueryData(['admin-orders', 'all', 1, 20], { items: [] });
    client.setQueryData(['users', 1, true, 1, 20, '', 'all', 'all', 'all'], { items: [] });
    client.setQueryData(['dns-providers'], [{ id: 1 }]);
    client.setQueryData(['dns-change-sets'], [{ id: 2 }]);
    client.setQueryData(['admin-remote-inventory', 'outlook', 1, 20, null], { items: [] });
    client.setQueryData(['emails', 'me@example.test', 1, ''], { items: [{ id: 'm1' }] });
    client.setQueryData(['mailboxes', '', '', 1], { items: [{ id: 10 }] });
    client.setQueryData(['remote-connections', 'gmail'], [{ id: 20 }]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <NotificationBell reconnectBaseDelayMs={15} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(streamState.notification).toHaveLength(1);
    invalidateSpy.mockClear();

    await act(async () => {
      streamState.notification[0].push({
        id: 0,
        type: 'authz_changed',
        message: 'Your administrative permissions changed',
        read: false,
        created_at: '2026-12-28T00:00:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    // 管理端与 DNS 缓存全部被移除
    expect(client.getQueryData(['admin-stats'])).toBeUndefined();
    expect(client.getQueryData(['admin-orders', 'all', 1, 20])).toBeUndefined();
    expect(client.getQueryData(['users', 1, true, 1, 20, '', 'all', 'all', 'all'])).toBeUndefined();
    expect(client.getQueryData(['dns-providers'])).toBeUndefined();
    expect(client.getQueryData(['dns-change-sets'])).toBeUndefined();
    expect(client.getQueryData(['admin-remote-inventory', 'outlook', 1, 20, null])).toBeUndefined();

    // 个人工作台缓存完整保留
    expect(client.getQueryData(['emails', 'me@example.test', 1, ''])).toEqual({ items: [{ id: 'm1' }] });
    expect(client.getQueryData(['mailboxes', '', '', 1])).toEqual({ items: [{ id: 10 }] });
    expect(client.getQueryData(['remote-connections', 'gmail'])).toEqual([{ id: 20 }]);

    // 仅失效 ['me']，不弹原始 warning toast，不刷普通告警
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['me'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['notifications'] });
    expect(warnSpy).not.toHaveBeenCalled();

    // 正常系统告警仍会弹 warning toast，且不会误清管理端缓存
    client.setQueryData(['admin-stats'], { users: 6 });
    await act(async () => {
      streamState.notification[0].push({
        id: 99,
        type: 'MX_FAILED',
        message: 'MX check failed for example.test',
        read: false,
        created_at: '2026-12-28T00:01:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(warnSpy).toHaveBeenCalledWith('MX check failed for example.test');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications'] });
    expect(client.getQueryData(['admin-stats'])).toEqual({ users: 6 });
  });

  it('never re-probes ["me"] during async-failing reconnect retries and only invalidates after real onOpen', async () => {
    expect(notificationReconnectDelayMs(0, 1500, 30000)).toBe(1500);
    expect(notificationReconnectDelayMs(1, 1500, 30000)).toBe(3000);
    expect(notificationReconnectDelayMs(2, 1500, 30000)).toBe(6000);
    expect(notificationReconnectDelayMs(10, 1500, 30000)).toBe(30000);

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <NotificationBell reconnectBaseDelayMs={15} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(streamState.connectCount).toBe(1);
    invalidateSpy.mockClear();

    // 1. 模拟网络断连后连续两次真正异步延迟失败（502 / 503，不调用 onOpen）-> 失败重试期间绝不能提前刷 ['me'] 或通知接口
    const err503 = Object.assign(new Error('SSE failed: 503'), { name: 'SSEHttpError', status: 503 });
    streamState.nextBehaviors.push(
      { kind: 'delayed-fail', delayMs: 25, error: err503 },
      { kind: 'delayed-fail', delayMs: 25, error: err503 }
    );
    await act(async () => {
      streamState.notification[0].fail(new Error('network reset'));
      // 停留在第 2 次异步失败进行中，尚未建连
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(streamState.connectCount).toBeGreaterThanOrEqual(2);
    expect(streamState.notification).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['me'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['notifications-dashboard'] });

    // 2. 等待第 4 次尝试真正建连并回调 onOpen -> 此时才触发 ['me'] 与全部通知缓存（含 notifications-dashboard）刷新
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 160));
    });
    expect(streamState.connectCount).toBe(4);
    expect(streamState.notification).toHaveLength(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['me'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications-unread-count'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications-dashboard'] });
  });

  it('stops notification reconnect loop immediately on permanent HTTP 403 without firing auth-expired, and verifies real sseStream behavior', async () => {
    const authExpiredEvents: Event[] = [];
    const onExpired = (event: Event) => authExpiredEvents.push(event);
    window.addEventListener('jovemail:auth-expired', onExpired);

    try {
      // 1. NotificationBell 收到 403 立即终止重连，不空转
      const err403 = Object.assign(new Error('SSE forbidden: 403'), {
        name: 'SSEHttpError',
        status: 403,
      });
      streamState.nextBehaviors.push({ kind: 'delayed-fail', delayMs: 10, error: err403 });

      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <NotificationBell reconnectBaseDelayMs={10} />
          </QueryClientProvider>
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
      expect(streamState.connectCount).toBe(1);
      expect(authExpiredEvents).toHaveLength(0);

      // 2. 直接实测真实 sse.ts：503 不调 onOpen、403 立即抛 SSEHttpError(403) 且不发 auth-expired、200 才调 onOpen
      const realSse = await vi.importActual<typeof import('../../lib/sse')>('../../lib/sse');
      const onOpenSpy = vi.fn();

      // 403: 零重试、不调 onOpen、不发 auth-expired
      const fetch403 = vi.fn(async () => new Response('forbidden', { status: 403 }));
      vi.stubGlobal('fetch', fetch403);
      await expect(async () => {
        for await (const _ of realSse.sseStream('/api/notification-stream', {
          maxRetries: 3,
          retryDelay: 5,
          onOpen: onOpenSpy,
        })) {
          // unreachable
        }
      }).rejects.toMatchObject({ name: 'SSEHttpError', status: 403 });
      expect(fetch403).toHaveBeenCalledTimes(1);
      expect(onOpenSpy).not.toHaveBeenCalled();
      expect(authExpiredEvents).toHaveLength(0);

      // 503: 重试耗尽抛 SSEHttpError(503)，全程不调 onOpen
      const fetch503 = vi.fn(async () => new Response('down', { status: 503 }));
      vi.stubGlobal('fetch', fetch503);
      await expect(async () => {
        for await (const _ of realSse.sseStream('/api/notification-stream', {
          maxRetries: 1,
          retryDelay: 5,
          onOpen: onOpenSpy,
        })) {
          // unreachable
        }
      }).rejects.toMatchObject({ name: 'SSEHttpError', status: 503 });
      expect(fetch503).toHaveBeenCalledTimes(2);
      expect(onOpenSpy).not.toHaveBeenCalled();

      // 200 带 ReadableStream：建连后触发一次 onOpen 并解析数据帧
      const encoder = new TextEncoder();
      const fetch200 = vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(ctrl) {
                ctrl.enqueue(encoder.encode('data: {"id":7,"type":"MX_FAILED","message":"x"}\n\n'));
                ctrl.close();
              },
            }),
            { status: 200 }
          )
      );
      vi.stubGlobal('fetch', fetch200);
      const received: unknown[] = [];
      await expect(async () => {
        for await (const item of realSse.sseStream('/api/notification-stream', {
          maxRetries: 0,
          onOpen: onOpenSpy,
        })) {
          received.push(item);
        }
      }).rejects.toThrow('SSE connection closed');
      expect(onOpenSpy).toHaveBeenCalledTimes(1);
      expect(received).toEqual([{ id: 7, type: 'MX_FAILED', message: 'x' }]);
    } finally {
      window.removeEventListener('jovemail:auth-expired', onExpired);
    }
  });

  it('aborts and rebuilds notification stream on authz change or account switch, preserving granular caches on exports-only revocation', async () => {
    let activeUser = makeUser({ id: 42, admin_permissions: ['orders', 'users', 'exports'], authz_revision: 1 });
    const observer = new QueryObserver<MeResponse>(client, {
      queryKey: ['me'],
      queryFn: async () => ({ installed: true, user: activeUser }),
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    await observer.refetch();

    client.setQueryData(['admin-orders', 'all', 1, 50], { items: [{ id: 1 }] });
    client.setQueryData(['users', 42], { items: [{ id: 2 }] });
    client.setQueryData(['admin-exports'], [{ id: 'exp-1' }]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <NotificationBell reconnectBaseDelayMs={15} />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(streamState.notification).toHaveLength(1);
    const firstStream = streamState.notification[0];

    // 1. 仅撤销 exports：触发 authz_changed -> 重核 ['me'] -> 保留 orders/users 缓存，且旧通知流被中止并重建
    activeUser = makeUser({ id: 42, admin_permissions: ['orders', 'users'], authz_revision: 2 });
    await act(async () => {
      firstStream.push({
        id: 0,
        type: 'authz_changed',
        message: '',
        read: false,
        created_at: '2026-12-28T00:05:00Z',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(firstStream.aborted()).toBe(true);
    expect(streamState.connectCount).toBe(2);
    expect(streamState.notification).toHaveLength(1);
    expect(client.getQueryData(['admin-exports'])).toBeUndefined();
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toEqual({ items: [{ id: 1 }] });
    expect(client.getQueryData(['users', 42])).toEqual({ items: [{ id: 2 }] });

    // 2. 切换账号（id 42 -> 99）：中止旧流并重建，通知与未读计数按账号严格隔离
    const secondStream = streamState.notification[0];
    activeUser = makeUser({ id: 99, email: 'other@example.test', role: 'user', admin_permissions: [] });
    await act(async () => {
      await observer.refetch();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(secondStream.aborted()).toBe(true);
    expect(streamState.connectCount).toBe(3);
    expect(client.getQueryData(['admin-orders', 'all', 1, 50])).toBeUndefined();
    expect(client.getQueryData(['users', 42])).toBeUndefined();

    // 3. R1-M3：授权快照已推进（新账号 id 100）而旧流在 effect cleanup 尚未跑完前吐出残留帧 -> 立即丢弃且不弹 toast
    const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => 'warn');
    const thirdStream = streamState.notification[0];
    syncAuthzUser(
      client,
      makeUser({ id: 100, email: 'next@example.test', role: 'user', admin_permissions: [] })
    );
    thirdStream.push({
      id: 777,
      type: 'MX_FAILED',
      message: 'stale frame from previous account',
      read: false,
      created_at: '2026-12-28T00:06:00Z',
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(thirdStream.aborted()).toBe(true);
    expect(warnSpy).not.toHaveBeenCalledWith('stale frame from previous account');

    unsubscribe();
  });
});
