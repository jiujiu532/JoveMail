import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPendingGetRequests } from '../../api';
import {
  listPublicMail,
  listPublicMailboxes,
  listPublicSources,
  patchAdminPublicSource,
  purchasePublicCatalog,
  putPublicSourceCredential
} from './publicMailboxApi';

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

describe('publicMailboxApi', () => {
  beforeEach(() => {
    clearPendingGetRequests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPendingGetRequests();
  });

  it('hits public-sources / public-mail / purchase paths and never first-party emails', async () => {
    const fetchMock = vi.fn<Window['fetch']>(async (input, init) => {
      const url = requestUrl([input, init]);
      if (url.includes('/api/public-sources/') && url.includes('/credential')) {
        return jsonResponse({ success: true, data: { configured: true } });
      }
      if (url.includes('/api/public-sources')) {
        return jsonResponse({
          success: true,
          data: {
            items: [{ source_id: 'guerrilla', enabled: true, credential_mode: 'none', user_configured: false, site_configured: false }],
            buy_min: 1,
            buy_max: 20,
            ttl_min_hours: 0,
            ttl_max_hours: 72
          }
        });
      }
      if (url.includes('/api/public-catalog/purchase')) {
        return jsonResponse({ success: true, data: { items: [] } });
      }
      if (url.includes('/api/public-mailboxes')) {
        return jsonResponse({ success: true, data: [] });
      }
      if (url.includes('/api/public-mail?')) {
        return jsonResponse({ success: true, data: [] });
      }
      if (url.includes('/api/admin/public-sources/')) {
        return jsonResponse({ success: true, data: { ok: true } });
      }
      return jsonResponse({ success: false, error: 'unexpected' }, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await listPublicSources();
    await putPublicSourceCredential('gptmail', 'secret-value');
    await purchasePublicCatalog({ source_id: 'guerrilla', count: 1, ttl_hours: 0, credential: 'none' });
    await listPublicMailboxes();
    await listPublicMail(9);
    await patchAdminPublicSource('yyds', { enabled: true, credential_mode: 'user_only' });

    const urls = fetchMock.mock.calls.map((call) => requestUrl(call));
    expect(urls.some((url) => url.includes('/api/public-sources'))).toBe(true);
    expect(urls.some((url) => url.includes('/api/public-catalog/purchase'))).toBe(true);
    expect(urls.some((url) => url.includes('/api/public-mail?mailbox_id=9'))).toBe(true);
    expect(urls.some((url) => url.includes('/api/emails'))).toBe(false);
    expect(JSON.stringify(urls)).not.toContain('cloudflare');
    expect(JSON.stringify(urls)).not.toContain('duckmail');
  });
});
