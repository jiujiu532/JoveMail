import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseRefreshJobSseFrame, streamRemoteRefreshJob } from './refreshJobStream';

describe('parseRefreshJobSseFrame', () => {
  it('parses named job / log / done frames', () => {
    const job = parseRefreshJobSseFrame(
      'event: job\ndata: {"id":7,"status":"running","total":3,"succeeded":1,"failed":0,"concurrency":20}'
    );
    expect(job).toEqual({
      event: 'job',
      data: {
        id: 7,
        status: 'running',
        total: 3,
        succeeded: 1,
        failed: 0,
        concurrency: 20,
      },
    });

    const log = parseRefreshJobSseFrame(
      'event: log\ndata: {"id":11,"job_id":7,"connection_id":2,"address":"a@b.com","status":"success","imported":3}'
    );
    expect(log?.event).toBe('log');
    if (log?.event === 'log') {
      expect(log.data.address).toBe('a@b.com');
      expect(log.data.imported).toBe(3);
    }

    const done = parseRefreshJobSseFrame(
      'event: done\ndata: {"id":7,"status":"completed","total":3,"succeeded":3,"failed":0,"concurrency":20}'
    );
    expect(done?.event).toBe('done');
  });

  it('joins multi-line data and ignores comments', () => {
    const frame = [
      ': keep-alive',
      'event: job',
      'data: {"id":1,',
      'data: "status":"running","total":1,"succeeded":0,"failed":0,"concurrency":20}',
    ].join('\n');
    // Multi-line data is joined with \n; JSON allows whitespace newlines between tokens.
    expect(parseRefreshJobSseFrame(frame)).toEqual({
      event: 'job',
      data: {
        id: 1,
        status: 'running',
        total: 1,
        succeeded: 0,
        failed: 0,
        concurrency: 20,
      },
    });
    expect(parseRefreshJobSseFrame('event: job\ndata: {"id":1\n"status":"broken"}')).toBeNull();
  });

  it('returns null for empty or non-json frames', () => {
    expect(parseRefreshJobSseFrame('')).toBeNull();
    expect(parseRefreshJobSseFrame('event: job\ndata: not-json')).toBeNull();
    expect(parseRefreshJobSseFrame('event: ping\ndata: {}')).toBeNull();
  });
});

describe('streamRemoteRefreshJob', () => {
  const done = 'event: done\ndata: {"id":7,"family":"gmail","status":"completed"}\n\n';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function subscribe(body: string, signal?: AbortSignal) {
    const fetchStream = vi.fn(async (_url: string, _init: RequestInit) => new Response(body));
    vi.stubGlobal('fetch', fetchStream);
    const onEvent = vi.fn();
    const onError = vi.fn();
    streamRemoteRefreshJob('gmail', 7, { onEvent, onError }, { signal });
    return { onEvent, onError, requestSignal: fetchStream.mock.calls[0][1].signal };
  }

  const logs = Array.from(
    { length: 250 },
    (_, index) => `event: log\ndata: {"id":${index + 1},"job_id":7}\n\n`
  );

  it('delivers all 250 intact logs before done', async () => {
    const { onEvent, onError, requestSignal } = subscribe(logs.join('') + done);
    await vi.waitFor(() => expect(requestSignal?.aborted).toBe(true));
    expect(onEvent).toHaveBeenCalledTimes(251);
    expect(onEvent.mock.calls[249][0].data.id).toBe(250);
    expect(onEvent.mock.calls[250][0].event).toBe('done');
    expect(onError).not.toHaveBeenCalled();
  });

  it('stops before done when log 51 of 250 is corrupt', async () => {
    const broken = logs.slice();
    broken[50] = 'event: log\ndata: {broken-log\n\n';
    const { onEvent, onError, requestSignal } = subscribe(broken.join('') + done);
    await vi.waitFor(() => expect(requestSignal?.aborted).toBe(true));
    expect(onEvent.mock.calls.some(([event]) => event.event === 'done')).toBe(false);
    expect(onEvent).toHaveBeenCalledTimes(50);
    expect(onEvent).toHaveBeenLastCalledWith({ event: 'log', data: { id: 50, job_id: 7 } });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).not.toContain('broken-log');
  });

  it.each([
    'event: job\ndata: not-json',
    'event: done\ndata: {',
    'event: log\ndata:',
    'event: job',
    'event: done\ndata: []',
    'event: log\ndata: {"job_id":7}',
    'event: job\ndata: {"id":"7"}',
    'event: done\ndata: {"id":7,"family":42}',
  ])('rejects a malformed frame before a valid done: %s', async (frame) => {
    const { onEvent, onError, requestSignal } = subscribe(`${frame}\n\n${done}`);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onEvent).not.toHaveBeenCalled();
    expect(requestSignal?.aborted).toBe(true);
  });

  it('skips empty frames, comments, unknown events and unrelated jobs or families', async () => {
    const { onEvent, onError } = subscribe(
      '\n\n: keep-alive\r\n\r\nevent: ping\ndata: not-json\n\n' +
        'event: done\ndata: {"id":7,"family":"outlook"}\n\n' +
        'event: log\ndata: {"id":1,"job_id":8}\n\n' +
        done
    );
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(1));
    expect(onEvent.mock.calls[0][0].data.family).toBe('gmail');
    expect(onError).not.toHaveBeenCalled();
  });

  it('honors cancellation from the first callback even within a single chunk', async () => {
    const controller = new AbortController();
    const { onEvent, onError } = subscribe(
      'event: log\ndata: {"id":1,"job_id":7}\n\n' + done,
      controller.signal
    );
    onEvent.mockImplementationOnce(() => controller.abort());
    await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});

it('reports an interrupted stream without done and ignores other jobs', async () => {
  const onEvent = vi.fn();
  const onError = vi.fn();
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        'event: log\ndata: {"id":5,"job_id":8}\n\nevent: log\ndata: {"id":6,"job_id":7}\n\n'
      )
  );
  const stop = streamRemoteRefreshJob('gmail', 7, { onEvent, onError });
  try {
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1), { timeout: 500 });
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0][0].data.id).toBe(6);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});
