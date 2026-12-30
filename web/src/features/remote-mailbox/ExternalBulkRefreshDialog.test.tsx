import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { ExternalBulkRefreshDialog } from './ExternalBulkRefreshDialog';
import { remoteMailboxKeys } from './remoteMailboxApi';
import type { RemoteFamily, RemoteRefreshJob, RemoteRefreshLog } from './types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const runningOutlookJob: RemoteRefreshJob = {
  id: 301, family: 'outlook', status: 'running', total: 10, succeeded: 4, failed: 1,
  concurrency: 20, created_at: '2026-12-20T10:00:00Z'
};
const doneGmailJob: RemoteRefreshJob = {
  id: 300, family: 'gmail', status: 'completed', total: 105, succeeded: 104, failed: 1,
  concurrency: 20, created_at: '2026-12-20T11:00:00Z'
};

function ok(data: unknown) {
  return Response.json({ success: true, data });
}

function log(id: number, address: string, jobId = 301): RemoteRefreshLog {
  return { id, job_id: jobId, connection_id: id, address, status: 'success', imported: 2 };
}

function stream() {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    send(event: string, data: RemoteRefreshJob | RemoteRefreshLog) {
      controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    }
  };
}

describe('ExternalBulkRefreshDialog', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  const onClose = vi.fn();
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const tabs = () => Array.from(dialog().querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const logs = () => dialog().querySelector<HTMLElement>('[role="log"]')!;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), []);
    client.setQueryData(remoteMailboxKeys.refreshJobs('gmail'), []);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function render(families: RemoteFamily[] = ['outlook', 'gmail'], open = true) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalBulkRefreshDialog open={open} enabledFamilies={families} onClose={onClose} />
        </QueryClientProvider>
      );
    });
  }

  async function flush() {
    await act(async () => {
      await vi.waitFor(() => expect(client.isFetching()).toBe(0), { interval: 5 });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function clickLabel(label: string) {
    const item = [...document.querySelectorAll<HTMLButtonElement>('button')].find((el) =>
      el.getAttribute('aria-label') === label || el.textContent?.trim() === label
    );
    expect(item, label).toBeTruthy();
    await act(async () => item!.click());
    await flush();
  }

  function press(target: EventTarget, key: string) {
    act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
  }

  it('opens only the jobs drawer, traps initial focus and returns it after Escape', async () => {
    const fetcher = vi.fn(async () => ok([]));
    vi.stubGlobal('fetch', fetcher);
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    try {
      useAppStore.setState({ language: 'en-US' });
      await render(['gmail'], false);
      expect(dialog()).toBeNull();
      await render(['gmail']);
      await flush();
      expect(dialog().querySelector('h2')?.textContent).toBe('Refresh jobs');
      expect(dialog().textContent).toContain('No refresh jobs yet');
      expect(dialog().querySelector('[role="tablist"], [role="combobox"], form')).toBeNull();
      expect(dialog().contains(document.activeElement)).toBe(true);
      await clickLabel('Reload jobs');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith('/api/remote-connections/refresh-jobs?family=gmail&limit=30', expect.anything());
      press(document, 'Escape');
      expect(onClose).toHaveBeenCalledTimes(1);
      await render(['gmail'], false);
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('prioritizes active jobs over newer history, only posts stop, and filters each log page', async () => {
    const posts: string[] = [];
    const cursors: string[] = [];
    const gmailLogs = Array.from({ length: 105 }, (_, index) => ({
      ...log(500 - index, `gmail-${500 - index}@gmail.com`, 300),
      status: index === 1 ? 'storage_exhausted' : 'success'
    }));
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push(path);
        return ok({ ok: true, stop_requested: true });
      }
      if (path.includes('/stream?')) return stream().response;
      if (path.includes('/refresh-jobs?family=outlook')) return ok([{ ...runningOutlookJob, stop_requested: true }]);
      if (path.includes('/refresh-logs?family=gmail&job_id=300')) {
        const params = new URL(path, 'http://localhost').searchParams;
        cursors.push(params.get('before_id') || '');
        const before = Number(params.get('before_id') || Infinity);
        return ok(gmailLogs.filter((row) => row.id < before).slice(0, Number(params.get('limit'))));
      }
      return ok([]);
    }));
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [runningOutlookJob]);
    client.setQueryData(remoteMailboxKeys.refreshJobs('gmail'), [doneGmailJob]);
    await render();
    expect(dialog().querySelector('h2')?.textContent).toBe('刷新任务');
    expect(dialog().textContent).not.toMatch(/自定义|当前筛选|已勾选|开始刷新/);
    expect(tabs()).toHaveLength(2);
    expect(tabs()[0].textContent).toContain('Outlook #301');
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs()[1].textContent).toContain('Gmail #300');
    expect(dialog().querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('5');
    await clickLabel('停止刷新任务');
    expect(toast.success).toHaveBeenCalledWith('已请求停止任务');
    expect(dialog().querySelector<HTMLButtonElement>('[aria-label="停止刷新任务"]')?.disabled).toBe(true);

    press(tabs()[0], 'ArrowDown');
    await flush();
    expect(document.activeElement).toBe(tabs()[1]);
    expect(dialog().querySelector('[aria-label="停止刷新任务"]')).toBeNull();
    expect(logs().textContent).toContain('gmail-500@gmail.com');
    expect(logs().textContent).not.toContain('gmail-400@gmail.com');
    await clickLabel('明细筛选');
    await clickLabel('仅失败 (1)');
    expect(logs().textContent).toContain('存储已满');
    expect(logs().textContent).not.toContain('gmail-500@gmail.com');
    await clickLabel('加载更早记录');
    expect(logs().textContent).toContain('本页暂无失败记录');
    await clickLabel('明细筛选');
    await clickLabel('全部 (5)');
    expect(logs().textContent).toContain('gmail-400@gmail.com');
    expect(logs().textContent).not.toContain('gmail-401@gmail.com');
    await clickLabel('回到最新');
    expect(logs().textContent).toContain('gmail-500@gmail.com');
    expect(cursors).toEqual(['', '401', '']);
    expect(posts).toEqual(['/api/remote-connections/refresh-jobs/301/stop?family=outlook']);
  });

  it('does not let a stale list response rewind the live progress of the selected job', async () => {
    const key = remoteMailboxKeys.refreshJobs('outlook');
    const events = stream();
    let resolveList!: (response: Response) => void;
    const oldList = new Promise<Response>((resolve) => { resolveList = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.includes('/stream?')) return events.response;
      if (path.includes('/refresh-jobs?family=outlook')) return oldList;
      return ok([]);
    }));
    client.setQueryData(key, [runningOutlookJob]);
    await render(['outlook']);
    await flush();
    const refresh = client.refetchQueries({ queryKey: key });
    await act(async () => {
      events.send('job', { ...runningOutlookJob, succeeded: 6 });
      await vi.waitFor(() => expect(client.getQueryData<RemoteRefreshJob[]>(key)?.[0].succeeded).toBe(6));
      resolveList(ok([runningOutlookJob]));
      await refresh;
    });
    await flush();
    expect(client.getQueryData<RemoteRefreshJob[]>(key)?.[0].succeeded).toBe(6);
    expect(dialog().querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('7');
  });

  it('isolates same-id streams, filters and cached logs by family and aborts on switch and close', async () => {
    const outlook = stream();
    const gmail = stream();
    const signals: AbortSignal[] = [];
    const gmailJob = { ...runningOutlookJob, family: 'gmail', created_at: '2026-12-19T10:00:00Z' };
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [runningOutlookJob, doneGmailJob]);
    client.setQueryData(remoteMailboxKeys.refreshJobs('gmail'), [gmailJob]);
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path.includes('/stream?')) {
        signals.push(init!.signal!);
        return path.endsWith('family=outlook') ? outlook.response : gmail.response;
      }
      return ok(path.includes('family=gmail') ? [log(12, 'current@gmail.com'), log(15, 'other-job', 999)] : []);
    }));
    await render();
    expect(tabs()).toHaveLength(2);
    await act(async () => {
      outlook.send('log', { ...log(12, 'first@outlook.com'), status: 'error' });
      outlook.send('job', { ...gmailJob, succeeded: 8 });
    });
    expect(logs().textContent).toContain('first@outlook.com');
    expect(client.getQueryData(remoteMailboxKeys.refreshJob('outlook', 301))).toBeUndefined();
    await clickLabel('明细筛选');
    await clickLabel('仅失败 (1)');
    await act(async () => tabs()[1].click());
    expect(signals[0].aborted).toBe(true);
    expect(logs().textContent).not.toContain('first@outlook.com');
    await act(async () => {
      outlook.send('log', log(13, 'late@outlook.com'));
      gmail.send('log', log(14, 'live@gmail.com'));
    });
    await flush();
    expect(logs().textContent).toContain('current@gmail.com');
    expect(logs().textContent).toContain('live@gmail.com');
    expect(logs().textContent).not.toMatch(/outlook.com|other-job/);
    await render([], false);
    expect(signals[1].aborted).toBe(true);
  });

  it('merges live rows once, waits for done, then reads the final log without touching connections', async () => {
    const events = stream();
    let reads = 0;
    const first = log(1, 'first@outlook.com');
    const final = log(2, 'final@outlook.com');
    const done = { ...runningOutlookJob, status: 'completed', succeeded: 9 };
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [runningOutlookJob]);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), []);
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.includes('/stream?')) return events.response;
      if (path.includes('/refresh-logs?')) return ok(++reads === 1 ? [first] : [final, first]);
      return ok([]);
    }));
    await render(['outlook']);
    await flush();
    await act(async () => {
      events.send('log', first);
      events.send('job', { ...runningOutlookJob, succeeded: 7 });
    });
    await flush();
    expect(logs().textContent?.match(/first@outlook.com/g)).toHaveLength(1);
    expect(dialog().querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('8');
    await act(async () => events.send('job', done));
    await flush();
    expect(reads).toBe(1);
    await act(async () => events.send('done', done));
    await flush();
    await flush();
    expect(reads).toBe(2);
    expect(logs().textContent).toContain('final@outlook.com');
    expect(dialog().querySelector('[aria-label="停止刷新任务"]')).toBeNull();
    expect(client.getQueryState(remoteMailboxKeys.connections('outlook'))?.isInvalidated).toBe(false);
  });

  it('polls only latest logs after an interrupted stream and stops polling on parent completion', async () => {
    vi.useFakeTimers();
    let listReads = 0;
    let logReads = 0;
    const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const key = remoteMailboxKeys.refreshJobs('outlook');
    client.setQueryData(key, [runningOutlookJob]);
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.includes('/stream?')) return new Response('', { status: 502 });
      if (path.includes('/refresh-jobs?')) {
        listReads++;
        return ok([runningOutlookJob]);
      }
      return ok([log(++logReads, `attempt-${logReads}@outlook.com`)]);
    }));
    await render(['outlook']);
    await advance(10);
    expect(dialog().textContent).toContain('实时连接中断');
    expect(logReads).toBe(2);
    await advance(5100);
    expect(logReads).toBe(3);
    expect(listReads).toBe(1);
    act(() => { client.setQueryData(key, [{ ...runningOutlookJob, status: 'stopped' }]); });
    await advance(10);
    await advance(5100);
    expect(logReads).toBe(4);
    expect(dialog().textContent).not.toContain('实时连接中断');
    expect(logs().textContent).toContain('attempt-4@outlook.com');
  });

  it('stops queued and waiting_worker jobs and retries failed log reads only within the enabled family', async () => {
    const stopPosts: string[] = [];
    const stoppedIds = new Set<number>();
    const queuedGmailJob: RemoteRefreshJob = {
      ...doneGmailJob,
      id: 300,
      status: 'queued',
      total: 10,
      succeeded: 0,
      failed: 0,
      revision: 1
    };
    const waitingWorkerJob: RemoteRefreshJob = {
      ...doneGmailJob,
      id: 299,
      status: 'waiting_worker',
      total: 10,
      succeeded: 0,
      failed: 0,
      created_at: '2026-12-19T11:00:00Z',
      revision: 1
    };
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [runningOutlookJob]);
    client.setQueryData(remoteMailboxKeys.refreshJobs('gmail'), [queuedGmailJob, waitingWorkerJob]);
    let reads = 0;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      requests.push(path);
      if (init?.method === 'POST' && path.includes('/stop?')) {
        stopPosts.push(path);
        const match = path.match(/\/refresh-jobs\/(\d+)\/stop/);
        if (match) stoppedIds.add(Number(match[1]));
        return ok({ ok: true, stop_requested: true });
      }
      if (path.includes('/stream?')) return stream().response;
      if (path.includes('/refresh-jobs?family=gmail')) {
        return ok([
          stoppedIds.has(300)
            ? { ...queuedGmailJob, status: 'stopped', stop_requested: true, revision: 2 }
            : queuedGmailJob,
          stoppedIds.has(299)
            ? { ...waitingWorkerJob, status: 'stopped', stop_requested: true, revision: 2 }
            : waitingWorkerJob
        ]);
      }
      if (++reads === 1) return Response.json({ success: false, error: 'internal diagnostic' }, { status: 400 });
      return ok([log(1, 'retry@gmail.com', 300)]);
    }));
    await render(['gmail']);
    await flush();
    expect(tabs()).toHaveLength(2);
    expect(tabs()[0].textContent).toContain('排队中');
    expect(tabs()[1].textContent).toContain('等待执行节点');
    expect(dialog().querySelector('[aria-label="停止刷新任务"]')).toBeTruthy();
    expect(logs().querySelector('[role="alert"]')).toBeTruthy();
    expect(dialog().textContent).not.toContain('internal diagnostic');
    await clickLabel('重试');
    expect(logs().textContent).toContain('retry@gmail.com');

    // 排队中允许直接点击停止
    await clickLabel('停止刷新任务');
    expect(stopPosts).toEqual(['/api/remote-connections/refresh-jobs/300/stop?family=gmail']);

    // 切换到 waiting_worker（#299）：展示「等待执行节点」且与任务中心一致允许主动停止
    const waitingTab = tabs().find((tab) => tab.textContent?.includes('Gmail #299'))!;
    expect(waitingTab).toBeTruthy();
    expect(waitingTab.textContent).toContain('等待执行节点');
    await act(async () => waitingTab.click());
    await flush();
    const waitingStopBtn = dialog().querySelector<HTMLButtonElement>('[aria-label="停止刷新任务"]')!;
    expect(waitingStopBtn).toBeTruthy();
    expect(waitingStopBtn.disabled).toBe(false);
    await clickLabel('停止刷新任务');
    expect(stopPosts).toEqual([
      '/api/remote-connections/refresh-jobs/300/stop?family=gmail',
      '/api/remote-connections/refresh-jobs/299/stop?family=gmail'
    ]);
    expect(dialog().querySelector('[aria-label="停止刷新任务"]')).toBeNull();
    expect(requests.every((path) => path.includes('family=gmail'))).toBe(true);
    await render([]);
    expect(tabs()).toHaveLength(0);
    expect(logs()).toBeNull();
  });

  it('displays skipped and unknown separately from failed with unknown hint, prevents revision rewind, and navigates to Task Center without stopping', async () => {
    const events = stream();
    const stopPosts: string[] = [];
    const jobWithUnknown: RemoteRefreshJob = {
      id: 410,
      family: 'outlook',
      status: 'running',
      total: 10,
      succeeded: 4,
      failed: 1,
      skipped: 2,
      unknown: 1,
      revision: 5,
      concurrency: 20,
      created_at: '2026-12-20T10:00:00Z'
    };
    const key = remoteMailboxKeys.refreshJobs('outlook');
    client.setQueryData(key, [jobWithUnknown]);
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && path.includes('/stop')) stopPosts.push(path);
      if (path.includes('/stream?')) return events.response;
      return ok([]);
    }));

    window.history.replaceState(null, '', '/external-accounts');
    await render(['outlook']);
    await flush();

    // 进度分项互斥展示：成功 4、失败 1、跳过 2、在途未明 1，绝不把 unknown 混算进 failed
    expect(dialog().querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('8');
    expect(dialog().textContent).toContain('成功 4');
    expect(dialog().textContent).toContain('失败 1');
    expect(dialog().textContent).toContain('跳过 2');
    expect(dialog().textContent).toContain('在途未明 1');
    expect(dialog().querySelector('[data-refresh-unknown-hint="true"]')?.textContent).toContain(
      '未明项不会自动重跑，需独立核对'
    );

    // 迟到的低 revision 事件不能覆盖高 revision 进度
    await act(async () => {
      events.send('job', { ...jobWithUnknown, succeeded: 1, unknown: 0, revision: 3 });
    });
    await flush();
    expect(client.getQueryData<RemoteRefreshJob[]>(key)?.[0].succeeded).toBe(4);
    expect(client.getQueryData<RemoteRefreshJob[]>(key)?.[0].revision).toBe(5);

    // 点击「前往任务中心」跳转到 /app/tasks 并关闭抽屉，绝不停止任务
    await clickLabel('前往任务中心');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/app/tasks');
    expect(stopPosts).toEqual([]);
  });

  it('shows only public outcomes on failed requests and lets Escape dismiss the log filter first', async () => {
    const diagnostic = 'internal provider diagnostic';
    const failure = () => Response.json({ success: false, error: diagnostic }, { status: 400 });
    client.removeQueries({ queryKey: remoteMailboxKeys.refreshJobs('gmail') });
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [runningOutlookJob]);
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.includes('/stream?')) return stream().response;
      if (path.includes('/refresh-jobs?family=outlook')) return ok([runningOutlookJob]);
      if (path.includes('/refresh-logs?')) {
        return ok([
          { ...log(1, 'error@outlook.com'), status: 'error', error: diagnostic, source: diagnostic },
          { ...log(2, 'retry@outlook.com'), status: 'degraded', error: 'remote provider temporarily unavailable' }
        ]);
      }
      return failure();
    }));
    await render();
    await flush();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Gmail');
    expect(logs().textContent).toContain('服务商暂时不可用');
    await clickLabel('停止刷新任务');
    expect(toast.error).toHaveBeenCalledWith('无法停止任务，请刷新后重试。');
    expect(dialog().innerHTML).not.toContain(diagnostic);
    await clickLabel('明细筛选');
    const filter = dialog().querySelector('[role="combobox"]')!;
    press(filter, 'Escape');
    expect(filter.getAttribute('aria-expanded')).toBe('false');
    expect(onClose).not.toHaveBeenCalled();
    press(filter, 'Escape');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
