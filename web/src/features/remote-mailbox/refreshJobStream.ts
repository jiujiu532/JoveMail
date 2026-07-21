import type { RemoteFamily, RemoteRefreshJob, RemoteRefreshLog, RemoteRefreshStreamEvent } from './types';

/**
 * Parse one text/event-stream frame (headers + data lines, without the trailing blank separator).
 * Backend stream uses named events: job | log | done.
 */
export function parseRefreshJobSseFrame(frame: string): RemoteRefreshStreamEvent | null {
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
  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (eventName === 'log') {
    return { event: 'log', data: parsed as RemoteRefreshLog };
  }
  if (eventName === 'done') {
    return { event: 'done', data: parsed as RemoteRefreshJob };
  }
  if (eventName === 'job' || eventName === 'message') {
    return { event: 'job', data: parsed as RemoteRefreshJob };
  }
  return null;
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

  void (async () => {
    try {
      const params = new URLSearchParams({ family });
      const response = await fetch(
        `/api/remote-connections/refresh-jobs/${jobId}/stream?${params.toString()}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          signal: controller.signal,
          headers: { Accept: 'text/event-stream' }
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
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() || '';
        for (const frame of frames) {
          const event = parseRefreshJobSseFrame(frame);
          if (!event) continue;
          // Drop events whose payload family does not match the active console.
          if (event.event === 'job' || event.event === 'done') {
            const jobFamily = (event.data.family || '').trim().toLowerCase();
            if (jobFamily && jobFamily !== family) continue;
          }
          handlers.onEvent(event);
          if (event.event === 'done') {
            controller.abort();
            return;
          }
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const err = error instanceof Error ? error : new Error(String(error));
      handlers.onError?.(err);
    }
  })();

  return () => {
    options?.signal?.removeEventListener('abort', onExternalAbort);
    controller.abort();
  };
}
