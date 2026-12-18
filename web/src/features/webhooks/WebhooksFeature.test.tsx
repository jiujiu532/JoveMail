import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { useAppStore } from '../../store';
import zhCN from '../../locales/zh-CN';
import enUS from '../../locales/en-US';
import { WebhooksFeature } from './index';
import { WebhookDeliveriesDialog } from './components/WebhookDeliveriesDialog';
import { testWebhook } from './queries';
import type { WebhookEndpointDTO } from './types';

vi.mock('sonner', () => ({ toast: { message: vi.fn(), success: vi.fn(), error: vi.fn() } }));

const endpoint: WebhookEndpointDTO = {
  id: 15, name: 'Updates', enabled: true, events: ['message.received'], scope: 'all',
  url: 'https://notify.example.test/orders', failure_count: 0,
  created_at: '2026-01-01T10:00:00Z', updated_at: '2026-01-01T10:00:00Z'
};
const delivery = {
  id: 'test-15', endpoint_id: endpoint.id, event_type: 'endpoint.test', status: 'pending',
  attempt_count: 0, max_attempts: 8, created_at: '2026-01-01T10:00:00Z'
};
const success = (data: unknown) => Response.json({ success: true, data });
const page = (item: unknown) => success({ items: [item], total: 1, page: 1, total_pages: 1 });

describe('Webhook test deliveries', () => {
  let root: Root;
  let client: QueryClient;
  let container: HTMLDivElement;
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    vi.clearAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppStore.setState({ language: 'en-US' });
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function settle() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  async function render(node: ReactNode) {
    await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
    await settle();
  }

  function button(selector: string) {
    const element = document.querySelector<HTMLButtonElement>(selector);
    expect(element, selector).toBeTruthy();
    return element!;
  }

  it.each(['zh-CN', 'en-US'] as const)('requires a confirmed enable before queuing a test in %s', async (language) => {
    const isZh = language === 'zh-CN';
    useAppStore.setState({ language });
    const text = isZh ? zhCN : enUS;
    const disabled = { ...endpoint, disabled_at: '2026-01-01T10:00:00Z' };
    let enable!: (value: Response) => void;
    fetchMock.mockResolvedValueOnce(page(disabled))
      .mockImplementationOnce(() => new Promise((resolve) => { enable = resolve; }))
      .mockResolvedValueOnce(page(endpoint))
      .mockResolvedValueOnce(success(delivery));
    await render(<WebhooksFeature />);
    const hint = `[title="${isZh ? '请先启用此端点再测试' : 'Enable this endpoint before testing'}"]`;
    expect(button(`button${hint}`).disabled).toBe(true);
    act(() => button(`button${hint}`).click());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => button('[role="switch"]').click());
    await settle();
    expect(button(`button${hint}`).disabled).toBe(true);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/webhooks/15');
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({ enabled: true });
    await act(async () => enable(success(endpoint)));
    await settle();
    await settle();
    const test = button(`button[title="${text.webhooks.test}"]`);
    expect(test.disabled).toBe(false);
    await act(async () => { test.click(); test.click(); });
    await settle();
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/test'))).toHaveLength(1);
    expect(toast.message).toHaveBeenCalledWith(text.webhooks.testQueued, expect.objectContaining({ description: 'Updates · test-15' }));
    expect(toast.success).not.toHaveBeenCalledWith(text.webhooks.testQueued);
  });

  it('keeps testing blocked after a mismatched enable receipt and lets the user recover from a failed read', async () => {
    const disabled = { ...endpoint, enabled: false, disabled_at: '2026-01-01T10:00:00Z' };
    fetchMock.mockResolvedValueOnce(page(disabled))
      .mockResolvedValueOnce(success({ ...endpoint, id: 23 }))
      .mockResolvedValueOnce(Response.json({ success: false, error: 'untrusted' }, { status: 503 }))
      .mockResolvedValueOnce(page(disabled))
      .mockResolvedValueOnce(success(endpoint))
      .mockResolvedValueOnce(page(endpoint));
    await render(<WebhooksFeature />);
    await act(async () => button('[role="switch"]').click());
    await settle();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('untrusted');
    expect(container.textContent).not.toContain('No current failures');
    expect(container.textContent).toContain(enUS.common.retry);
    await act(async () => button('.empty-state-action button').click());
    await settle();
    expect(button('button[title="Enable this endpoint before testing"]').disabled).toBe(true);
    await act(async () => button('[role="switch"]').click());
    await settle();
    expect(button(`button[title="${enUS.webhooks.test}"]`).disabled).toBe(false);
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'PATCH')).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/test'))).toBe(false);
  });

  it('refreshes the list after a new delivery succeeds without changing the failed record', async () => {
    const failed = { ...delivery, status: 'failed', attempt_count: 1, response_status: 400 };
    const queued = { ...delivery, id: 'next-15' };
    const history = (status: string) => success({
      items: [{ ...queued, status }, failed], page: 1, total: 2, total_pages: 1
    });
    fetchMock.mockResolvedValueOnce(page({ ...endpoint, failure_count: 1 }))
      .mockResolvedValueOnce(success(queued))
      .mockResolvedValueOnce(history('pending'))
      .mockResolvedValueOnce(history('succeeded'))
      .mockResolvedValueOnce(page(endpoint));
    await render(<WebhooksFeature />);
    expect(container.textContent).toContain('1 affected');
    await act(async () => button(`button[title="${enUS.webhooks.test}"]`).click());
    await settle();
    expect(vi.mocked(toast.message).mock.calls[0][1]?.action).toMatchObject({ label: enUS.webhooks.deliveries });
    await act(async () => button(`button[title="${enUS.webhooks.deliveries}"]`).click());
    await settle();
    expect(document.body.textContent).toContain('HTTP 400');
    expect(document.body.textContent).toContain(enUS.webhooks.deliveryStatus.pending);
    await act(async () => button(`.automation-log-modal button[title="${enUS.common.refresh}"]`).click());
    await settle();
    expect(document.body.textContent).toContain(enUS.webhooks.deliveryStatus.succeeded);
    expect(document.body.textContent).toContain(enUS.webhooks.deliveryStatus.failed);
    await act(async () => button(`.automation-log-modal button[title="${enUS.common.close}"]`).click());
    await settle();
    expect(container.textContent).toContain('No current failures on this page');
    expect(container.textContent).not.toContain('1 affected');
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/test'))).toHaveLength(1);
  });

  it.each(['zh-CN', 'en-US'] as const)('reports a site-wide block and permits a new test after recovery in %s', async (language) => {
    useAppStore.setState({ language });
    const text = language === 'zh-CN' ? zhCN : enUS;
    fetchMock.mockResolvedValueOnce(page(endpoint))
      .mockResolvedValueOnce(Response.json({ success: false, error: 'webhooks disabled' }, { status: 409 }))
      .mockResolvedValueOnce(page(endpoint))
      .mockResolvedValueOnce(success(delivery));
    await render(<WebhooksFeature />);
    const test = `button[title="${text.webhooks.test}"]`;
    await act(async () => button(test).click());
    await settle();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining(language === 'zh-CN' ? '站点已停用' : 'disabled for this site'));
    expect(toast.message).not.toHaveBeenCalled();
    expect(button(test).disabled).toBe(false);
    await act(async () => button(test).click());
    await settle();
    expect(toast.message).toHaveBeenCalledWith(text.webhooks.testQueued, expect.anything());
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/test'))).toHaveLength(2);
  });

  it('does not submit while disabled and rejects a receipt for the wrong endpoint', async () => {
    await expect(testWebhook({ ...endpoint, enabled: false })).rejects.toThrow('endpoint disabled');
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(success({ ...delivery, endpoint_id: 18 }));
    await expect(testWebhook(endpoint)).rejects.toThrow('unconfirmed webhook test');
    fetchMock.mockResolvedValueOnce(success({ ...delivery, event_type: 'message.received' }));
    await expect(testWebhook(endpoint)).rejects.toThrow('unconfirmed webhook test');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not show another endpoint’s deliveries and recovers on refresh', async () => {
    fetchMock.mockResolvedValueOnce(page({ ...delivery, endpoint_id: 23, id: 'wrong-endpoint' }))
      .mockResolvedValueOnce(page({ ...delivery, status: 'succeeded' }));
    await render(<WebhookDeliveriesDialog endpoint={endpoint} onClose={vi.fn()} />);
    expect(document.body.textContent).not.toContain('wrong-endpoint');
    expect(document.body.textContent).toContain('Could not load deliveries');
    await act(async () => button(`[title="${enUS.common.refresh}"]`).click());
    await settle();
    expect(document.body.textContent).toContain(enUS.webhooks.deliveryStatus.succeeded);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(['zh-CN', 'en-US'] as const)('reports a failed read and a safe terminal reason after refresh in %s', async (language) => {
    const isZh = language === 'zh-CN';
    useAppStore.setState({ language });
    const text = isZh ? zhCN : enUS;
    fetchMock.mockResolvedValueOnce(Response.json({ success: false, error: 'untrusted' }, { status: 503 }))
      .mockResolvedValueOnce(page({ ...delivery, status: 'failed', error: 'endpoint disabled', response_body: 'untrusted' }));
    await render(<WebhookDeliveriesDialog endpoint={endpoint} onClose={vi.fn()} />);
    expect(document.body.textContent).toContain(isZh ? '投递记录读取失败' : 'Could not load deliveries');
    expect(document.body.textContent).not.toContain(text.webhooks.noDeliveries);
    await act(async () => button(`[title="${text.common.refresh}"]`).click());
    await settle();
    expect(document.body.textContent).toContain(text.webhooks.deliveryStatus.failed);
    expect(document.body.textContent).toContain(isZh ? '端点已停用' : 'endpoint was disabled');
    expect(document.body.textContent).not.toContain('untrusted');
    expect(fetchMock.mock.calls.every(([url]) => url.startsWith('/api/webhooks/15/deliveries?'))).toBe(true);
  });

  it('automatically follows pending and retry states, then stops at success', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(page(delivery))
      .mockResolvedValueOnce(page({ ...delivery, status: 'retry', attempt_count: 1, response_status: 503 }))
      .mockResolvedValueOnce(page({ ...delivery, status: 'succeeded', attempt_count: 2, response_status: 204 }));
    await act(async () => root.render(
      <QueryClientProvider client={client}><WebhookDeliveriesDialog endpoint={endpoint} onClose={vi.fn()} /></QueryClientProvider>
    ));
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    await advance(1);
    expect(document.body.textContent).toContain('Pending');
    await advance(5001);
    expect(document.body.textContent).toContain('Retry');
    expect(document.body.textContent).toContain('HTTP 503');
    await advance(5001);
    expect(document.body.textContent).toContain('Succeeded');
    expect(document.body.textContent).not.toContain('HTTP 503');
    await advance(15000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
