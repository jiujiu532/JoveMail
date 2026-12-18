import type {
  RemoteFamily,
  RemoteRefreshJob,
  RemoteRefreshLog,
  RemoteRefreshStreamEvent,
} from './types';

/**
 * Parse one text/event-stream frame (headers + data lines, without the trailing blank separator).
 * Backend stream uses named events: job | log | done.
 */
export function parseRefreshJobSseFrame(frame: string): RemoteRefreshStreamEvent | null {
  const result = decodeRefreshJobFrame(frame);
  return result === 'invalid' ? null : result;
}

// 单帧解析仍允许返回空值，订阅则必须区分可忽略帧和损坏的业务帧。
function decodeRefreshJobFrame(frame: string): RemoteRefreshStreamEvent | 'invalid' | null {
  const lines = frame.split(/\r?\n/);
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const rawLine of lines) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('event:')) {
      eventName = rawLine.slice(6).trim();
      continue;
    }
    if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  const named = eventName === 'job' || eventName === 'log' || eventName === 'done';
  if (!named && eventName !== 'message') return null;
  const malformed = named ? 'invalid' : null;
  if (!dataLines.length) return malformed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join('\n'));
  } catch {
    return malformed;
  }
  if (!parsed || typeof parsed !== 'object' || !('id' in parsed) || !isPositiveId(parsed.id)) {
    return malformed;
  }
  if (eventName === 'log') {
    if (!('job_id' in parsed) || !isPositiveId(parsed.job_id)) return 'invalid';
    return { event: 'log', data: parsed as RemoteRefreshLog };
  }
  if ('family' in parsed && typeof parsed.family !== 'string') return malformed;
  return { event: eventName === 'done' ? 'done' : 'job', data: parsed as RemoteRefreshJob };
}

function isPositiveId(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export type StreamRemoteRefreshJobHandlers = {
  onEvent: (event: RemoteRefreshStreamEvent) => void;
  onError?: (error: Error) => void;
};

/**
 * Subscribe to `/api/remote-connections/refresh-jobs/:id/stream?family=...`.
 * Returns an unsubscribe function that aborts the fetch.
 * Caller should abort on family change / job change / unmount.
 */
export function streamRemoteRefreshJob(
  family: RemoteFamily,
  jobId: number,
  handlers: StreamRemoteRefreshJobHandlers,
  options?: { signal?: AbortSignal }
): () => void {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options?.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const stop = () => {
    options?.signal?.removeEventListener('abort', onExternalAbort);
    controller.abort();
  };

  void (async () => {
    try {
      const params = new URLSearchParams({ family });
      const response = await fetch(
        `/api/remote-connections/refresh-jobs/${jobId}/stream?${params.toString()}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          signal: controller.signal,
          headers: { Accept: 'text/event-stream' },
        }
      );
      if (response.status === 401) {
        window.dispatchEvent(new CustomEvent('jovemail:auth-expired'));
        throw new Error('authentication required');
      }
      if (!response.ok) {
        throw new Error(`refresh job stream failed: ${response.status}`);
      }
      if (!response.body) {
        throw new Error('refresh job stream has no body');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) throw new Error('refresh stream ended before done');
        if (controller.signal.aborted) return;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() || '';
        for (const frame of frames) {
          const event = decodeRefreshJobFrame(frame);
          if (event === 'invalid') throw new Error('invalid refresh stream event');
          if (!event) continue;
          if (event.event === 'log' ? event.data.job_id !== jobId : event.data.id !== jobId)
            continue;
          // Drop events whose payload family does not match the active console.
          if (event.event === 'job' || event.event === 'done') {
            const jobFamily = (event.data.family || '').trim().toLowerCase();
            if (jobFamily && jobFamily !== family) continue;
          }
          handlers.onEvent(event);
          if (event.event === 'done' || controller.signal.aborted) return;
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const err = error instanceof Error ? error : new Error(String(error));
      handlers.onError?.(err);
    } finally {
      stop();
    }
  })();

  return stop;
}
