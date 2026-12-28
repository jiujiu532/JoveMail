import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  CONTRACT_MISMATCH_EVENT,
  api,
  clearPendingGetRequests,
  isClientVersionMismatchError,
  isConsoleContractMismatched,
  postJSON,
  putJSON,
  resetConsoleContractMismatch
} from './api';

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init
  });
}

describe('api', () => {
  beforeEach(() => {
    clearPendingGetRequests();
    resetConsoleContractMismatch();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearPendingGetRequests();
    resetConsoleContractMismatch();
  });

  it('deduplicates concurrent default GET requests with the same path and headers', async () => {
    let resolveFetch: (response: Response) => void = () => {};
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchMock = vi.fn<Window['fetch']>(() => fetchPromise);
    vi.stubGlobal('fetch', fetchMock);

    const first = api<{ ok: boolean }>('/api/inbox');
    const second = api<{ ok: boolean }>('/api/inbox');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get(CONSOLE_CONTRACT_HEADER)).toBe(CONSOLE_CONTRACT_VERSION);
    resolveFetch(jsonResponse({ success: true, data: { ok: true } }));

    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
  });

  it('does not deduplicate requests across different API keys and omits console contract header for API keys', async () => {
    const fetchMock = vi
      .fn<Window['fetch']>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: 'first' }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: 'second' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api<string>('/api/inbox', { apiKey: 'key-a' })).resolves.toBe('first');
    await expect(api<string>('/api/inbox', { apiKey: 'key-b' })).resolves.toBe('second');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('X-API-Key')).toBe('key-a');
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get(CONSOLE_CONTRACT_HEADER)).toBeNull();
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('X-API-Key')).toBe('key-b');
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get(CONSOLE_CONTRACT_HEADER)).toBeNull();
  });

  it('retries transient network failures and returns the later successful response', async () => {
    const fetchMock = vi
      .fn<Window['fetch']>()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { recovered: true } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api<{ recovered: boolean }>('/api/retry', { retries: 1, retryDelay: 1 })).resolves.toEqual({ recovered: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('converts request timeouts into ApiError with timeout kind', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<Window['fetch']>((_input, init) => {
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const request = api('/api/slow', { timeout: 50 });
    const expectation = expect(request).rejects.toMatchObject({
      name: 'ApiError',
      status: 408,
      kind: 'timeout'
    } satisfies Partial<ApiError>);
    await vi.advanceTimersByTimeAsync(50);
    await expectation;
  });

  it('blocks further console writes after 409 CLIENT_VERSION_MISMATCH while allowing logout and API key calls', async () => {
    const events: Event[] = [];
    const listener = (event: Event) => events.push(event);
    window.addEventListener(CONTRACT_MISMATCH_EVENT, listener);

    const fetchMock = vi
      .fn<Window['fetch']>()
      .mockResolvedValueOnce(
        jsonResponse(
          { success: false, data: null, error: 'client version mismatch', code: CLIENT_VERSION_MISMATCH_CODE },
          { status: 409 }
        )
      )
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { logged_out: true } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { email: 'a@example.test' } }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      await expect(putJSON('/api/admin/users/2/authorization', { role: 'admin' })).rejects.toSatisfy(
        (err: unknown) => isClientVersionMismatchError(err) && err.status === 409
      );
      expect(isConsoleContractMismatched()).toBe(true);
      expect(events).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 失配状态下阻止后续内部写提交（零网络发送，保留草稿）。
      await expect(postJSON('/api/webhooks', { name: 'draft' })).rejects.toSatisfy(
        (err: unknown) => isClientVersionMismatchError(err) && err.status === 409
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 允许退出登录，不把用户困在旧页面。
      await expect(postJSON<{ logged_out: boolean }>('/api/auth/logout', {})).resolves.toEqual({ logged_out: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 显式 API Key 调用不受控制台失配态拦截。
      await expect(postJSON<{ email: string }>('/api/generate-email', {}, { apiKey: 'key-jovemail-test' })).resolves.toEqual({
        email: 'a@example.test'
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      window.removeEventListener(CONTRACT_MISMATCH_EVENT, listener);
    }
  });

  it('marks contract mismatch when /api/version reports a missing, null, empty, or different console_contract and blocks subsequent writes', async () => {
    const base = { version: '1.0.0', commit: 'abc', buildTime: 'now' };
    const fetchMock = vi
      .fn<Window['fetch']>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { ...base, console_contract: CONSOLE_CONTRACT_VERSION } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { ...base } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { ...base, console_contract: null } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { ...base, console_contract: '   ' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { ...base, console_contract: '2025.0' } }));
    vi.stubGlobal('fetch', fetchMock);

    await api('/api/version');
    expect(isConsoleContractMismatched()).toBe(false);

    for (const label of ['missing', 'null', 'empty', 'different']) {
      resetConsoleContractMismatch();
      clearPendingGetRequests();
      const callsBefore = fetchMock.mock.calls.length;
      await api('/api/version');
      expect(isConsoleContractMismatched(), label).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(callsBefore + 1);

      await expect(postJSON('/api/webhooks', { name: 'draft' })).rejects.toSatisfy(
        (err: unknown) => isClientVersionMismatchError(err) && err.status === 409
      );
      await expect(putJSON('/api/admin/users/2/authorization', { role: 'admin' })).rejects.toSatisfy(
        (err: unknown) => isClientVersionMismatchError(err) && err.status === 409
      );
      // 失配后紧随其后的内部写均零网络发出。
      expect(fetchMock).toHaveBeenCalledTimes(callsBefore + 1);
    }
  });
});
