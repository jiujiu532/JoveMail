import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import zhCN from '../../locales/zh-CN';
import { useAppStore } from '../../store';
import { ConnectionMessagePanel } from './ConnectionMessagePanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../lib/feedback', () => ({
  notifySuccess: vi.fn(),
  runDeleteEffect: vi.fn().mockResolvedValue(undefined),
  runDeleteRowsEffect: vi.fn().mockResolvedValue(undefined)
}));

it('drops a late remote share receipt after switching connections without replaying the POST', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({ language: 'zh-CN' });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  const root = createRoot(container);
  const success = (data: unknown) => Response.json({ success: true, data });
  const share = vi.fn<(body: unknown) => Promise<Response>>();
  let finish!: (response: Response) => void;
  share.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if (path === '/api/share-links' && init.method === 'POST') return share(JSON.parse(String(init.body)));
    if (path.includes('/messages?')) return success({ items: [], page: 1, total_pages: 1, total: 0 });
    throw new Error(`Unexpected request: ${path}`);
  }));
  const show = (id: number) => act(async () => root.render(
    <QueryClientProvider client={client}>
      <ConnectionMessagePanel
        connection={{ id, address: `box-${id}@example.test`, provider_kind: 'microsoft_graph', status: 'healthy', access_mode: 'self_bound' }}
        family="outlook" mobileStage="list" onMobileStageChange={vi.fn()} triPane
      />
    </QueryClientProvider>
  ));
  const button = () => container.querySelector<HTMLButtonElement>(`button[title="${zhCN.shareLinks.shareMailbox}"]`)!;
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  try {
    await show(1);
    await act(async () => button().click());
    await show(2);
    await act(async () => finish(success({ access_url: '/share/first' })));
    await settle();
    expect(share.mock.calls).toEqual([[{ resource_type: 'remote_connection', remote_connection_id: 1 }]]);
    expect(container.querySelector('.one-time-secret-card')).toBeNull();
    share.mockResolvedValueOnce(success({ access_url: '/share/second' }));
    await act(async () => button().click());
    await settle();
    expect(container.querySelector('.one-time-secret-card code')?.textContent).toContain('/share/second');
  } finally {
    act(() => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});

const ok = (data: unknown) => Response.json({ success: true, data });
const failed = () => Response.json({ success: false, error: 'Request failed' }, { status: 500 });
const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const dialog = '[role="alertdialog"]';
const bulk = '.remote-mail-bulk-btn';
const check = '.mail-row .remote-mail-checkbox';
const selected = () => [...document.querySelectorAll('.mail-row.is-checked .mail-row-summary .truncate.text-sm')]
  .map((node) => node.textContent);
async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector);
  expect(button, selector).toBeTruthy();
  await act(async () => button!.click());
  await tick();
}
async function selectAll() {
  await click(check);
  await click('.remote-mail-bulk-bar .remote-mail-checkbox');
}

function panel({ count = 3, detail = {}, seen = true } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({ language: 'zh-CN' });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const stage = vi.fn();
  const write = vi.fn<(path: string, body?: string) => Promise<Response>>(async () => ok({ ok: true }));
  const items = Array.from({ length: count }, (_, i) => {
    const id = String.fromCharCode(97 + i);
    return { id, subject: id, from_address: 'sender@example.test', seen };
  });
  const requests = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return write(path.split('?')[0], init.body?.toString());
    if (path.includes('/live-messages?')) return ok({
      source: 'graph', messages: items.map((m) => ({ ...m, provider_message_id: m.id, is_read: false, folder: 'inbox' }))
    });
    if (path.includes('/messages?')) return ok({ items, page: 1, total_pages: 1, total: items.length });
    if (path.includes('/messages/a?')) return ok({ ...items[0], recipient: 'box@example.test', ...detail });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal('fetch', requests);
  async function show(id = 1, expiresAt?: string) {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <ConnectionMessagePanel
          connection={{ id, address: `box-${id}@example.test`, provider_kind: 'microsoft_graph', status: 'healthy',
            access_mode: expiresAt ? 'pool' : 'self_bound', expires_at: expiresAt }}
          family="outlook" mobileStage="list" onMobileStageChange={stage} triPane
        />
      </QueryClientProvider>
    ));
    await tick();
  }
  afterEachPanel = () => {
    act(() => root.unmount());
    client.clear();
    host.remove();
  };
  return { show, write, requests, stage, host };
}

let afterEachPanel: (() => void) | undefined;
describe('remote message actions', () => {
  afterEach(() => {
    afterEachPanel?.();
    afterEachPanel = undefined;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('reports committed copies after a partial pull failure and refreshes the list without replay', async () => {
    vi.clearAllMocks();
    const { show, write, requests } = panel();
    await show();
    const lists = () => requests.mock.calls.filter(([url]) => url.includes('/messages?')).length;
    const previous = lists();
    write.mockResolvedValueOnce(Response.json({ success: false, error: 'Sync interrupted',
      data: { complete: false, stopped_reason: 'incomplete', imported: 7 } }, { status: 400 }));
    await click(`button[title="${zhCN.placeholders.pullAllHint}"]`);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('7'));
    expect(toast.success).not.toHaveBeenCalled();
    expect(lists()).toBeGreaterThan(previous);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('retries only failed deletes and closes a successfully deleted detail', async () => {
    const { show, write, stage } = panel();
    write.mockResolvedValueOnce(ok({})).mockResolvedValueOnce(failed());
    await show();
    await click('.mail-row-select');
    await selectAll();
    await click(`${bulk}.is-danger`);
    await click(`${dialog} button.inline-flex`);
    expect(stage).toHaveBeenLastCalledWith('list');
    expect(selected()).toEqual(['b']);
    expect(toast.error).toHaveBeenCalled();
    await click(`${dialog} button.inline-flex`);
    expect(write.mock.calls.map(([path]) => path.split('/').pop())).toEqual(['a', 'b', 'c', 'b']);
    expect(selected()).toEqual([]);
  });

  it('waits for live receipts and retries only the unsuccessful Graph write', async () => {
    const { show, write } = panel();
    write.mockResolvedValueOnce(ok({})).mockResolvedValueOnce(failed());
    await show();
    await click('[data-segmented-tab-value="inbox"]');
    await selectAll();
    await click(bulk);
    expect(selected()).toEqual(['b']);
    await click(bulk);
    expect(write.mock.calls.map(([path]) => path.split('/').slice(-2).join('/'))).toEqual(['a/read', 'b/read', 'c/read', 'b/read']);
    expect(selected()).toEqual([]);
  });

  it('keeps only unconfirmed local copies selected after a partial success response', async () => {
    const { show, write } = panel();
    write.mockResolvedValueOnce(ok({ updated: 2, updated_ids: ['c', 'a'], failed_ids: ['b'] }))
      .mockResolvedValueOnce(ok({ updated: 1, updated_ids: ['b'], failed_ids: [] }));
    await show();
    await selectAll();
    await click(bulk);
    expect(selected()).toEqual(['b']);
    await click(bulk);
    expect(write.mock.calls.map(([, body]) => JSON.parse(body!).message_ids)).toEqual([['a', 'b', 'c'], ['b']]);
    expect(selected()).toEqual([]);
  });

  it('rejects an oversize selection without truncating or sending a partial request', async () => {
    const { show, write } = panel({ count: 51 });
    await show();
    await selectAll();
    await click(bulk);
    expect(write).not.toHaveBeenCalled();
    expect(selected()).toHaveLength(51);
    expect(document.querySelector('.remote-mail-bulk-bar')?.textContent).toContain('50');
  });

  it('refreshes rented copies locally and never sends provider writes on rented Graph mail', async () => {
    const { show, write, requests } = panel({ seen: false });
    await show(1, '2038-01-01T00:00:00Z');
    await click('.inbox-message-actions button:last-child');
    expect(requests.mock.calls.filter(([path]) => path.includes('/messages?'))).toHaveLength(2);
    await click('.mail-row-select');
    expect(write.mock.calls.map(([path]) => path)).toEqual(['/api/remote-connections/1/messages/a/read']);
    await click('[data-segmented-tab-value="inbox"]');
    await click('.mail-row-select');
    expect(write).toHaveBeenCalledTimes(1);
    expect(document.querySelector(check)).toBeNull();
    expect(document.querySelector(bulk)).toBeNull();
  });

  it.each(['connection', 'source'])('discards a confirmation on a change of %s', async (change) => {
    const { show, write } = panel();
    await show();
    await selectAll();
    await click(`${bulk}.is-danger`);
    expect(document.querySelector(dialog)).toBeTruthy();
    if (change === 'connection') await show(2);
    else await click('[data-segmented-tab-value="inbox"]');
    expect(document.querySelector(dialog)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('fetches a new list instead of sharing an in-flight response across leases at the same URL', async () => {
    const { requests, show, host } = panel();
    let finish!: (response: Response) => void;
    requests.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await show(1, '2038-01-01T00:00:00Z');
    await show(1, '2038-02-01T00:00:00Z');
    await act(async () => finish(ok([{ id: 'old', subject: 'previous lease', from_address: 'old@example.test' }])));
    await tick();
    expect(requests).toHaveBeenCalledTimes(2);
    expect(requests.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(host.textContent).not.toContain('previous lease');
    expect(host.querySelectorAll('.mail-row')).toHaveLength(3);
  });

  it('keeps a new lease selection intact when the old local read completes', async () => {
    const { show, write, requests } = panel();
    let finish!: (response: Response) => void;
    write.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await show(1, '2038-01-01T00:00:00Z');
    await selectAll();
    await click(bulk);
    await show(1, '2038-02-01T00:00:00Z');
    expect(selected()).toEqual([]);
    await click(check);
    const before = requests.mock.calls.length;
    await act(async () => finish(ok({ updated: 3, updated_ids: ['a', 'b', 'c'], failed_ids: [] })));
    await tick();
    expect(selected()).toEqual(['a']);
    expect(requests).toHaveBeenCalledTimes(before);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([['preview', '仅保存了正文预览'], ['provider_body', '服务商返回的正文'], ['unknown', '正文保存范围未知']])(
    'describes %s coverage, source and unavailable downloads', async (coverage, label) => {
      const { show, host } = panel({ detail: { raw_available: false, body_coverage: coverage,
        source_folder: 'junk', provider_has_attachments: true } });
      await show();
      await click('.mail-row-select');
      const reader = host.querySelector('.remote-mail-detail-pane')!;
      expect(reader.querySelector('a[href*="/raw"]')).toBeNull();
      expect(reader.textContent).toContain(label);
      expect(reader.textContent).toContain('垃圾邮件');
      expect(reader.textContent).toContain('未保存附件');
      expect(reader.querySelector('a[href*="/attachments/"]')).toBeNull();
    }
  );

  it.each([true, false])('gates ZIP and individual links on stored attachments (all available: %s)', async (all) => {
    const { show, host } = panel({ detail: { raw_available: true, source_folder: 'inbox', attachments: [
      { id: '1', filename: 'first', downloadable: true }, { id: '2', filename: 'second', downloadable: all }
    ] } });
    await show();
    await click('.mail-row-select');
    expect(host.querySelector('a[href*="/raw?"]')).toBeTruthy();
    expect(host.querySelector('a[href*="/attachments/1?"]')).toBeTruthy();
    expect(Boolean(host.querySelector('a[href*="/attachments/2?"]'))).toBe(all);
    expect(Boolean(host.querySelector('a[href*="/attachments/download-all?"]'))).toBe(all);
    expect(host.querySelector('.remote-mail-detail-pane')?.textContent).toContain('收件箱');
  });
});
