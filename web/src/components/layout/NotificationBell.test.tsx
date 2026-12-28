import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppNotification } from '../../api';
import { createAppQueryClient } from '../../lib/queryClient';
import { useAppStore } from '../../store';
import { NotificationBell } from './NotificationBell';

const streamHandlers = {
  notification: [] as Array<(event: AppNotification) => void>
};

vi.mock('../../lib/sse', () => ({
  sseStream: async function* <T>(url: string, options?: { signal?: AbortSignal }): AsyncGenerator<T> {
    if (url !== '/api/notification-stream') {
      await new Promise<void>((resolve) => {
        options?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return;
    }

    const queue: T[] = [];
    let notify: (() => void) | null = null;
    const push = (event: AppNotification) => {
      queue.push(event as unknown as T);
      notify?.();
      notify = null;
    };
    streamHandlers.notification.push(push);

    try {
      while (!options?.signal?.aborted) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      }
    } finally {
      const idx = streamHandlers.notification.indexOf(push);
      if (idx >= 0) streamHandlers.notification.splice(idx, 1);
    }
  }
}));

describe('NotificationBell authz_changed cache eviction', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: ReturnType<typeof createAppQueryClient>;

  beforeEach(() => {
    streamHandlers.notification.length = 0;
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
    streamHandlers.notification.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('evicts all admin and DNS caches, invalidates me, and suppresses warning toast on authz_changed', async () => {
    const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => 'warn');
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    // 预置管理端缓存与个人工作台缓存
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
          <NotificationBell />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(streamHandlers.notification).toHaveLength(1);
    invalidateSpy.mockClear();

    await act(async () => {
      streamHandlers.notification[0]({
        id: 0,
        type: 'authz_changed',
        message: 'Your administrative permissions changed',
        read: false,
        created_at: '2026-12-28T00:00:00Z'
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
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
      streamHandlers.notification[0]({
        id: 99,
        type: 'MX_FAILED',
        message: 'MX check failed for example.test',
        read: false,
        created_at: '2026-12-28T00:01:00Z'
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(warnSpy).toHaveBeenCalledWith('MX check failed for example.test');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications'] });
    expect(client.getQueryData(['admin-stats'])).toEqual({ users: 6 });
  });
});
