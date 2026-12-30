import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redactHistoryText, redactQueryString, useRequestHistory } from './useRequestHistory';

const STORAGE_KEY = 'jovemail.apiExplorerHistory';

describe('useRequestHistory redaction', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  it('redacts sensitive fields in JSON bodies, responses, headers and query strings', () => {
    const rawJson = JSON.stringify({
      email: 'alice@example.test',
      key_prefix: 'key-jovemail-ab',
      plain_key: 'key-jovemail-supersecret123',
      access_key: 'ak-999',
      password: 'my-password',
      secret: 'whsec_123',
      refresh_token: 'rt_abc',
      client_secret: 'cs_xyz',
      token: 'tok_456',
      headers: {
        'X-API-Key': 'key-jovemail-header999'
      }
    });

    const redacted = JSON.parse(redactHistoryText(rawJson));
    expect(redacted.email).toBe('alice@example.test');
    expect(redacted.key_prefix).toBe('key-jovemail-ab');
    expect(redacted.plain_key).toBe('[REDACTED]');
    expect(redacted.access_key).toBe('[REDACTED]');
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.secret).toBe('[REDACTED]');
    expect(redacted.refresh_token).toBe('[REDACTED]');
    expect(redacted.client_secret).toBe('[REDACTED]');
    expect(redacted.token).toBe('[REDACTED]');
    expect(redacted.headers['X-API-Key']).toBe('[REDACTED]');

    // 截断的不完整 JSON 响应与文本头也必须脱敏
    const truncated = '{"id":1,"plain_key":"key-jovemail-secret999","refresh_token":"rt_cut_off';
    const redactedTruncated = redactHistoryText(truncated);
    expect(redactedTruncated).not.toContain('key-jovemail-secret999');
    expect(redactedTruncated).not.toContain('rt_cut_off');
    expect(redactedTruncated).toContain('[REDACTED]');

    const headerText = 'X-API-Key: key-jovemail-rawkey\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9';
    const redactedHeader = redactHistoryText(headerText);
    expect(redactedHeader).not.toContain('key-jovemail-rawkey');
    expect(redactedHeader).not.toContain('eyJhbGciOiJIUzI1NiJ9');

    const redactedQuery = redactQueryString('email=a@b.com&access_key=ak123&token=tok999&X-API-Key=key-jovemail-abc&key=sharekey-jovemail-secret9');
    expect(redactedQuery).toContain('email=a@b.com');
    expect(redactedQuery).not.toContain('ak123');
    expect(redactedQuery).not.toContain('tok999');
    expect(redactedQuery).not.toContain('key-jovemail-abc');
    expect(redactedQuery).not.toContain('sharekey-jovemail-secret9');

    // 分享响应中的 share.key / access_url / share_url 与截断场景下的 key_prefix 保留
    const shareJson = JSON.stringify({
      token_prefix: 'share-jovemail-ab',
      share: {
        key: 'sharekey-jovemail-xyz123',
        url: 'https://mail.example.test/#/shared/abc?key=sharekey-jovemail-xyz123',
        access_url: 'https://mail.example.test/api/shared/abc?key=sharekey-jovemail-xyz123'
      }
    });
    const redactedShare = JSON.parse(redactHistoryText(shareJson));
    expect(redactedShare.token_prefix).toBe('share-jovemail-ab');
    expect(redactedShare.share.key).toBe('[REDACTED]');
    expect(redactedShare.share.url).not.toContain('sharekey-jovemail-xyz123');
    expect(redactedShare.share.access_url).toBe('[REDACTED]');

    const truncatedWithPrefix = '{"key_prefix":"key-jovemail-ab","plain_key":"key-jovemail-fullsecret","tail":"cut';
    const redactedTruncPrefix = redactHistoryText(truncatedWithPrefix);
    expect(redactedTruncPrefix).toContain('"key_prefix":"key-jovemail-ab"');
    expect(redactedTruncPrefix).not.toContain('key-jovemail-fullsecret');
  });

  it('keeps history strictly in memory, scrubs legacy storage keys on mount, and redacts sensitive fields', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        {
          id: 'old-1',
          timestamp: 1000,
          endpointKey: 'POST /api/api-keys',
          apiBase: 'https://mail.example.test',
          requestPath: '/api/api-keys',
          queryString: 'token=old-secret-token',
          requestBody: JSON.stringify({ password: 'old-password', name: 'ci' }),
          responsePreview: JSON.stringify({ plain_key: 'key-jovemail-oldplain' })
        }
      ])
    );
    localStorage.setItem('jovemail_api_explorer_history', 'legacy-secret');
    sessionStorage.setItem(STORAGE_KEY, 'session-secret');

    let apiRef!: ReturnType<typeof useRequestHistory>;
    function Harness() {
      apiRef = useRequestHistory();
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness));
    });

    // 初始化时主动清除历史遗留落盘数据，且不会把旧存储加载回历史
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem('jovemail_api_explorer_history')).toBeNull();
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(apiRef.history).toHaveLength(0);

    await act(async () => {
      apiRef.addEntry({
        endpointKey: 'POST /api/generate-email',
        apiBase: 'https://mail.example.test',
        requestPath: '/api/generate-email',
        queryString: 'secret=topsecret',
        requestBody: JSON.stringify({ client_secret: 'cs_live', refresh_token: 'rt_live' }),
        responsePreview: JSON.stringify({ access_key: 'ak_live' }),
        status: 200
      });
    });

    // 仅保留在内存中且仍完成敏感字段脱敏，绝不写入 localStorage / sessionStorage
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(apiRef.history).toHaveLength(1);
    const entry = apiRef.history[0];
    expect(entry.queryString).not.toContain('topsecret');
    expect(entry.requestBody).not.toContain('cs_live');
    expect(entry.requestBody).not.toContain('rt_live');
    expect(entry.responsePreview).not.toContain('ak_live');
    expect(entry.responsePreview).toContain('[REDACTED]');
    expect(apiRef.restoreEntry(entry.id)).toEqual(entry);
  });
});
