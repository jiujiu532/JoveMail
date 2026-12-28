import type {
  RemoteFamily,
  RemoteImportJob,
  RemoteImportJobStreamEvent,
  RemoteImportLog
} from './types';

/**
 * 解析单帧 text/event-stream 事件（不含末尾空行分隔符）。
 * 后端实时流使用具名事件：job | log | done。
 */
export function parseImportJobStreamFrame(frame: string): RemoteImportJobStreamEvent | null {
  const result = decodeImportJobFrame(frame);
  return result === 'invalid' ? null : result;
}

// 单帧解析允许返回 null；实时订阅必须区分可忽略心跳帧与损坏的业务事件帧。
function decodeImportJobFrame(frame: string): RemoteImportJobStreamEvent | 'invalid' | null {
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
    return { event: 'log', data: parsed as RemoteImportLog };
  }
  if ('family' in parsed && typeof parsed.family !== 'string') return malformed;
  return { event: eventName === 'done' ? 'done' : 'job', data: parsed as RemoteImportJob };
}

function isPositiveId(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export type StreamRemoteImportJobHandlers = {
  onEvent: (event: RemoteImportJobStreamEvent) => void;
  onError?: (error: Error) => void;
};

/**
 * 订阅 `/api/remote-connections/import-jobs/:id/stream?family=...` 实时导入进度流。
 * 返回取消订阅函数；切换服务商、任务或卸载组件时必须调用。
 */
export function streamRemoteImportJob(
  family: RemoteFamily,
  jobId: number,
  handlers: StreamRemoteImportJobHandlers,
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
        `/api/remote-connections/import-jobs/${jobId}/stream?${params.toString()}`,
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
        throw new Error(`import job stream failed: ${response.status}`);
      }
      if (!response.body) {
        throw new Error('import job stream has no body');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) throw new Error('import stream ended before done');
        if (controller.signal.aborted) return;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() || '';
        for (const frame of frames) {
          const event = decodeImportJobFrame(frame);
          if (event === 'invalid') throw new Error('invalid import stream event');
          if (!event) continue;
          if (event.event === 'log' ? event.data.job_id !== jobId : event.data.id !== jobId) {
            continue;
          }
          // 丢弃服务商不匹配的事件帧，防止跨服务商污染缓存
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
