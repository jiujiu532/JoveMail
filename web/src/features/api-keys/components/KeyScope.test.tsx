import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store';
import { apiKeysQueryKey } from '../queries';
import type { APIKey } from '../types';
import { CreateApiKeyDialog } from './CreateApiKeyDialog';
import { KeyPolicyDialog } from './KeyPolicyDialog';

vi.mock('../../../lib/clipboard', () => ({ copy: vi.fn(async () => true) }));

const item: APIKey = {
  id: 7, name: 'reader', key_prefix: 'masked', enabled: true,
  daily_limit: 20, total_limit: 100, used_today: 0, total_used: 0,
  created_at: '2026-12-01T00:00:00Z'
};
const defaults = { operations: ['listMailboxes', 'listEmails', 'getEmail'], all_resources: true };

function response(data: unknown, status = 200) {
  return Response.json({ success: status === 200, data }, { status });
}

function get<T extends HTMLElement = HTMLElement>(selector: string) {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing ${selector}`);
  return node;
}

async function click(selector: string) {
  await act(async () => get(selector).click());
}

function input(field: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const submit = 'button[type="submit"]';
const saveDisabled = () => get<HTMLButtonElement>(submit).disabled;

describe('API key permissions', () => {
  let host: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  const close = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    close.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  async function render(dialog: ReactNode, fetcher: typeof fetch) {
    vi.stubGlobal('fetch', fetcher);
    await act(async () => root.render(<QueryClientProvider client={client}>{dialog}</QueryClientProvider>));
  }

  const chooseOperations = '[aria-controls="key-operations"]';
  const operation = (op: string) => `#key-operations input[value="${op}"]`;
  const mode = (mode: string) => `[data-segmented-tab-value="${mode}"]`;
  const pick = (id: number) => `[role="group"] input[value="${id}"]`;

  async function resource(title: string) {
    const button = Array.from(document.querySelectorAll('button')).find(node => node.textContent?.startsWith(`${title} ·`));
    if (!button) throw new Error(`Missing ${title}`);
    await act(async () => button.click());
  }

  async function waitForElement(selector: string) {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      expect(document.querySelector(selector)).not.toBeNull();
    });
  }

  it('creates with just three read operations, all owned resources and no leases or spending', async () => {
    const writes: unknown[] = [];
    await render(<CreateApiKeyDialog open onClose={close} />, async (url, init) => {
      if (String(url) === '/api/quota/usage') return response([]);
      writes.push([String(url), init?.method, JSON.parse(String(init?.body))]);
      return response(null, 400);
    });
    const fields = document.querySelectorAll<HTMLInputElement>('.api-key-form .api-key-field input');
    input(fields[0], 'reader');
    input(fields[1], '25');
    input(fields[2], '125');
    await click(submit);
    expect(writes).toEqual([['/api/api-keys', 'POST', {
      scope: defaults, name: 'reader', daily_limit: 25, total_limit: 125, allow_mailbox_spend: false,
      allow_api_wallet: false, auto_exchange: false, exchange_daily_cents: 0, exchange_monthly_cents: 0
    }]]);
    expect(document.body.textContent).toContain('查看邮箱列表');
    expect(document.body.textContent).toContain('读取邮件正文');
    expect(document.body.textContent).toContain('当前和未来');
    expect(fields[0].value).toBe('reader');
  });

  it('validates the operation dependencies without silently granting more permissions', async () => {
    const fetcher = vi.fn(async () => response([]));
    await render(<KeyPolicyDialog item={{ ...item, scope: defaults }} close={close} />, fetcher);
    await click(chooseOperations);
    expect(Array.from(document.querySelectorAll<HTMLInputElement>('#key-operations input'), node => node.value).sort()).toEqual([
      'listMailboxes', 'listEmails', 'getEmail', 'nextEmail', 'markEmailRead', 'downloadEmailAttachment',
      'downloadEmailRaw', 'deleteEmail', 'clearEmails', 'deleteMailbox', 'generateEmail', 'generateShare',
      'purchaseDomainCatalog', 'availableDomains', 'stats', 'listRemoteMailAccounts', 'listRemoteMail',
      'getRemoteMailMessage', 'nextRemoteMail'
    ].sort());
    for (const op of defaults.operations) await click(operation(op));
    expect(saveDisabled()).toBe(true);
    expect(get('[role="alert"]').textContent).toContain('至少选择一项操作');
    await click(operation('generateShare'));
    expect(saveDisabled()).toBe(true);
    expect(get('[role="alert"]').textContent).toContain('同时允许创建');
    await click(operation('generateEmail'));
    expect(saveDisabled()).toBe(false);
    await click(operation('stats'));
    await click(mode('selected'));
    expect(saveDisabled()).toBe(true);
    expect(get('[role="alert"]').textContent).toContain('统计须选择全部资源');
    await click(operation('stats'));
    expect(saveDisabled()).toBe(true);
    expect(get('[role="alert"]').textContent).toContain('至少选择一个资源');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('combines all four kinds, keeps unmatched IDs and accepts reordered PATCH confirmations', async () => {
    const initial = { operations: ['getEmail', 'listRemoteMail'], all_resources: false, mailbox_ids: [85] };
    const key = { ...item, scope: initial };
    const writes: unknown[] = [];
    const searches: string[] = [];
    client.setQueryData(apiKeysQueryKey, [key]);
    await render(<KeyPolicyDialog item={key} close={close} />, async (url, init) => {
      if (init?.method === 'PATCH') {
        const payload = JSON.parse(String(init.body));
        writes.push([String(url), payload]);
        return response({ ...item, scope: { ...payload.scope, operations: ['listRemoteMail', 'getEmail'], mailbox_ids: [2, 1, 85] } });
      }
      const parsed = new URL(String(url), 'https://example.test');
      searches.push(parsed.pathname + parsed.search);
      const kind = parsed.searchParams.get('kind');
      const id = parsed.searchParams.get('q') ? 2 : 1;
      return response([{ id, label: `${kind}-${id}@example.test` }]);
    });
    expect(searches).toEqual([]);
    expect(saveDisabled()).toBe(true);
    await resource('指定邮箱');
    await waitForElement(pick(1));
    await click(pick(1));
    const search = get<HTMLInputElement>('input[type="search"]');
    input(search, 'a+b&c');
    expect(search.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }))).toBe(false);
    await waitForElement(pick(2));
    expect(get('[aria-label="移除 指定邮箱 #85"]')).toBeDefined();
    expect(get('[aria-label="移除 指定邮箱 #1"]').textContent).toContain('mailbox-1');
    await click(pick(2));
    for (const title of ['指定域名', '自绑邮箱', '指定租约']) {
      await resource(title);
      await waitForElement(pick(1));
      await click(pick(1));
    }
    expect(searches).toEqual(['mailbox&q=', 'mailbox&q=a%2Bb%26c', 'domain&q=', 'connection&q=', 'assignment&q=']
      .map(suffix => `/api/api-keys/resources?kind=${suffix}`));
    await click(submit);
    const scope = { ...initial, mailbox_ids: [85, 1, 2], domain_ids: [1], connection_ids: [1], assignment_ids: [1] };
    expect(writes).toEqual([['/api/api-keys/7', { scope }]]);
    expect(close).toHaveBeenCalledOnce();
    expect(client.getQueryData(apiKeysQueryKey)).toEqual([{ ...item, scope }]);
  });

  it('retains explicit leases when switching to all resources and drops the other IDs', async () => {
    const initial = { ...defaults, all_resources: false, mailbox_ids: [1], domain_ids: [2], connection_ids: [3], assignment_ids: [4] };
    const writes: unknown[] = [];
    await render(<KeyPolicyDialog item={{ ...item, scope: initial }} close={close} />, async (_, init) => {
      const payload = JSON.parse(String(init?.body));
      writes.push(payload);
      return response({ ...item, ...payload });
    });
    await click(mode('all'));
    expect(document.querySelector('[aria-label="移除 指定邮箱 #1"]')).toBeNull();
    expect(get('[aria-label="移除 指定租约 #4"]')).toBeDefined();
    await click(mode('selected'));
    expect(saveDisabled()).toBe(true);
    await click(mode('all'));
    await click(submit);
    expect(writes).toEqual([{ scope: { ...defaults, assignment_ids: [4] } }]);
  });

  it('omits unchanged scope for a wallet edit even after deselecting and reselecting an operation', async () => {
    const writes: unknown[] = [];
    await render(<KeyPolicyDialog item={{ ...item, scope: defaults }} close={close} />, async (_, init) => {
      const payload = JSON.parse(String(init?.body));
      writes.push(payload);
      return response({ ...item, ...payload });
    });
    await click(chooseOperations);
    await click(operation('listMailboxes'));
    await click(operation('listMailboxes'));
    expect(saveDisabled()).toBe(true);
    await click('[aria-label="允许余额购箱"]');
    await click(submit);
    expect(writes).toEqual([{ allow_mailbox_spend: true }]);
  });

  it('cannot edit the operations, resources or mailbox spending of a task key', async () => {
    useAppStore.setState({ language: 'en-US' });
    const writes: unknown[] = [];
    await render(<KeyPolicyDialog item={{ ...item, batch_task_id: 55, scope: defaults }} close={close} />, async (_, init) => {
      const payload = JSON.parse(String(init?.body));
      writes.push(payload);
      return response({ ...item, ...payload });
    });
    expect(document.body.textContent).toContain('Read-only access to task #55');
    expect(document.querySelector(chooseOperations)).toBeNull();
    expect(document.querySelector(mode('all'))).toBeNull();
    expect(document.querySelector('[aria-label="Spend wallet funds on mailboxes"]')).toBeNull();
    input(get<HTMLInputElement>('.api-key-field input'), '31');
    await click(submit);
    expect(writes).toEqual([{ daily_limit: 31 }]);
  });

  it('can retry a failed resource query and authorize just the current lease', async () => {
    const initial = { operations: ['listRemoteMail'], all_resources: true };
    let searches = 0;
    const writes: unknown[] = [];
    await render(<KeyPolicyDialog item={{ ...item, scope: initial }} close={close} />, async (url, init) => {
      if (init?.method === 'PATCH') {
        const payload = JSON.parse(String(init.body));
        writes.push(payload);
        return response({ ...item, ...payload });
      }
      expect(String(url)).toBe('/api/api-keys/resources?kind=assignment&q=');
      searches++;
      return searches === 1 ? response(null, 500) : response([{ id: 55, label: 'lease@example.test' }]);
    });
    await click(mode('selected'));
    await resource('指定租约');
    await waitForElement('[role="alert"] button');
    await click('[role="alert"] button');
    await waitForElement(pick(55));
    await click(pick(55));
    expect(saveDisabled()).toBe(false);
    await click('[aria-label="移除 指定租约 #55"]');
    expect(saveDisabled()).toBe(true);
    await click(pick(55));
    await click(submit);
    expect(searches).toBe(2);
    expect(writes).toEqual([{ scope: { operations: ['listRemoteMail'], all_resources: false, assignment_ids: [55] } }]);
  });

  it('preserves expiry checks, sends a custom scope and caches only the confirmed public key record', async () => {
    const granted = { ...defaults, operations: ['listMailboxes', 'listEmails'], assignment_ids: [19] };
    const writes: unknown[] = [];
    const record = { ...item, scope: granted };
    await render(<CreateApiKeyDialog open onClose={close} />, async (url, init) => {
      if (String(url) === '/api/quota/usage') return response([]);
      if (String(url).startsWith('/api/api-keys/resources?')) return response([{ id: 19, label: 'lease@example.test' }]);
      writes.push(JSON.parse(String(init?.body)));
      return response({ api_key: record, plain_key: '[redacted]' });
    });
    const fields = document.querySelectorAll<HTMLInputElement>('.api-key-form .api-key-field input');
    input(fields[0], 'new');
    input(fields[1], '20');
    input(fields[2], '50');
    await click(mode('expires'));
    expect(saveDisabled()).toBe(true);
    await click(mode('never'));
    await click(chooseOperations);
    await click(operation('getEmail'));
    await resource('指定租约');
    await waitForElement(pick(19));
    await click(pick(19));
    await click(submit);
    await waitForElement('div:not([hidden]) > .created-key-copy');
    expect(writes).toEqual([expect.objectContaining({ scope: granted })]);
    expect(client.getQueryData(apiKeysQueryKey)).toEqual([record]);
    expect(client.getMutationCache().getAll().map(mutation => mutation.state.data)).toEqual([record]);
    expect(document.querySelector(submit)).toBeNull();
  });

  it('does not present a key if creation confirms a broader scope than requested', async () => {
    let creates = 0;
    await render(<CreateApiKeyDialog open onClose={close} />, async (url, init) => {
      if (String(url) === '/api/quota/usage') return response([]);
      if (init?.method !== 'POST') return response([]);
      creates++;
      return response({ api_key: { ...item, scope: defaults }, plain_key: '[redacted]' });
    });
    const fields = document.querySelectorAll<HTMLInputElement>('.api-key-form .api-key-field input');
    input(fields[0], 'narrow');
    input(fields[1], '20');
    input(fields[2], '50');
    await click(chooseOperations);
    await click(operation('getEmail'));
    await click(submit);
    await waitForElement('[role="alert"]');
    expect(get('[role="alert"]').textContent).toContain('创建结果待核对');
    expect(get<HTMLInputElement>('.created-key-value').value).toBe('');
    expect(saveDisabled()).toBe(true);
    expect(creates).toBe(1);
  });

  it('keeps the draft and blocks resubmission when the server confirms a different scope', async () => {
    useAppStore.setState({ language: 'en-US' });
    const key = { ...item, scope: defaults };
    client.setQueryData(apiKeysQueryKey, [key]);
    await render(<KeyPolicyDialog item={key} close={close} />, async () => response(key));
    await click(chooseOperations);
    await click(operation('deleteMailbox'));
    await click(submit);
    await waitForElement('[role="alert"]');
    expect(get('[role="alert"]').textContent).toContain('Save unconfirmed');
    expect(get<HTMLInputElement>(operation('deleteMailbox')).checked).toBe(true);
    expect(saveDisabled()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(client.getQueryData(apiKeysQueryKey)).toEqual([key]);
  });

  it('edits key name in KeyPolicyDialog and blocks blank names', async () => {
    const key = { ...item, scope: defaults };
    const writes: unknown[] = [];
    client.setQueryData(apiKeysQueryKey, [key]);
    await render(<KeyPolicyDialog item={key} close={close} />, async (_, init) => {
      const payload = JSON.parse(String(init?.body));
      writes.push(payload);
      return response({ ...key, ...payload });
    });

    expect(get('#key-policy-title').textContent).toBe('编辑 API 密钥');
    const nameField = get<HTMLInputElement>('#key-policy-name');
    expect(nameField.value).toBe('reader');
    expect(saveDisabled()).toBe(true);

    input(nameField, '   ');
    expect(nameField.getAttribute('aria-invalid')).toBe('true');
    expect(saveDisabled()).toBe(true);

    input(nameField, '  ci-renamed  ');
    expect(saveDisabled()).toBe(false);
    await click(submit);
    expect(writes).toEqual([{ name: 'ci-renamed' }]);
    expect(close).toHaveBeenCalledOnce();
    expect(client.getQueryData<APIKey[]>(apiKeysQueryKey)?.[0].name).toBe('ci-renamed');
  });

  it('sets a future expiration via preset and accepts RFC3339 response without milliseconds', async () => {
    useAppStore.setState({ language: 'en-US' });
    const key = { ...item, scope: defaults };
    const writes: Array<Record<string, unknown>> = [];
    client.setQueryData(apiKeysQueryKey, [key]);
    await render(<KeyPolicyDialog item={key} close={close} />, async (_, init) => {
      const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      writes.push(payload);
      const raw = String(payload.expires_at ?? '');
      // 模拟 Go time.RFC3339 返回省略 .000 毫秒的时间戳
      return response({ ...key, expires_at: raw.replace('.000Z', 'Z') });
    });

    expect(get('#key-policy-title').textContent).toBe('Edit API key');
    const preset7d = Array.from(document.querySelectorAll<HTMLButtonElement>('.share-expiry-chip'))
      .find(btn => btn.textContent?.trim() === '+7d');
    expect(preset7d).toBeDefined();
    await act(async () => preset7d!.click());
    expect(saveDisabled()).toBe(false);
    await click(submit);

    expect(writes).toHaveLength(1);
    expect(typeof writes[0].expires_at).toBe('string');
    expect(Date.parse(String(writes[0].expires_at))).toBeGreaterThan(Date.now());
    expect(close).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('clears expiration to never expires and accepts omitted expires_at from server', async () => {
    const key: APIKey = { ...item, scope: defaults, expires_at: '2030-05-01T12:00:00Z' };
    const writes: unknown[] = [];
    client.setQueryData(apiKeysQueryKey, [key]);
    await render(<KeyPolicyDialog item={key} close={close} />, async (_, init) => {
      const payload = JSON.parse(String(init?.body));
      writes.push(payload);
      const { expires_at: _omitted, ...withoutExpiry } = key;
      return response(withoutExpiry);
    });

    const neverChip = Array.from(document.querySelectorAll<HTMLButtonElement>('.share-expiry-chip'))
      .find(btn => btn.textContent?.trim() === '永不过期');
    expect(neverChip).toBeDefined();
    await act(async () => neverChip!.click());
    expect(saveDisabled()).toBe(false);
    await click(submit);

    expect(writes).toEqual([{ expires_at: '' }]);
    expect(close).toHaveBeenCalledOnce();
    expect(client.getQueryData<APIKey[]>(apiKeysQueryKey)?.[0].expires_at).toBeUndefined();
  });

  it('omits expires_at when renaming an already-expired key without editing expiration', async () => {
    const expiredKey: APIKey = { ...item, scope: defaults, expires_at: '2020-01-01T00:00:00Z' };
    const writes: unknown[] = [];
    await render(<KeyPolicyDialog item={expiredKey} close={close} />, async (_, init) => {
      const payload = JSON.parse(String(init?.body));
      writes.push(payload);
      return response({ ...expiredKey, ...payload });
    });

    input(get<HTMLInputElement>('#key-policy-name'), 'expired-renamed');
    expect(saveDisabled()).toBe(false);
    await click(submit);
    expect(writes).toEqual([{ name: 'expired-renamed' }]);
    expect(close).toHaveBeenCalledOnce();
  });
});
