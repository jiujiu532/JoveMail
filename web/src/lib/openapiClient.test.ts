import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  CONTRACT_MISMATCH_EVENT,
  isClientVersionMismatchError,
  isConsoleContractMismatched,
  postJSON,
  resetConsoleContractMismatch
} from '../api';
import {
  VERSION_CONFLICT_CODE,
  createInternalOpenapiClient,
  getVersionInfo,
  internalOpenapiClient,
  isVersionConflictError,
  openapiClient,
  unwrapApiEnvelope,
  unwrapInternalApiResult,
  type InternalApiSchema
} from './openapiClient';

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

const SAMPLE_MACHINE = JSON.stringify({
  base_cents: 100,
  base_api_calls: 50,
  base_draws: 1,
  levels: [{ name: 'junior', days: 0, factor_bps: 10000 }],
  prizes: [{ id: 'p1', kind: 'empty', weight: 1 }]
});

describe('internalOpenapiClient (T07 generated internal contract)', () => {
  beforeEach(() => {
    resetConsoleContractMismatch();
  });

  afterEach(() => {
    resetConsoleContractMismatch();
    vi.unstubAllGlobals();
  });

  it('attaches X-Console-Contract and handles expected_version success, omitted/0 400, and 409 VERSION_CONFLICT', async () => {
    // 模拟真实后端版本校验契约：缺键/<=0 400、同版 200 递增、陈旧 409 VERSION_CONFLICT 附最新基线。
    let serverState: InternalApiSchema<'DonateRewardSettings'> = {
      version: 2,
      min_stay_days: 7,
      commitment_days: 30,
      repair_days: 7,
      violation_days: 90,
      exit_limit: 3,
      machine_json: SAMPLE_MACHINE
    };

    const observedHeaders: Array<string | null> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      observedHeaders.push(req.headers.get(CONSOLE_CONTRACT_HEADER));
      const url = new URL(req.url, 'http://localhost');

      if (url.pathname === '/api/admin/donate-rewards/settings' && req.method === 'GET') {
        return Response.json({ success: true, data: serverState, error: null });
      }
      if (url.pathname === '/api/admin/donate-rewards/settings' && req.method === 'PUT') {
        const payload = (await req.json()) as Record<string, unknown>;
        const expected = payload.expected_version;
        if (typeof expected !== 'number' || !Number.isInteger(expected) || expected <= 0) {
          return Response.json(
            { success: false, data: null, error: 'expected_version must be a positive integer' },
            { status: 400 }
          );
        }
        if (expected !== serverState.version) {
          return Response.json(
            {
              success: false,
              code: VERSION_CONFLICT_CODE,
              error: 'settings were updated elsewhere',
              data: { current_version: serverState.version, latest: serverState }
            },
            { status: 409 }
          );
        }
        serverState = {
          ...serverState,
          min_stay_days: Number(payload.min_stay_days),
          commitment_days: Number(payload.commitment_days),
          repair_days: Number(payload.repair_days),
          violation_days: Number(payload.violation_days),
          exit_limit: Number(payload.exit_limit),
          machine_json: String(payload.machine_json),
          version: serverState.version + 1
        };
        return Response.json({ success: true, data: serverState, error: null });
      }
      return Response.json({ success: false, data: null, error: 'not found' }, { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    // 1. GET 读取当前版本 v2
    const loaded = unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
      await internalOpenapiClient.GET('/api/admin/donate-rewards/settings')
    );
    expect(loaded.version).toBe(2);

    // 2. 同版 PUT expected_version=2 -> 成功升至 v3
    const saved = unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
      await internalOpenapiClient.PUT('/api/admin/donate-rewards/settings', {
        body: {
          expected_version: 2,
          min_stay_days: 10,
          commitment_days: 45,
          repair_days: 7,
          violation_days: 90,
          exit_limit: 3,
          machine_json: SAMPLE_MACHINE
        }
      })
    );
    expect(saved.version).toBe(3);
    expect(saved.min_stay_days).toBe(10);

    // 3a. 省略 expected_version 键 -> 400
    let omittedVersionErr: unknown;
    try {
      unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
        await internalOpenapiClient.PUT('/api/admin/donate-rewards/settings', {
          body: {
            min_stay_days: 12,
            commitment_days: 45,
            repair_days: 7,
            violation_days: 90,
            exit_limit: 3,
            machine_json: SAMPLE_MACHINE
          } as never
        })
      );
    } catch (error) {
      omittedVersionErr = error;
    }
    expect(omittedVersionErr).toBeInstanceOf(ApiError);
    expect((omittedVersionErr as ApiError).httpStatus).toBe(400);
    expect(isVersionConflictError(omittedVersionErr)).toBe(false);

    // 3b. 非正整数 expected_version=0 -> 400
    let badVersionErr: unknown;
    try {
      unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
        await internalOpenapiClient.PUT('/api/admin/donate-rewards/settings', {
          body: {
            expected_version: 0,
            min_stay_days: 12,
            commitment_days: 45,
            repair_days: 7,
            violation_days: 90,
            exit_limit: 3,
            machine_json: SAMPLE_MACHINE
          }
        })
      );
    } catch (error) {
      badVersionErr = error;
    }
    expect(badVersionErr).toBeInstanceOf(ApiError);
    expect((badVersionErr as ApiError).httpStatus).toBe(400);
    expect(isVersionConflictError(badVersionErr)).toBe(false);
    expect(isClientVersionMismatchError(badVersionErr)).toBe(false);

    // 4. 陈旧版本 expected_version=2（当前已为 v3）-> 409 VERSION_CONFLICT 附最新基线，绝不触发契约失配
    let conflictErr: unknown;
    try {
      unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
        await internalOpenapiClient.PUT('/api/admin/donate-rewards/settings', {
          body: {
            expected_version: 2,
            min_stay_days: 5,
            commitment_days: 30,
            repair_days: 7,
            violation_days: 90,
            exit_limit: 3,
            machine_json: SAMPLE_MACHINE
          }
        })
      );
    } catch (error) {
      conflictErr = error;
    }
    expect(isVersionConflictError<InternalApiSchema<'DonateRewardSettings'>>(conflictErr)).toBe(true);
    expect(isClientVersionMismatchError(conflictErr)).toBe(false);
    expect(isConsoleContractMismatched()).toBe(false);
    if (isVersionConflictError<InternalApiSchema<'DonateRewardSettings'>>(conflictErr)) {
      expect(conflictErr.data.current_version).toBe(3);
      expect(conflictErr.data.latest.min_stay_days).toBe(10);
    }

    expect(observedHeaders.every((header) => header === CONSOLE_CONTRACT_VERSION)).toBe(true);
  });

  it('distinguishes 409 CLIENT_VERSION_MISMATCH from VERSION_CONFLICT, blocks protected writes, and exempts logout', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        return Response.json({ success: true, data: {}, error: null });
      }
      if (req.method === 'PATCH') {
        return Response.json(
          {
            success: false,
            code: CLIENT_VERSION_MISMATCH_CODE,
            error: 'client version mismatch',
            data: null
          },
          { status: 409 }
        );
      }
      return Response.json({
        success: true,
        error: null,
        data: {
          version: 1,
          outlook_unit_cents: 100,
          domain_unit_cents: 50,
          api_pack_cents: 500,
          api_pack_calls: 1000,
          topup_cents: 1000
        }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    let mismatchErr: unknown;
    try {
      unwrapInternalApiResult<InternalApiSchema<'EnvelopeAdminBillingRules'>>(
        await internalOpenapiClient.PATCH('/api/admin/billing-rules', {
          body: { expected_version: 1, topup_cents: 2000 }
        })
      );
    } catch (error) {
      mismatchErr = error;
    }

    expect(isClientVersionMismatchError(mismatchErr)).toBe(true);
    expect(isVersionConflictError(mismatchErr)).toBe(false);
    expect(isConsoleContractMismatched()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 进入同版失配态后，再次受保护写请求必须在客户端中间件被立即阻断，不再发出网络请求。
    let blockedErr: unknown;
    try {
      await internalOpenapiClient.PATCH('/api/admin/billing-rules', {
        body: { expected_version: 1, topup_cents: 3000 }
      });
    } catch (error) {
      blockedErr = error;
    }
    expect(isClientVersionMismatchError(blockedErr)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 免阻断路径（如登出）仍允许放行。
    const logoutRes = await internalOpenapiClient.POST('/api/auth/logout' as never);
    expect(logoutRes.response.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 只读 GET 不受写阻断限制。
    const rules = unwrapInternalApiResult<InternalApiSchema<'EnvelopeAdminBillingRules'>>(
      await internalOpenapiClient.GET('/api/admin/billing-rules')
    );
    expect(rules.version).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

const runtimeEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
const LIVE_API_BASE = runtimeEnv?.JOVEMAIL_LIVE_API_BASE;
const LIVE_COOKIE = runtimeEnv?.JOVEMAIL_LIVE_COOKIE ?? '';
const LIVE_ORIGIN = runtimeEnv?.JOVEMAIL_LIVE_ORIGIN ?? LIVE_API_BASE ?? '';

describe.runIf(Boolean(LIVE_API_BASE))(
  'internalOpenapiClient against real Go handler (T07)',
  () => {
    beforeEach(() => {
      resetConsoleContractMismatch();
    });

    afterEach(() => {
      resetConsoleContractMismatch();
    });

    it('verifies expected_version success, omitted/0 400, stale 409 VERSION_CONFLICT, no revision leak, and history diff on real Go server', async () => {
      const liveFetch = async (request: Request): Promise<Response> => {
        const headers = new Headers(request.headers);
        if (LIVE_COOKIE) headers.set('Cookie', LIVE_COOKIE);
        if (LIVE_ORIGIN) headers.set('Origin', LIVE_ORIGIN);
        headers.set('Sec-Fetch-Site', 'same-origin');
        // 仅补充会话 Cookie 与同源 Origin，完整保留 internalContractMiddleware 写入的 X-Console-Contract 与原始请求体。
        const forwarded = new Request(request, { headers });
        return globalThis.fetch(forwarded);
      };

      const liveClient = createInternalOpenapiClient({
        baseUrl: LIVE_API_BASE!,
        fetch: liveFetch
      });

      // 1. GET /api/admin/donate-rewards/settings 返回 version 且绝不暴露底层 revision 字段
      const initial = unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
        await liveClient.GET('/api/admin/donate-rewards/settings')
      );
      expect(initial.version).toBe(1);
      expect('revision' in (initial as Record<string, unknown>)).toBe(false);

      // 2. 同版 PUT (expected_version=1) -> 200，version 递增为 2，且仍无 revision 字段
      const saved = unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
        await liveClient.PUT('/api/admin/donate-rewards/settings', {
          body: {
            expected_version: 1,
            min_stay_days: 10,
            commitment_days: 45,
            repair_days: 7,
            violation_days: 90,
            exit_limit: 3,
            machine_json: SAMPLE_MACHINE
          }
        })
      );
      expect(saved.version).toBe(2);
      expect(saved.min_stay_days).toBe(10);
      expect(saved.commitment_days).toBe(45);
      expect('revision' in (saved as Record<string, unknown>)).toBe(false);

      // 3. 省略 expected_version 键 -> 真实 Go 处理器返回 400
      let omittedErr: unknown;
      try {
        unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
          await liveClient.PUT('/api/admin/donate-rewards/settings', {
            body: {
              min_stay_days: 11,
              commitment_days: 45,
              repair_days: 7,
              violation_days: 90,
              exit_limit: 3,
              machine_json: SAMPLE_MACHINE
            } as never
          })
        );
      } catch (error) {
        omittedErr = error;
      }
      expect(omittedErr).toBeInstanceOf(ApiError);
      expect((omittedErr as ApiError).httpStatus).toBe(400);
      expect(isVersionConflictError(omittedErr)).toBe(false);

      // 4. expected_version=0 -> 真实 Go 处理器返回 400
      let zeroErr: unknown;
      try {
        unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
          await liveClient.PUT('/api/admin/donate-rewards/settings', {
            body: {
              expected_version: 0,
              min_stay_days: 11,
              commitment_days: 45,
              repair_days: 7,
              violation_days: 90,
              exit_limit: 3,
              machine_json: SAMPLE_MACHINE
            }
          })
        );
      } catch (error) {
        zeroErr = error;
      }
      expect(zeroErr).toBeInstanceOf(ApiError);
      expect((zeroErr as ApiError).httpStatus).toBe(400);

      // 5. 陈旧 expected_version=1 -> 真实 Go 处理器返回 409 VERSION_CONFLICT（不触发 CLIENT_VERSION_MISMATCH）
      let staleErr: unknown;
      try {
        unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardSettings'>>(
          await liveClient.PUT('/api/admin/donate-rewards/settings', {
            body: {
              expected_version: 1,
              min_stay_days: 5,
              commitment_days: 20,
              repair_days: 7,
              violation_days: 90,
              exit_limit: 3,
              machine_json: SAMPLE_MACHINE
            }
          })
        );
      } catch (error) {
        staleErr = error;
      }
      expect(isVersionConflictError<InternalApiSchema<'DonateRewardSettings'>>(staleErr)).toBe(true);
      expect(isClientVersionMismatchError(staleErr)).toBe(false);
      expect(isConsoleContractMismatched()).toBe(false);
      if (isVersionConflictError<InternalApiSchema<'DonateRewardSettings'>>(staleErr)) {
        expect(staleErr.data.current_version).toBe(2);
        expect(staleErr.data.latest.min_stay_days).toBe(10);
        expect('revision' in (staleErr.data.latest as Record<string, unknown>)).toBe(false);
      }

      // 6. 校验历史列表与 v2 详情 diff 接口
      const historyList = unwrapInternalApiResult<InternalApiSchema<'EnvelopeConfigHistoryList'>>(
        await liveClient.GET('/api/admin/donate-rewards/settings/history')
      );
      expect(historyList.items.map((item) => item.version)).toEqual([2, 1]);
      expect(historyList.items[0].change_count).toBeGreaterThan(0);

      const historyV2 = unwrapInternalApiResult<InternalApiSchema<'EnvelopeDonateRewardHistoryDetail'>>(
        await liveClient.GET('/api/admin/donate-rewards/settings/history/{version}', {
          params: { path: { version: '2' } }
        })
      );
      expect(historyV2.version).toBe(2);
      expect(historyV2.previous_version).toBe(1);
      expect(historyV2.snapshot.min_stay_days).toBe(10);
      expect(historyV2.changes.some((diff) => diff.field === 'min_stay_days')).toBe(true);
    });
  }
);
