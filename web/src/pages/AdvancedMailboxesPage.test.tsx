import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteMailboxKeys } from '../features/remote-mailbox/remoteMailboxApi';
import { queryKeys } from '../lib/queryKeys';
import zhCN from '../locales/zh-CN';
import { useAppStore } from '../store';
import { AdvancedMailboxesPage } from './AdvancedMailboxesPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../features/remote-mailbox/ConnectionMessagePanel', async () => {
  const { useSyncExternalStore } = await import('react');
  const { useQueryClient } = await import('@tanstack/react-query');
  return {
    ConnectionMessagePanel: ({ connection }: { connection: { id: number; expires_at?: string | null } }) => {
      const qc = useQueryClient();
      const cachedSubjects = useSyncExternalStore(
        (onStoreChange) => qc.getQueryCache().subscribe(onStoreChange),
        () => {
          const entries = qc.getQueriesData<unknown>({ queryKey: remoteMailboxKeys.messages(connection.id) });
          const subjects: string[] = [];
          for (const [, data] of entries) {
            if (!Array.isArray(data)) continue;
            for (const item of data) {
              if (item && typeof item === 'object' && 'subject' in item && typeof item.subject === 'string') {
                subjects.push(item.subject);
              }
            }
          }
          return subjects.join('|');
        }
      );
      return (
        <div data-connection-id={connection.id} data-lease-expires-at={connection.expires_at ?? ''}>
          Reading {connection.id}
          {cachedSubjects ? <span data-cached-subjects="true">{cachedSubjects}</span> : null}
        </div>
      );
    }
  };
});

const planes = { families: [{ family: 'outlook', sell_enabled: true, reclaim_hours: 6 }], advanced_enabled: true, advanced_buy_min: 3, advanced_buy_max: 10 };
const catalog = { items: [{ family: 'outlook', sell_enabled: true, available: 8, unit_cents: 150, discount_bps: 2000, amount_cents: 120, lease_hours: 6 }] };
const leased = (id: number) => ({
  id, address: `site-${id}@example.test`, provider_kind: 'microsoft_graph', family: 'outlook',
  expires_at: new Date(Date.now() + 6 * 3_600_000).toISOString()
});
const expectedOrder = (count: number) => ({
  family: 'outlook', count, terms_version: 'inventory-v1', expected_cents: 120 * count, expected_hours: 6,
  request_id: expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
});
const usage = (daily: number, batch = 0) => [
  { name: 'advanced_lease_total', limit: 10, used: 0, remaining: 10 },
  { name: 'advanced_lease_daily', limit: 10, used: 10 - daily, remaining: daily },
  { name: 'advanced_lease_batch', limit: batch, used: 0, remaining: batch || -1 }
];
const success = (data: unknown) => Response.json({ success: true, data });

async function settle() {
  if (vi.isFakeTimers()) await act(async () => vi.advanceTimersByTimeAsync(1));
  else await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
  await settle();
}

describe('AdvancedMailboxesPage availability', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const post = vi.fn<(body: unknown) => Response | Promise<Response>>();
  const getCatalog = vi.fn<() => Response | Promise<Response>>();
  const getUsage = vi.fn<() => Response | Promise<Response>>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnWindowFocus: false } } });
    client.setQueryData(queryKeys.me, { user: { role: 'user' } });
    client.setQueryData(queryKeys.mailPlanes, planes);
    client.setQueryData(queryKeys.quotaUsage, usage(5));
    client.setQueryData(queryKeys.advancedCatalog, catalog);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), []);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), []);
    post.mockReset();
    getCatalog.mockReset().mockImplementation(() => success(catalog));
    getUsage.mockReset().mockImplementation(() => success(usage(5)));
    vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
      if (path === '/api/advanced-catalog/purchase' && init.method === 'POST') return post(JSON.parse(String(init.body)));
      if (path === '/api/advanced-catalog') return getCatalog();
      if (path === '/api/mail-planes') return success(planes);
      if (path === '/api/quota/usage') return getUsage();
      if (path === '/api/remote-connections?family=outlook') return success([]);
      throw new Error(`Unexpected request: ${path}`);
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function button(label: string) {
    const element = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes(label));
    expect(element, label).toBeDefined();
    return element!;
  }

  const count = () => container.querySelector<HTMLInputElement>('input[type="number"]')!;
  function changeCount(value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count(), value);
      count().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function acceptLease() {
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('站内高级邮箱租用协议');
    expect(dialog.textContent).toContain('6 小时');
    expect(post).not.toHaveBeenCalled();
    const accept = Array.from(dialog.querySelectorAll('button')).find((item) => item.textContent === '同意并申请')!;
    await act(async () => accept.click());
  }

  async function renderPage(site = true) {
    await act(async () => root.render(<QueryClientProvider client={client}><AdvancedMailboxesPage /></QueryClientProvider>));
    if (site) await act(async () => button(zhCN.placeholders.siteAdvanced).click());
    await settle();
  }

  it.each([5, 3, 2, 0])('separates 8 in stock from %i left today for a minimum of 3', async (daily) => {
    client.setQueryData(queryKeys.quotaUsage, usage(daily));
    await renderPage();
    expect(container.textContent).not.toContain('还能买 8');
    expect(container.textContent).toContain('本站库存 8');
    expect(container.textContent).toContain(`今日可建 ${daily}`);
    expect(count().value).toBe('3');
    expect(button('抽取').disabled).toBe(daily < 3);
    if (daily > 3) expect(container.textContent).toContain('本次可申请 3–5');
    if (daily === 3) expect(container.textContent).toContain('本次只能申请 3');
    if (daily < 3) {
      expect(container.textContent).toContain('最少 3');
      expect(container.textContent).toContain('今日创建额度不足');
      expect(container.textContent).not.toMatch(/\d–[02]/);
      expect(count().max).toBe('');
      act(() => button('抽取').click());
      expect(post).not.toHaveBeenCalled();
    }
  });

  it.each([
    { unit_cents: 0 }, { amount_cents: 0 }, { amount_cents: 119 }, { discount_bps: 10000 },
    { lease_hours: 0 }, { lease_hours: 5 }, { lease_hours: 1.5 }
  ])('rejects an invalid or inconsistent quote (%j)', async (fields) => {
    client.setQueryData(queryKeys.advancedCatalog, { items: [{ ...catalog.items[0], ...fields }] });
    await renderPage();
    expect(button('抽取').disabled).toBe(true);
    expect(container.textContent).not.toContain('本站库存 8');
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    { unit_cents: 5, discount_bps: 5000, amount_cents: 3 },
    { unit_cents: 1, discount_bps: 9999, amount_cents: 1 }
  ])('rounds each mailbox before multiplying and never grants a free lease (%j)', async (price) => {
    client.setQueryData(queryKeys.advancedCatalog, { items: [{ ...catalog.items[0], ...price }] });
    await renderPage();
    post.mockImplementationOnce(() => success({ items: [1, 2, 3].map(leased) }));
    await act(async () => button('抽取 3 只').click());
    await acceptLease();
    await settle();
    expect(post).toHaveBeenCalledExactlyOnceWith({ ...expectedOrder(3), expected_cents: price.amount_cents * 3 });
  });

  it('never offers a cached catalog after the saved family was switched off', async () => {
    client.setQueryData(queryKeys.mailPlanes, { ...planes, families: [{ ...planes.families[0], sell_enabled: false }] });
    await renderPage(false);
    expect(button(zhCN.placeholders.siteAdvanced).disabled).toBe(true);
    expect(container.textContent).not.toContain('本站库存 8');
  });

  it.each(['price', 'term'])('keeps a proposal immutable after a %s change and allows cancellation', async (field) => {
    await renderPage();
    await act(async () => button('抽取 3 只').click());
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('随机分配');
    expect(dialog.textContent).toContain('会员减免 20%');
    expect(dialog.textContent).toContain('¥1.20 × 3 = ¥3.60');
    const accept = Array.from(dialog.querySelectorAll('button')).find((item) => item.textContent === '同意并申请')!;
    expect(accept.disabled).toBe(false);
    act(() => {
      const next = field === 'price' ? { unit_cents: 200, amount_cents: 160 } : { lease_hours: 8 };
      client.setQueryData(queryKeys.advancedCatalog, { items: [{ ...catalog.items[0], ...next }] });
      if (field === 'term') client.setQueryData(queryKeys.mailPlanes, { ...planes, families: [{ ...planes.families[0], reclaim_hours: 8 }] });
    });
    await settle();
    expect(dialog.textContent).toContain('6 小时');
    expect(dialog.textContent).toContain('¥3.60');
    expect(accept.disabled).toBe(true);
    const cancel = Array.from(dialog.querySelectorAll('button')).find((item) => item.textContent === zhCN.common.cancel)!;
    act(() => { accept.click(); cancel.click(); });
    expect(post).not.toHaveBeenCalled();
  });

  it('ends access on expiry and drops earlier mail when the same address returns on a new lease', async () => {
    vi.useFakeTimers();
    const key = remoteMailboxKeys.connections('outlook');
    const previous = { ...leased(3), access_mode: 'pool', expires_at: new Date(Date.now() + 1000).toISOString() };
    client.setQueryData(key, [previous]);
    await renderPage();
    act(() => button(previous.address).click());
    expect(container.textContent).toContain('Reading 3');
    const mailKeys = [[...remoteMailboxKeys.messages(3), 'live'], remoteMailboxKeys.message(3, 'm'), ['remote-live-attachments', 'outlook', 3, 'm']];
    for (const cacheKey of mailKeys) client.setQueryData(cacheKey, ['prior lease']);
    await advance(1000);
    expect(container.textContent).not.toContain('Reading 3');
    expect(container.textContent).not.toContain(previous.address);
    act(() => client.setQueryData(key, [{ ...previous, expires_at: leased(3).expires_at }]));
    await settle();
    expect(container.textContent).not.toContain('Reading 3');
    act(() => button(previous.address).click());
    for (const cacheKey of mailKeys) expect(client.getQueryData(cacheKey)).toBeUndefined();
    expect(container.textContent).toContain('Reading 3');
  });

  it('T14.1: purges prior lease mail caches and binds reader to new expires_at when re-renting the exact same address', async () => {
    const key = remoteMailboxKeys.connections('outlook');
    const firstExpires = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const secondExpires = new Date(Date.now() + 8 * 3_600_000).toISOString();
    const firstLease = {
      ...leased(3),
      address: 'reused@example.test',
      access_mode: 'pool',
      expires_at: firstExpires,
    };
    const secondLease = {
      ...firstLease,
      expires_at: secondExpires,
    };

    client.setQueryData(key, [firstLease]);
    await renderPage();

    // 1. 进入第 1 租约并写入旧租约信件/详情/附件缓存
    act(() => button('reused@example.test').click());
    const reader = () => container.querySelector<HTMLElement>('[data-connection-id="3"]');
    expect(reader()?.getAttribute('data-lease-expires-at')).toBe(firstExpires);

    const priorListKey = [...remoteMailboxKeys.messages(3), `outlook:3:pool:${firstExpires}`, 'imported'];
    const priorDetailKey = [...remoteMailboxKeys.message(3, 'old-msg-1'), `outlook:3:pool:${firstExpires}`];
    const priorAttachmentKey = ['remote-live-attachments', 'outlook', 3, 'old-msg-1'];
    act(() => {
      client.setQueryData(priorListKey, [{ id: 'old-msg-1', subject: '旧租约私密邮件' }]);
      client.setQueryData(priorDetailKey, { id: 'old-msg-1', body: '旧租约正文' });
      client.setQueryData(priorAttachmentKey, [{ id: 'att-1', filename: 'old.pdf' }]);
    });
    await settle();
    // 重租前阅读器确实渲染了旧租约缓存主题，确保重租后的反向断言非恒真
    expect(container.textContent).toContain('旧租约私密邮件');

    // 2. 同人再次租用并分到同一地址（id=3, 新租期 secondExpires）
    client.setQueryData(queryKeys.mailPlanes, { ...planes, advanced_buy_min: 1 });
    await settle();
    post.mockImplementationOnce(() => success({ items: [secondLease] }));
    vi.mocked(fetch).mockImplementation(async (input, init?: RequestInit) => {
      const path = String(input);
      if (path === '/api/advanced-catalog/purchase' && init?.method === 'POST') {
        return post(JSON.parse(String(init.body)));
      }
      if (path === '/api/remote-connections?family=outlook') return success([secondLease]);
      if (path === '/api/advanced-catalog') return getCatalog();
      if (path === '/api/mail-planes') return success({ ...planes, advanced_buy_min: 1 });
      if (path === '/api/quota/usage') return getUsage();
      throw new Error(`Unexpected request: ${path}`);
    });

    changeCount('1');
    await act(async () => button('抽取 1 只').click());
    await acceptLease();
    await settle();

    // 3. 旧租约所有消息、详情、附件缓存必须被彻底清空，绝不回显旧租约信件；阅读器切换到新租期代次
    expect(client.getQueryData(priorListKey)).toBeUndefined();
    expect(client.getQueryData(priorDetailKey)).toBeUndefined();
    expect(client.getQueryData(priorAttachmentKey)).toBeUndefined();
    expect(reader()?.getAttribute('data-lease-expires-at')).toBe(secondExpires);
    expect(container.textContent).not.toContain('旧租约私密邮件');
  });

  it('shows an actual reset time only when the server supplies one', async () => {
    client.setQueryData(queryKeys.quotaUsage, usage(0));
    await renderPage();
    expect(container.textContent).not.toMatch(/\d{1,2}:\d{2}/);
    const reset = '2099-11-12T08:00:00Z';
    const [holding, daily, batch] = usage(0);
    act(() => client.setQueryData(queryKeys.quotaUsage, [holding, { ...daily, reset_at: reset }, batch]));
    await settle();
    expect(container.textContent).toContain(new Date(reset).toLocaleString());
    expect(button('抽取').disabled).toBe(true);
  });

  it('renders the actual English range and distinguishes a stock shortage from a personal limit', async () => {
    useAppStore.setState({ language: 'en-US' });
    await renderPage(false);
    act(() => button('Site advanced').click());
    expect(container.textContent).toContain('Site stock: 8');
    expect(container.textContent).toContain('You can request 3–5');
    act(() => client.setQueryData(queryKeys.advancedCatalog, { items: [{ ...catalog.items[0], available: 0 }] }));
    await settle();
    expect(container.textContent).toContain('Out of stock');
    expect(container.textContent).not.toMatch(/upgrade|[13]–0/i);
    expect(button('Draw').disabled).toBe(true);
  });

  it('blocks an order below the site minimum when the per-order cap is lower, even with stock available', async () => {
    client.setQueryData(queryKeys.quotaUsage, usage(5, 2));
    await renderPage();
    expect(button('抽取').disabled).toBe(true);
    expect(container.textContent).toContain(zhCN.placeholders.buyBatchLow);
    expect(container.textContent).not.toContain(zhCN.placeholders.buyDailyLow);
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps an entered quantity after the quota drops and only sends the corrected amount once', async () => {
    client.setQueryData(queryKeys.mailPlanes, { ...planes, advanced_buy_min: 1 });
    await renderPage();
    changeCount('3');
    act(() => client.setQueryData(queryKeys.quotaUsage, usage(2)));
    await settle();
    expect(count().value).toBe('3');
    expect(count().getAttribute('aria-invalid')).toBe('true');
    act(() => button('抽取').click());
    expect(post).not.toHaveBeenCalled();
    changeCount('1.5');
    expect(button('抽取').disabled).toBe(true);
    changeCount('2');
    post.mockImplementationOnce(() => Response.json({ success: false, error: 'not enough available inventory' }, { status: 409 }));
    await act(async () => button('抽取').click());
    await acceptLease();
    await settle();
    expect(post).toHaveBeenCalledExactlyOnceWith(expectedOrder(2));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(zhCN.placeholders.buyWholeOrderFailed);
    expect(count().value).toBe('2');
  });

  it('pauses while hidden, coalesces overdue reads on return and leaves a slow catalog request alone', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const visibility = (value: boolean) => act(() => {
      hidden.mockReturnValue(value);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await renderPage();
    changeCount('4');
    let finish!: (response: Response) => void;
    getCatalog.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    visibility(true);
    await advance(65_000);
    expect(fetch).not.toHaveBeenCalled();
    visibility(false);
    await advance(5);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain(zhCN.placeholders.buyLoading);
    expect(container.textContent).not.toMatch(/3–5|本站库存 8|已过期|重试/);
    expect(button('抽取').disabled).toBe(true);
    visibility(true);
    visibility(false);
    await act(async () => client.invalidateQueries({ queryKey: queryKeys.advancedCatalog, refetchType: 'none' }));
    await advance(100);
    expect(getCatalog).toHaveBeenCalledOnce();
    await act(async () => finish(success(catalog)));
    await settle();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(count().value).toBe('4');
    expect(button('抽取').disabled).toBe(false);
    await act(async () => root.render(null));
    await advance(65_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(post).not.toHaveBeenCalled();
  });

  it('renews only due conditions over 65 seconds, keeping the focused order as daily availability falls', async () => {
    vi.useFakeTimers();
    await renderPage();
    const input = count();
    changeCount('4');
    changeCount('3');
    input.focus();
    for (const daily of [5, 5, 2, 0]) {
      getUsage.mockImplementationOnce(() => success(usage(daily)));
      await advance(15_100);
      expect(container.textContent).toContain('本站库存 8');
      expect(container.textContent).toContain(`今日可建 ${daily}`);
      expect(container.textContent).not.toMatch(/已过期|重试|3–[02]/);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('3');
      expect(button('抽取').disabled).toBe(daily < 3);
      if (daily < 3) act(() => button('抽取').click());
    }
    await advance(5_000);
    expect(getUsage).toHaveBeenCalledTimes(4);
    expect(getCatalog).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not reuse a pre-purchase renewal as the post-purchase stock and quota check', async () => {
    vi.useFakeTimers();
    await renderPage();
    await advance(14_000);
    let purchased!: (response: Response) => void;
    let oldCatalog!: (response: Response) => void;
    let oldUsage!: (response: Response) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { purchased = resolve; }));
    getCatalog.mockReturnValueOnce(new Promise((resolve) => { oldCatalog = resolve; }))
      .mockImplementationOnce(() => success({ items: [{ ...catalog.items[0], available: 5 }] }));
    getUsage.mockReturnValueOnce(new Promise((resolve) => { oldUsage = resolve; }))
      .mockImplementationOnce(() => success(usage(2)));
    await act(async () => button('抽取 3 只').click());
    await acceptLease();
    await advance(1_100);
    await act(async () => purchased(success({ items: [1, 2, 3].map(leased) })));
    await settle();
    expect(getCatalog).toHaveBeenCalledOnce();
    expect(getUsage).toHaveBeenCalledOnce();
    expect(button('抽取').disabled).toBe(true);
    await act(async () => {
      oldCatalog(success(catalog));
      oldUsage(success(usage(5)));
    });
    await settle();
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(getUsage).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('本站库存 5');
    expect(container.textContent).toContain('今日可建 2');
    expect(button('抽取').disabled).toBe(true);
    expect(post).toHaveBeenCalledOnce();
  });

  it('rechecks an early quota reset once and requires manual recovery if the server still returns the old period', async () => {
    vi.useFakeTimers();
    const [holding, daily, batch] = usage(5);
    const snapshot = [holding, { ...daily, reset_at: new Date(Date.now() + 4_000).toISOString() }, batch];
    client.setQueryData(queryKeys.quotaUsage, snapshot);
    getUsage.mockImplementationOnce(() => success(snapshot));
    await renderPage();
    await advance(3_900);
    expect(fetch).not.toHaveBeenCalled();
    await advance(200);
    expect(getUsage).toHaveBeenCalledOnce();
    expect(button('抽取').disabled).toBe(true);
    expect(container.textContent).toContain(zhCN.placeholders.buyUnknown);
    await advance(16_000);
    expect(getUsage).toHaveBeenCalledOnce();
    await act(async () => button(zhCN.common.retry).click());
    await settle();
    expect(getUsage).toHaveBeenCalledTimes(2);
    expect(getCatalog).toHaveBeenCalledOnce();
    expect(button('抽取').disabled).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('only renews the switch while closed, then resumes catalog reads without fetching Root quota', async () => {
    vi.useFakeTimers();
    client.setQueryData(queryKeys.me, { user: { role: 'admin', is_root: true, enabled: true } });
    client.setQueryData(queryKeys.mailPlanes, { ...planes, advanced_enabled: false });
    await renderPage(false);
    await advance(20_000);
    expect(fetch).not.toHaveBeenCalled();
    await advance(10_100);
    await settle();
    expect(getCatalog).toHaveBeenCalledOnce();
    act(() => button(zhCN.placeholders.siteAdvanced).click());
    await advance(15_100);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(getUsage).not.toHaveBeenCalled();
    expect(button('抽取').disabled).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'short', items: [{ id: 1 }] },
    { kind: 'duplicate', items: [{ id: 1 }, { id: 2 }, { id: 1 }] },
    { kind: 'missing ID', items: [{ id: 1 }, {}, { id: 3 }] }
  ])('does not report a $kind response as a success or retry a write', async ({ items }) => {
    await renderPage();
    post.mockImplementationOnce(() => success({ items }));
    await act(async () => button('抽取 3 只').click());
    await acceptLease();
    await settle();
    expect(toast.error).toHaveBeenCalledWith(zhCN.placeholders.buyUnconfirmed);
    expect(toast.success).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledExactlyOnceWith(expectedOrder(3));
  });

  it.each(['unreadable body', 'server error'])('rechecks the result without exposing or replaying an order after %s', async (cause) => {
    await renderPage();
    post.mockImplementationOnce(() => cause === 'server error'
      ? Response.json({ success: false, error: 'failed to reload assigned rows' }, { status: 500 })
      : new Response('unexpected response fragment'));
    await act(async () => button('抽取 3 只').click());
    await acceptLease();
    await settle();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(zhCN.placeholders.buyUnconfirmed);
    expect(toast.success).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
    expect(getCatalog).toHaveBeenCalledOnce();
    expect(vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/remote-connections?family=outlook')).toHaveLength(1);
  });

  it.each([
    { role: 'admin', enabled: true, admin_permissions: ['inventory'] },
    { role: 'admin', enabled: true, is_root: false },
    { role: 'admin', enabled: false, is_root: true },
    { role: 'user', enabled: true, is_root: true }
  ])('keeps personal limits unless the account is an enabled Root (%j)', async (user) => {
    client.setQueryData(queryKeys.me, { user });
    client.removeQueries({ queryKey: queryKeys.quotaUsage });
    getUsage.mockImplementationOnce(() => success(usage(0)));
    await renderPage();
    expect(getUsage).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('今日创建额度不足');
    expect(button('抽取').disabled).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('exempts Root from personal limits but not stock or minimums', async () => {
    client.setQueryData(queryKeys.me, { user: { role: 'admin', is_root: true, enabled: true } });
    client.setQueryData(queryKeys.quotaUsage, usage(0));
    await renderPage();
    expect(container.textContent).toContain('本次可申请 3–8');
    expect(button('抽取').disabled).toBe(false);
    changeCount('9');
    expect(button('抽取').disabled).toBe(true);
  });

  it('loads existing personal and leased accounts when supply is closed without offering purchases', async () => {
    client.setQueryData(queryKeys.mailPlanes, { ...planes, advanced_enabled: false });
    client.removeQueries({ queryKey: remoteMailboxKeys.connections('outlook') });
    vi.mocked(fetch).mockResolvedValueOnce(success([
      { id: 1, address: 'mine@example.test', access_mode: 'self_bound', provider_kind: 'outlook_graph' },
      { ...leased(2), address: 'rented@example.test', access_mode: 'pool' }
    ]));
    await renderPage(false);
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/remote-connections?family=outlook');
    expect(container.textContent).toContain(zhCN.placeholders.planeClosed);
    act(() => button('mine@example.test').click());
    expect(container.textContent).toContain('Reading 1');
    act(() => button(zhCN.placeholders.siteAdvanced).click());
    act(() => button('rented@example.test').click());
    expect(container.textContent).toContain('Reading 2');
    expect(count()).toBeNull();
    expect(getCatalog).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps both kinds of existing accounts readable through a failed catalog refresh and retries only the read', async () => {
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { id: 1, address: 'mine@example.test', access_mode: 'self_bound', provider_kind: 'outlook_graph' },
      { ...leased(2), address: 'rented@example.test', access_mode: 'pool' }
    ]);
    await renderPage(false);
    act(() => button('mine@example.test').click());
    expect(container.textContent).toContain('Reading 1');
    act(() => button(zhCN.placeholders.siteAdvanced).click());
    act(() => button('rented@example.test').click());
    changeCount('4');
    getCatalog.mockRejectedValueOnce(new Error('offline'));
    await act(async () => client.invalidateQueries({ queryKey: queryKeys.advancedCatalog }));
    await settle();
    expect(container.textContent).toContain('Reading 2');
    expect(container.textContent).toContain('目录加载失败');
    expect(container.textContent).not.toMatch(/管理员未开售|本站库存 8|3–5/);
    expect(button('抽取').disabled).toBe(true);
    const retry = button(zhCN.common.retry);
    retry.focus();
    expect(document.activeElement).toBe(retry);
    await act(async () => retry.click());
    await settle();
    expect(count().value).toBe('4');
    expect(button('抽取').disabled).toBe(false);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not turn an incomplete catalog into a confirmed stop of sales or keep re-reading it', async () => {
    vi.useFakeTimers();
    await renderPage();
    changeCount('4');
    const input = count();
    input.focus();
    getCatalog.mockImplementationOnce(() => success({}));
    await advance(15_100);
    await advance(15_100);
    expect(getCatalog).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(zhCN.placeholders.buyUnknown);
    expect(button(zhCN.placeholders.siteAdvanced).getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(button('抽取').disabled).toBe(true);
    await act(async () => button(zhCN.common.retry).click());
    await settle();
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(input.value).toBe('4');
    expect(button('抽取').disabled).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps rented site mailboxes readable when off-sale while hiding purchase controls', async () => {
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { ...leased(2), address: 'rented@example.test', access_mode: 'pool' }
    ]);
    await renderPage();
    act(() => client.setQueryData(queryKeys.advancedCatalog, { items: [] }));
    await settle();
    // 已有有效租约时不得锁定或强切离「本站高级」，仅隐藏购买表单并保留读信能力
    expect(button(zhCN.placeholders.siteAdvanced).disabled).toBe(false);
    expect(button(zhCN.placeholders.siteAdvanced).getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('rented@example.test');
    expect(container.querySelector('.mail-shelf-panel')).toBeNull();
    act(() => button('rented@example.test').click());
    expect(container.textContent).toContain('Reading 2');
    expect(post).not.toHaveBeenCalled();

    // 当用户名下没有任何已租用本站邮箱且停售时，再切回「我的高级」并禁用「本站高级」
    act(() => client.setQueryData(remoteMailboxKeys.connections('outlook'), []));
    await settle();
    expect(button(zhCN.placeholders.siteAdvanced).disabled).toBe(true);
    expect(button(zhCN.placeholders.mineAdvanced).getAttribute('aria-pressed')).toBe('true');
  });

  it('distinguishes initial loading, no sale and a family not yet supported', async () => {
    client.removeQueries({ queryKey: queryKeys.advancedCatalog });
    let resolve!: (response: Response) => void;
    getCatalog.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    await renderPage(false);
    expect(container.textContent).toContain('正在加载');
    expect(container.textContent).not.toContain('管理员未开售');
    await act(async () => resolve(success({ items: [] })));
    await settle();
    expect(container.textContent).toContain('管理员未开售');
    expect(button(zhCN.placeholders.siteAdvanced).disabled).toBe(true);
    act(() => client.setQueryData(queryKeys.advancedCatalog, { items: [{ family: 'gmail', sell_enabled: true, available: 5 }] }));
    await settle();
    expect(container.textContent).toContain(zhCN.placeholders.onlyOutlookPurchasable);
    expect(container.textContent).not.toContain('管理员未开售');
  });
});
