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
vi.mock('../features/remote-mailbox/ConnectionMessagePanel', () => ({
  ConnectionMessagePanel: ({ connection }: { connection: { id: number } }) => <div>Reading {connection.id}</div>
}));

const planes = { advanced_enabled: true, advanced_buy_min: 3, advanced_buy_max: 10 };
const catalog = { items: [{ family: 'outlook', sell_enabled: true, available: 8 }] };
const usage = (daily: number) => [
  { name: 'advanced_lease_total', limit: 10, used: 0, remaining: 10 },
  { name: 'advanced_lease_daily', limit: 10, used: 10 - daily, remaining: daily }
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

  it('shows an actual reset time only when the server supplies one', async () => {
    client.setQueryData(queryKeys.quotaUsage, usage(0));
    await renderPage();
    expect(container.textContent).not.toMatch(/\d{1,2}:\d{2}/);
    const reset = '2099-11-12T08:00:00Z';
    const [holding, daily] = usage(0);
    act(() => client.setQueryData(queryKeys.quotaUsage, [holding, { ...daily, reset_at: reset }]));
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
    await settle();
    expect(post).toHaveBeenCalledExactlyOnceWith({ family: 'outlook', count: 2 });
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
    await advance(1_100);
    await act(async () => purchased(success({ items: [{ id: 1 }, { id: 2 }, { id: 3 }] })));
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
    const [holding, daily] = usage(5);
    const snapshot = [holding, { ...daily, reset_at: new Date(Date.now() + 4_000).toISOString() }];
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

  it('only renews the switch while closed, then resumes catalog reads without waking exempt quota', async () => {
    vi.useFakeTimers();
    client.setQueryData(queryKeys.me, { user: { role: 'admin' } });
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
    await settle();
    expect(toast.error).toHaveBeenCalledWith(zhCN.placeholders.buyUnconfirmed);
    expect(toast.success).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledExactlyOnceWith({ family: 'outlook', count: 3 });
  });

  it.each(['unreadable body', 'server error'])('rechecks the result without exposing or replaying an order after %s', async (cause) => {
    await renderPage();
    post.mockImplementationOnce(() => cause === 'server error'
      ? Response.json({ success: false, error: 'failed to reload assigned rows' }, { status: 500 })
      : new Response('unexpected response fragment'));
    await act(async () => button('抽取 3 只').click());
    await settle();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(zhCN.placeholders.buyUnconfirmed);
    expect(toast.success).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
    expect(getCatalog).toHaveBeenCalledOnce();
    expect(vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/remote-connections?family=outlook')).toHaveLength(1);
  });

  it('exempts admins from personal limits but not stock or minimums', async () => {
    client.setQueryData(queryKeys.me, { user: { role: 'admin' } });
    client.setQueryData(queryKeys.quotaUsage, usage(0));
    await renderPage();
    expect(container.textContent).toContain('本次可申请 3–8');
    expect(button('抽取').disabled).toBe(false);
    changeCount('9');
    expect(button('抽取').disabled).toBe(true);
  });

  it('keeps both kinds of existing accounts readable through a failed catalog refresh and retries only the read', async () => {
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { id: 1, address: 'mine@example.test', access_mode: 'self_bound', provider_kind: 'outlook_graph' },
      { id: 2, address: 'rented@example.test', access_mode: 'pool', provider_kind: 'outlook_graph' }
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
      { id: 2, address: 'rented@example.test', access_mode: 'pool', provider_kind: 'outlook_graph' }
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
