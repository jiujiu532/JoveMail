import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_VERSION,
  CONTRACT_MISMATCH_EVENT,
  isClientVersionMismatchError,
  isConsoleContractMismatched,
  postJSON,
  resetConsoleContractMismatch
} from '../api';
import { getVersionInfo, openapiClient, unwrapApiEnvelope } from './openapiClient';

describe('openapiClient helpers', () => {
  beforeEach(() => {
    resetConsoleContractMismatch();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetConsoleContractMismatch();
  });

  it('unwraps successful API envelopes', () => {
    const result = unwrapApiEnvelope({
      success: true,
      error: null,
      data: { domains: ['example.com'] }
    });

    expect(result.domains).toEqual(['example.com']);
  });

  it('throws ApiError for business envelopes', () => {
    expect(() =>
      unwrapApiEnvelope({
        success: false,
        error: 'domain is unavailable',
        data: null
      })
    ).toThrow(ApiError);
  });

  it('checks console_contract in getVersionInfo and marks mismatch on missing or outdated version', async () => {
    const events: Event[] = [];
    const listener = (event: Event) => events.push(event);
    window.addEventListener(CONTRACT_MISMATCH_EVENT, listener);

    const getSpy = vi
      .spyOn(openapiClient, 'GET')
      .mockResolvedValueOnce({
        data: {
          success: true,
          error: null,
          data: { version: '1.1.0', commit: 'abc', buildTime: 'now', console_contract: CONSOLE_CONTRACT_VERSION }
        },
        response: new Response(null, { status: 200 })
      } as never)
      .mockResolvedValueOnce({
        data: {
          success: true,
          error: null,
          data: { version: '1.1.0', commit: 'abc', buildTime: 'now' }
        },
        response: new Response(null, { status: 200 })
      } as never)
      .mockResolvedValueOnce({
        data: {
          success: true,
          error: null,
          data: { version: '1.1.0', commit: 'abc', buildTime: 'now', console_contract: '2025.0' }
        },
        response: new Response(null, { status: 200 })
      } as never);

    const fetchMock = vi.fn<Window['fetch']>();
    vi.stubGlobal('fetch', fetchMock);

    try {
      const okData = await getVersionInfo();
      expect(getSpy).toHaveBeenNthCalledWith(1, '/api/version');
      expect(okData.console_contract).toBe(CONSOLE_CONTRACT_VERSION);
      expect(isConsoleContractMismatched()).toBe(false);
      expect(events).toHaveLength(0);

      // 缺失 console_contract -> 标记失配并阻断后续内部写请求（零网络发出）。
      await getVersionInfo();
      expect(isConsoleContractMismatched()).toBe(true);
      expect(events).toHaveLength(1);
      await expect(postJSON('/api/batch-tasks', { name: 'blocked' })).rejects.toSatisfy(
        (err: unknown) =>
          isClientVersionMismatchError(err) &&
          err instanceof ApiError &&
          err.status === 409 &&
          err.code === CLIENT_VERSION_MISMATCH_CODE
      );
      expect(fetchMock).not.toHaveBeenCalled();

      // 重置后再验证过旧版本号同样标记失配。
      resetConsoleContractMismatch();
      await getVersionInfo();
      expect(isConsoleContractMismatched()).toBe(true);
      expect(events).toHaveLength(2);
    } finally {
      window.removeEventListener(CONTRACT_MISMATCH_EVENT, listener);
    }
  });
});
