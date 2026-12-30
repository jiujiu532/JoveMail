import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  clearPendingGetRequests,
  isClientVersionMismatchError,
  isConsoleContractMismatched,
  resetConsoleContractMismatch
} from '../../api';
import { partialImportCount } from './syncOutcome';
import {
  IDEMPOTENCY_CONFLICT_CODE,
  PREVIEW_EXPIRED_CODE,
  TARGET_SCOPE_CHANGED_CODE,
  createRemoteRefreshJob,
  createRemoteRefreshJobWithReceipt,
  deleteAdminRemoteInventoryMessage,
  exportSelectedRemoteConnections,
  getRemoteRefreshJob,
  isRefreshIdempotencyConflictError,
  isRefreshPreviewExpiredError,
  isRefreshPreviewStaleError,
  isRefreshTargetScopeChangedError,
  listAdminRemoteInventory,
  listRemoteRefreshJobs,
  listRemoteRefreshLogs,
  previewExternalAccountsRefresh,
  pullAllRemoteMessages,
  purchaseAdvancedCatalog,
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
    resetConsoleContractMismatch();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPendingGetRequests();
    resetConsoleContractMismatch();
  });

  it('preserves an explicitly empty selection so the server can reject it', async () => {
    const request = vi.fn<Window['fetch']>().mockResolvedValueOnce(
      jsonResponse({ success: false, error: 'invalid selection' }, { status: 400 })
    );
    vi.stubGlobal('fetch', request);
    await expect(createRemoteRefreshJob({ family: 'gmail', connection_ids: [] })).rejects.toMatchObject({ status: 400 });
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({ family: 'gmail', connection_ids: [] });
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
    await listRemoteRefreshLogs('gmail', { jobId: 9, limit: 50, beforeId: 123 });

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
          url.includes('job_id=9') && url.includes('before_id=123') && url.includes('limit=50')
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

  it('calls POST /api/app/external-accounts/refresh-preview with scope filters and preserves preview_token + target_hash', async () => {
    const previewPayload = {
      scope_mode: 'matching' as const,
      total_matched: 150,
      eligible_count: 148,
      rejected_count: 2,
      cross_page_execution_supported: true,
      max_batch_size: 50,
      preview_token: 'tok-preview-150',
      groups: [
        {
          family: 'outlook' as const,
          eligible_count: 100,
          connection_ids: [1, 2],
          exceeds_single_batch: true,
          target_hash: 'hash-out-100'
        },
        {
          family: 'gmail' as const,
          eligible_count: 48,
          connection_ids: [3],
          exceeds_single_batch: false,
          target_hash: 'hash-gm-48'
        }
      ]
    };
    const fetchMock = vi.fn<Window['fetch']>().mockResolvedValueOnce(
      jsonResponse({ success: true, data: previewPayload })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await previewExternalAccountsRefresh({
      scope_mode: 'matching',
      status: 'error',
      q: 'vip',
      created_from: '2026-12-01T00:00:00Z',
      created_before: '2026-12-29T00:00:00Z'
    });

    expect(result).toEqual(previewPayload);
    expect(requestUrl(fetchMock.mock.calls[0])).toBe('/api/app/external-accounts/refresh-preview');
    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      scope_mode: 'matching',
      status: 'error',
      q: 'vip',
      created_from: '2026-12-01T00:00:00Z',
      created_before: '2026-12-29T00:00:00Z'
    });
  });

  it('sends preview_token without connection_ids and identifies 409 PREVIEW_EXPIRED / TARGET_SCOPE_CHANGED', async () => {
    const fetchMock = vi
      .fn<Window['fetch']>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            success: true,
            data: {
              id: 91,
              family: 'outlook',
              request_id: 'intent-tok-1',
              status: 'queued',
              total: 100,
              succeeded: 0,
              failed: 0,
              skipped: 0,
              unknown: 0,
              has_persisted_items: true,
              revision: 1,
              concurrency: 20
            }
          },
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            success: false,
            error: 'refresh target scope changed',
            code: TARGET_SCOPE_CHANGED_CODE
          },
          { status: 409 }
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            success: false,
            error: 'refresh preview expired',
            code: PREVIEW_EXPIRED_CODE
          },
          { status: 409 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const receipt = await createRemoteRefreshJobWithReceipt({
      family: 'outlook',
      preview_token: 'tok-preview-150',
      // 即使调用者误传入 connection_ids，也必须被严格剥离以遵守后端互斥契约。
      connection_ids: [1, 2],
      request_id: 'intent-tok-1'
    });
    expect(receipt.job.id).toBe(91);
    expect(receipt.job.status).toBe('queued');
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(sentBody).toEqual({
      family: 'outlook',
      only_failed: false,
      preview_token: 'tok-preview-150',
      request_id: 'intent-tok-1'
    });
    expect(sentBody).not.toHaveProperty('connection_ids');

    await expect(
      createRemoteRefreshJobWithReceipt({
        family: 'outlook',
        preview_token: 'tok-preview-changed',
        request_id: 'intent-tok-2'
      })
    ).rejects.toSatisfy(
      (err: unknown) => isRefreshTargetScopeChangedError(err) && isRefreshPreviewStaleError(err)
    );

    await expect(
      createRemoteRefreshJobWithReceipt({
        family: 'outlook',
        preview_token: 'tok-preview-expired',
        request_id: 'intent-tok-3'
      })
    ).rejects.toSatisfy(
      (err: unknown) => isRefreshPreviewExpiredError(err) && isRefreshPreviewStaleError(err)
    );
  });

  it('forwards request_id on createRemoteRefreshJobWithReceipt, unwraps { job, idempotent }, and identifies 409 IDEMPOTENCY_CONFLICT', async () => {
    const fetchMock = vi
      .fn<Window['fetch']>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            success: true,
            data: {
              job: {
                id: 88,
                family: 'gmail',
                request_id: 'intent-1',
                status: 'running',
                total: 2,
                succeeded: 0,
                failed: 0,
                concurrency: 20
              },
              idempotent: true
            }
          },
          { status: 202 }
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            success: false,
            error: 'idempotency conflict',
            code: IDEMPOTENCY_CONFLICT_CODE
          },
          { status: 409 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const receipt = await createRemoteRefreshJobWithReceipt({
      family: 'gmail',
      connection_ids: [1, 2],
      request_id: 'intent-1'
    });
    expect(receipt.idempotent).toBe(true);
    expect(receipt.job.id).toBe(88);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      family: 'gmail',
      only_failed: false,
      connection_ids: [1, 2],
      request_id: 'intent-1'
    });

    await expect(
      createRemoteRefreshJobWithReceipt({
        family: 'gmail',
        connection_ids: [1, 3],
        request_id: 'intent-1'
      })
    ).rejects.toSatisfy((err: unknown) => isRefreshIdempotencyConflictError(err));
  });

  it('passes request_id on listRemoteRefreshJobs and strictly filters out wrong-family rows', async () => {
    const fetchMock = vi.fn<Window['fetch']>().mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: [
          { id: 51, family: 'gmail', request_id: 'intent-xyz', status: 'running', total: 1, succeeded: 0, failed: 0, concurrency: 20 },
          { id: 52, family: 'outlook', request_id: 'intent-xyz', status: 'running', total: 1, succeeded: 0, failed: 0, concurrency: 20 }
        ]
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await listRemoteRefreshJobs('gmail', 10, 'intent-xyz');
    const url = requestUrl(fetchMock.mock.calls[0]);
    expect(url).toContain('/api/remote-connections/refresh-jobs?');
    expect(url).toContain('family=gmail');
    expect(url).toContain('limit=10');
    expect(url).toContain('request_id=intent-xyz');
    expect(jobs.map((job) => job.id)).toEqual([51]);
  });
});

describe('advanced purchase / pull-all / admin inventory', () => {
  beforeEach(() => {
    clearPendingGetRequests();
    resetConsoleContractMismatch();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPendingGetRequests();
    resetConsoleContractMismatch();
  });

  it('posts outlook purchase without secrets in the body', async () => {
    const fetchMock = vi.fn<Window['fetch']>(async () =>
      jsonResponse({
        success: true,
        data: {
          items: [{ id: 9, address: 'a@outlook.com', family: 'outlook', provider_kind: 'microsoft_graph' }]
        }
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const order = { family: 'outlook' as const, count: 2, terms_version: 'inventory-v1',
      request_id: crypto.randomUUID(), expected_cents: 246, expected_hours: 6 };
    const extras = { pool_id: 1, address: 'old@example.test', assignment_id: 8 };
    const result = await purchaseAdvancedCatalog({ ...order, ...extras });
    expect(result.items).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/secret|refresh|cipher/i);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('/api/advanced-catalog/purchase');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(order);
    expect(String(init?.body)).not.toMatch(/secret|refresh|cipher/i);
  });

  it('exposes only confirmed partial progress to the caller and excludes the payload from serialized errors', async () => {
    const data = { imported: 4, complete: false, stopped_reason: 'incomplete' };
    const err = new ApiError('Sync interrupted', 400, { data });
    expect(partialImportCount(err)).toBe(4);
    expect(JSON.stringify(err)).not.toContain('imported');
    for (const invalid of [null, {}, { ...data, complete: true }, { ...data, imported: -1 }, { ...data, imported: '4' }]) {
      expect(partialImportCount(new ApiError('Sync interrupted', 400, { data: invalid }))).toBeNull();
    }
  });

  it('posts pull-all with family on the query string', async () => {
    const fetchMock = vi.fn<Window['fetch']>(async () =>
      jsonResponse({ success: true, data: { imported: 3, complete: false, folders: ['inbox', 'junk'], stopped_reason: 'storage_exhausted' } })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await pullAllRemoteMessages('outlook', 12);
    expect(result.imported).toBe(3);
    expect(result.stopped_reason).toBe('storage_exhausted');
    expect(result.complete).toBe(false);
    expect(result.folders).toEqual(['inbox', 'junk']);
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/remote-connections/12/pull-all?family=outlook');
  });

  it('lists admin inventory and deletes with delete_provider flag', async () => {
    const fetchMock = vi.fn<Window['fetch']>(async (input) => {
      const url = typeof input === 'string' ? input : String((input as Request).url ?? input);
      if (url.includes('/messages/')) {
        return jsonResponse({ success: true, data: { freed: true } });
      }
      return jsonResponse({
        success: true,
        data: { items: [{ id: 4, address: 'pool@outlook.com', provider_kind: 'microsoft_graph' }], page: 1, per_page: 20, total: 1, total_pages: 1 }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await listAdminRemoteInventory({ family: 'outlook', page: 1, perPage: 20 });
    await deleteAdminRemoteInventoryMessage(4, 'm1', { delete_provider: true });

    const urls = fetchMock.mock.calls.map((call) => requestUrl(call));
    expect(urls[0]).toContain('/api/admin/remote-inventory?');
    expect(urls[0]).toContain('family=outlook');
    expect(urls[1]).toBe('/api/admin/remote-inventory/4/messages/m1');
    expect(fetchMock.mock.calls[1][1]?.method).toBe('DELETE');
    expect(String(fetchMock.mock.calls[1][1]?.body)).toBe(JSON.stringify({ delete_provider: true }));
  });

  it('sends X-Console-Contract on exportSelectedRemoteConnections and blocks retries after 409 CLIENT_VERSION_MISMATCH', async () => {
    const fetchMock = vi.fn<Window['fetch']>().mockResolvedValueOnce(
      jsonResponse(
        { success: false, data: null, error: 'client version mismatch', code: CLIENT_VERSION_MISMATCH_CODE },
        { status: 409 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(exportSelectedRemoteConnections('gmail', [1, 2], 'tok-once')).rejects.toSatisfy(
      (err: unknown) => isClientVersionMismatchError(err) && err.status === 409
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get(CONSOLE_CONTRACT_HEADER)).toBe(CONSOLE_CONTRACT_VERSION);
    expect(isConsoleContractMismatched()).toBe(true);

    // 失配态下二次调用必须零网络请求直接抛错，防止重复触发写入。
    await expect(exportSelectedRemoteConnections('gmail', [1, 2], 'tok-once')).rejects.toSatisfy(
      (err: unknown) => isClientVersionMismatchError(err) && err.status === 409
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
