import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store';
import { toast } from 'sonner';
import { ApiKeysFeature } from '../index';
import { apiKeyMailboxStatsQueryKey, apiKeysQueryKey } from '../queries';
import type { APIKey, User } from '../types';
import { ApiKeysTable } from './ApiKeysTable';

const SAMPLE_KEY: APIKey = {
  id: 42,
  name: 'ci-runner',
  key_prefix: 'key-jovemail-ab123456',
  enabled: true,
  daily_limit: 100,
  total_limit: 1000,
  used_today: 5,
  total_used: 20,
  created_at: '2026-01-01T00:00:00Z'
};

const user: User = {
  id: 1, email: 'operator@example.test', nickname: 'operator', role: 'user', enabled: true,
  daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0, public_mailbox_created: 0,
  public_mailbox_today: 0, private_mailbox_created: 0, created_at: SAMPLE_KEY.created_at
};

vi.mock('../../../lib/feedback', () => ({ runDeleteEffect: vi.fn(), notifySuccess: vi.fn() }));

function response(data: unknown, status = 200) {
  return Response.json({ success: status === 200, data, error: status === 200 ? undefined : 'Request failed' }, { status });
}

describe('ApiKeysTable', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const records = Array.from({ length: 12 }, (_, i) => ({
    ...SAMPLE_KEY, id: i + 1, name: i === 11 ? 'other' : `job-${i + 1}`, enabled: i !== 11
  }));

  async function renderFeature(fetcher: typeof fetch) {
    vi.stubGlobal('fetch', fetcher);
    client.setQueryData(apiKeysQueryKey, records);
    client.setQueryData(apiKeyMailboxStatsQueryKey, {});
    await act(async () => root.render(
      <QueryClientProvider client={client}><ApiKeysFeature user={user} /></QueryClientProvider>
    ));
  }

  function get<T extends HTMLElement = HTMLElement>(selector: string) {
    const element = document.querySelector<T>(selector);
    if (!element) throw new Error(`Missing ${selector}`);
    return element;
  }

  async function click(selector: string) {
    await act(async () => get(selector).click());
  }

  const selectPage = 'thead input[type="checkbox"]';
  const bulkDelete = '.toolbar-sel-btn.is-danger';
  const nextPage = 'button.pagination-btn:last-child';
  const firstPage = 'button.pagination-btn:first-child';
  const selected = () => Array.from(container.querySelectorAll('tbody input:checked'), node => node.closest('tr')?.querySelector('[data-key-id]')?.getAttribute('data-key-id'));

  it('submits only the second page and explicit cross-page selections; cancel sends nothing', async () => {
    const deleted: string[] = [];
    await renderFeature(async (url, init) => {
      if (init?.method === 'DELETE') deleted.push(String(url));
      return response(records);
    });
    await click('.toolbar-sel-toggle');
    expect(get(bulkDelete).textContent).toContain('(10)');
    await click(nextPage);
    expect(get<HTMLInputElement>(selectPage).checked).toBe(false);
    expect(get<HTMLInputElement>(selectPage).indeterminate).toBe(false);
    await click(selectPage);
    expect(get(bulkDelete).textContent).toContain('(12)');
    await click(firstPage);
    await click(selectPage);
    expect(get(bulkDelete).textContent).toContain('(2)');
    await click('tbody input[type="checkbox"]');
    expect(get<HTMLInputElement>(selectPage).indeterminate).toBe(true);
    expect(get('.toolbar-selection-status').textContent).toContain('本页 1');
    await click(bulkDelete);
    expect(get('#confirm-modal-desc').textContent).toContain('3 个');
    expect(Array.from(document.querySelectorAll('[role="alertdialog"] li'), node => node.textContent))
      .toEqual(['job-1 (#1)', 'job-11 (#11)', 'other (#12)']);
    await click('[role="alertdialog"] button[aria-label]');
    expect(deleted).toEqual([]);
    await click(bulkDelete);
    await click('[role="alertdialog"] button:last-of-type:not([aria-label])');
    expect(deleted).toEqual([1, 11, 12].map(id => `/api/api-keys/${id}`));
  });

  it('uses the sorted and filtered page after changing page size', async () => {
    await renderFeature(async () => response(records));
    const search = get<HTMLInputElement>('.console-list-shell input[placeholder]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'job-');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('thead .data-table-sort');
    await click('thead .data-table-sort');
    await click(nextPage);
    await click('.toolbar-sel-toggle');
    expect(get(bulkDelete).textContent).toContain('(1)');
    expect(selected()).toEqual(['1']);
    await click('.pagination-page-size button');
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(node => node.textContent === '20');
    expect(option).toBeDefined();
    await act(async () => option?.click());
    expect(get<HTMLInputElement>(selectPage).indeterminate).toBe(true);
    await click(selectPage);
    expect(get(bulkDelete).textContent).toContain('(11)');
    expect(selected()).toEqual(Array.from({ length: 11 }, (_, i) => String(11 - i)));
    await click(selectPage);
    expect(get<HTMLButtonElement>(bulkDelete).disabled).toBe(true);
  });

  it('preserves a hidden selection until an explicit clear across all pages', async () => {
    await renderFeature(async () => response(records));
    await click(nextPage);
    await click('tbody tr:last-child input[type="checkbox"]');
    await click('[role="tab"]:nth-of-type(2)');
    expect(get('.toolbar-selection-status').textContent).toContain('已选 1 项（本页 0 项）');
    await click('.toolbar-sel-toggle');
    expect(get(bulkDelete).textContent).toContain('(11)');
    await click('.toolbar-sel-toggle');
    expect(get(bulkDelete).textContent).toContain('(1)');
    await click('.toolbar-sel-toggle:last-child');
    await click('[role="tab"]:last-of-type');
    expect(selected()).toEqual([]);
    expect(get<HTMLButtonElement>(bulkDelete).disabled).toBe(true);
  });

  it('keeps only failed rows selected and operable after partial deletion', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => 'partial');
    await renderFeature(async (url, init) => {
      if (init?.method !== 'DELETE') return response(records.slice(0, 11));
      return response(null, String(url).endsWith('/11') ? 409 : 200);
    });
    await click(nextPage);
    await click(selectPage);
    await click(bulkDelete);
    await click('[role="alertdialog"] button:last-of-type:not([aria-label])');
    await act(async () => { await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce()); });
    expect(selected()).toEqual(['11']);
    expect(get<HTMLInputElement>('tbody input:checked').disabled).toBe(false);
  });

  it('serializes writes for one key while a different key can finish independently', async () => {
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const writes: string[] = [];
    const server = records.map(key => ({ ...key }));
    await renderFeature(async (url, init) => {
      if (init?.method !== 'PATCH') return response(server);
      const id = Number(String(url).split('/').pop());
      const { enabled } = JSON.parse(String(init.body));
      writes.push(`${id}:${enabled}`);
      if (writes.length === 1) await first;
      server[id - 1].enabled = enabled;
      return response(server[id - 1]);
    });
    const firstSwitch = 'tbody tr:first-child [role="switch"]';
    await click(firstSwitch);
    await act(async () => { await vi.waitFor(() => expect(writes).toContain('1:false')); });
    await click(firstSwitch);
    await click('tbody tr:nth-child(2) [role="switch"]');
    const beforeRelease = [...writes];
    await act(async () => {
      release();
      await vi.waitFor(() => expect(writes).toHaveLength(3));
    });
    expect(beforeRelease).toEqual(['1:false', '2:false']);
    expect(writes.at(-1)).toBe('1:true');
    expect(server[0].enabled).toBe(true);
    expect(server[1].enabled).toBe(false);
    expect(get(firstSwitch).getAttribute('aria-checked')).toBe('true');
  });

  it('reads back the server value after a lost response without retrying the write', async () => {
    const failed = vi.spyOn(toast, 'error').mockImplementation(() => 'failed');
    const requests: string[] = [];
    await renderFeature(async (_url, init) => {
      requests.push(init?.method ?? 'GET');
      if (init?.method === 'PATCH') return response(null, 503);
      return response([{ ...records[0], enabled: false }, ...records.slice(1)]);
    });
    await click('tbody tr:first-child [role="switch"]');
    await act(async () => {
      await vi.waitFor(() => expect(client.getQueryData<APIKey[]>(apiKeysQueryKey)?.[0].enabled).toBe(false));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(failed).toHaveBeenCalledOnce();
    expect(requests).toEqual(['PATCH', 'GET']);
    expect(get('tbody tr:first-child [role="switch"]').getAttribute('aria-checked')).toBe('false');
  });

  it('renders masked key as non-interactive code without calling /reveal', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ApiKeysTable
            keys={[SAMPLE_KEY]}
            isLoading={false}
            selectedKeyIds={[]}
            onSelectedKeyIdsChange={vi.fn()}
            deletePending={false}
            onRequestDelete={vi.fn()}
            onRequestBulkDelete={vi.fn()}
          />
        </QueryClientProvider>
      );
    });

    const maskCode = container.querySelector('code.key-copy-mask');
    expect(maskCode).not.toBeNull();
    expect(maskCode?.textContent).toContain('key-jovemail-');
    expect(container.querySelector('button.key-copy')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
