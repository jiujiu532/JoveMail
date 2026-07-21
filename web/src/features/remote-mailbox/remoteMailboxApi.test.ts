import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPendingGetRequests } from '../../api';
import {
  getRemoteRefreshJob,
  listRemoteRefreshJobs,
  listRemoteRefreshLogs,
  remoteMailboxKeys,
  stopRemoteRefreshJob,
  streamRemoteRefreshJob
} from './remoteMailboxApi';

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init
  });
}

function requestUrl(call: Parameters<Window['fetch']>): string {
  const input = call[0];
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return String((input as Request).url);
}

describe('remoteMailboxKeys', () => {
  it('scopes query keys by family and connection', () => {
    expect(remoteMailboxKeys.connections('gmail')).toEqual(['remote-connections', 'gmail', null, null, '']);
    expect(remoteMailboxKeys.connections('outlook', { groupId: 3, tagId: 9, q: 'work' })).toEqual([
      'remote-connections',
      'outlook',
      3,
      9,
      'work'
    ]);
    expect(remoteMailboxKeys.messages(12)).toEqual(['remote-connection-messages', 12]);
    expect(remoteMailboxKeys.aliases(12)).toEqual(['remote-connection-aliases', 12]);
  });

  it('scopes refresh job caches by family (and job id)', () => {
    expect(remoteMailboxKeys.refreshJobs('gmail')).toEqual(['remote-refresh-jobs', 'gmail']);
    expect(remoteMailboxKeys.refreshJobs('outlook')).toEqual(['remote-refresh-jobs', 'outlook']);
    expect(remoteMailboxKeys.refreshJob('gmail', 9)).toEqual(['remote-refresh-job', 'gmail', 9]);
    expect(remoteMailboxKeys.refreshLogs('outlook', 4)).toEqual(['remote-refresh-logs', 'outlook', 4]);
    // Family switch must not share cache entries across Gmail/Outlook.
    expect(remoteMailboxKeys.refreshJobs('gmail')).not.toEqual(remoteMailboxKeys.refreshJobs('outlook'));
  });
});

describe('remote refresh wrappers send family', () => {
  beforeEach(() => {
    clearPendingGetRequests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPendingGetRequests();
  });

  it('list/get/stop/logs query strings include family', async () => {
    const fetchMock = vi.fn<Window['fetch']>(async (input) => {
      const url = typeof input === 'string' ? input : String((input as Request).url ?? input);
      if (url.includes('/refresh-jobs/') && url.includes('/stop')) {
        return jsonResponse({ success: true, data: { ok: true, stop_requested: true } });
      }
      if (url.includes('/refresh-logs')) {
        return jsonResponse({ success: true, data: [] });
      }
      if (url.includes('/refresh-jobs/') && !url.endsWith('/stream')) {
        return jsonResponse({
          success: true,
          data: {
            id: 9,
            family: 'gmail',
            status: 'running',
            total: 1,
            succeeded: 0,
            failed: 0,
            concurrency: 20
          }
        });
      }
      return jsonResponse({
        success: true,
        data: [
          {
            id: 1,
            family: 'gmail',
            status: 'completed',
            total: 1,
            succeeded: 1,
            failed: 0,
            concurrency: 20
          }
        ]
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await listRemoteRefreshJobs('gmail', 15);
    await getRemoteRefreshJob('gmail', 9);
    await stopRemoteRefreshJob('gmail', 9);
    await listRemoteRefreshLogs('gmail', { jobId: 9, limit: 50 });

    const urls = fetchMock.mock.calls.map((call) => requestUrl(call));
    expect(urls.some((url) => url.includes('/api/remote-connections/refresh-jobs?') && url.includes('family=gmail'))).toBe(
      true
    );
    expect(
      urls.some(
        (url) =>
          url.includes('/api/remote-connections/refresh-jobs/9?') &&
          url.includes('family=gmail') &&
          !url.includes('/stop')
      )
    ).toBe(true);
    expect(
      urls.some((url) => url.includes('/api/remote-connections/refresh-jobs/9/stop?') && url.includes('family=gmail'))
    ).toBe(true);
    expect(
      urls.some(
        (url) =>
          url.includes('/api/remote-connections/refresh-logs?') &&
          url.includes('family=gmail') &&
          url.includes('job_id=9')
      )
    ).toBe(true);
  });

  it('stream URL includes family and rejects wrong-family job events from cache pollution path', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: job\ndata: {"id":3,"family":"outlook","status":"running","total":1,"succeeded":0,"failed":0,"concurrency":20}\n\n'
          )
        );
        controller.enqueue(
          encoder.encode(
            'event: job\ndata: {"id":3,"family":"gmail","status":"running","total":1,"succeeded":0,"failed":0,"concurrency":20}\n\n'
          )
        );
        controller.enqueue(
          encoder.encode(
            'event: done\ndata: {"id":3,"family":"gmail","status":"completed","total":1,"succeeded":1,"failed":0,"concurrency":20}\n\n'
          )
        );
        controller.close();
      }
    });
    const fetchMock = vi.fn<Window['fetch']>(async () => {
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const events: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const unsubscribe = streamRemoteRefreshJob(
        'gmail',
        3,
        {
          onEvent: (event) => {
            events.push(event.event + ':' + ((event.data as { family?: string }).family || ''));
            if (event.event === 'done') {
              unsubscribe();
              resolve();
            }
          },
          onError: (error) => {
            unsubscribe();
            reject(error);
          }
        }
      );
    });

    const streamUrl = requestUrl(fetchMock.mock.calls[0]);
    expect(streamUrl).toContain('/api/remote-connections/refresh-jobs/3/stream?');
    expect(streamUrl).toContain('family=gmail');
    // Wrong-family job frame is dropped; matching job + done remain.
    expect(events).toEqual(['job:gmail', 'done:gmail']);
  });
});
