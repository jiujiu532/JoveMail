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

vi.mock('sonner', () => ({ toast: { message: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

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
    window.history.replaceState(null, '', '/app/webhooks');
    window.location.hash = '';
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
    window.history.replaceState(null, '', '/app/webhooks');
    window.location.hash = '';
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
    expect(container.querySelector('.table-summary-strip')).toBeNull();
    expect(container.querySelectorAll('.external-stat-pill')).toHaveLength(0);
    expect(container.textContent).not.toContain('Consecutive failures');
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
    const initialFailurePill = Array.from(container.querySelectorAll<HTMLElement>('.external-stat-pill'))
      .find((pill) => pill.textContent?.includes('Failing endpoints'));
    expect(initialFailurePill?.textContent).toContain('1');
    expect(initialFailurePill?.querySelector('.external-stat-bar.is-bad')).toBeTruthy();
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
    const recoveredFailurePill = Array.from(container.querySelectorAll<HTMLElement>('.external-stat-pill'))
      .find((pill) => pill.textContent?.includes('Failing endpoints'));
    expect(recoveredFailurePill?.textContent).toBe('Failing endpoints0');
    expect(recoveredFailurePill?.querySelector('.external-stat-bar.is-neutral')).toBeTruthy();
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

  it('renders the 2-row quadrant toolbar with read-only server summary stat pills, bulk dock separator, and clears selection on filter/reset/pagination', async () => {
    useAppStore.setState({ language: 'zh-CN' });
    const items: WebhookEndpointDTO[] = [
      { ...endpoint, id: 15, name: 'Orders', url: 'https://notify.example.test/orders', enabled: true, scope: 'all', failure_count: 2 },
      { ...endpoint, id: 16, name: 'Domain Hook', url: 'https://notify.example.test/domains', enabled: false, disabled_at: '2026-01-01T10:00:00Z', scope: 'domain', domain_id: 3, failure_count: 0 },
      { ...endpoint, id: 17, name: 'Mailbox Hook', url: 'https://notify.example.test/mailboxes', enabled: true, scope: 'mailbox', mailbox_id: 9, failure_count: 0 }
    ];
    const fullSummary = { total: 12, enabled_count: 8, disabled_count: 4, failing_count: 3 };
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url, window.location.origin);
      const q = parsed.searchParams.get('q') || '';
      const status = parsed.searchParams.get('status') || '';
      const reqPage = Number(parsed.searchParams.get('page') || 1);
      if (q === 'Orders') {
        return success({
          items: [items[0]],
          total: 1,
          page: 1,
          per_page: 50,
          total_pages: 1,
          summary: { total: 1, enabled_count: 1, disabled_count: 0, failing_count: 1 }
        });
      }
      if (status === 'enabled') {
        return success({
          items: [items[0], items[2]],
          total: 8,
          page: 1,
          per_page: 50,
          total_pages: 1,
          summary: { total: 8, enabled_count: 8, disabled_count: 0, failing_count: 3 }
        });
      }
      return success({
        items: reqPage === 2 ? [items[0]] : items,
        total: 12,
        page: reqPage,
        per_page: 50,
        total_pages: 2,
        summary: fullSummary
      });
    });

    await render(<WebhooksFeature />);

    // 顶部 4 张大卡片已移除，改用四象限双行工具栏，优先展示后端全量 summary 而非本页切片统计
    expect(container.querySelector('.table-summary-strip')).toBeNull();
    const toolbar = container.querySelector('.console-list-toolbar.is-quadrant');
    expect(toolbar).toBeTruthy();

    const row2 = toolbar!.querySelector('.external-toolbar-row-secondary')!;
    expect(row2).toBeTruthy();
    expect(row2.querySelectorAll('.external-stat-pill button')).toHaveLength(0);
    const pills = Array.from(row2.querySelectorAll<HTMLElement>('.external-stat-pill'));
    expect(pills.map((el) => el.textContent?.trim())).toEqual([
      '全部12',
      '启用8',
      '停用4',
      '异常端点3'
    ]);
    expect(pills[3].querySelector('.external-stat-bar.is-bad')).toBeTruthy();
    const maint = row2.querySelector('.external-toolbar-maint')!;
    expect(maint.querySelector('.data-table-view-trigger')).toBeTruthy();
    expect(maint.querySelector(`button[title="${zhCN.common.refresh}"]`)).toBeTruthy();

    // 勾选后浮条在「发送测试」和「删除」间包含分隔线
    const getFirstRowCheckbox = () =>
      container.querySelector<HTMLInputElement>('tbody input[type="checkbox"]')!;
    await act(async () => {
      getFirstRowCheckbox().click();
    });
    const dockActions = container.querySelector('.bulk-dock-actions');
    expect(dockActions).toBeTruthy();
    const dockChildren = Array.from(dockActions!.children);
    const testBtnIdx = dockChildren.findIndex((el) => el.textContent?.includes('发送测试'));
    const deleteBtnIdx = dockChildren.findIndex((el) => el.textContent?.includes(zhCN.common.delete));
    expect(testBtnIdx).toBeGreaterThanOrEqual(0);
    expect(deleteBtnIdx).toBe(testBtnIdx + 2);
    expect(dockChildren[testBtnIdx + 1].classList.contains('bulk-dock-sep')).toBe(true);

    // 手动提交搜索透传后端 q=... 并清空勾选
    const searchInput = container.querySelector<HTMLInputElement>('.console-list-toolbar-search input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'Orders');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      searchInput.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(container.querySelector('.bulk-dock')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('q=Orders'))).toBe(true);

    // 再次勾选后点击重置，清空筛选与勾选
    await act(async () => {
      getFirstRowCheckbox().click();
    });
    expect(container.querySelector('.bulk-dock')).toBeTruthy();
    await act(async () => {
      button('.console-toolbar-reset').click();
    });
    await settle();
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 再次勾选后切换状态下拉，透传 status=enabled 并清空勾选
    await act(async () => {
      getFirstRowCheckbox().click();
    });
    expect(container.querySelector('.bulk-dock')).toBeTruthy();
    await act(async () => {
      button('.console-toolbar-select button').click();
    });
    const enabledOption = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find((option) => option.textContent?.includes('启用'));
    expect(enabledOption).toBeTruthy();
    await act(async () => {
      enabledOption!.click();
    });
    await settle();
    expect(container.querySelector('.bulk-dock')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('status=enabled'))).toBe(true);

    // 重置回全部后勾选并翻页，清空勾选
    await act(async () => {
      button('.console-toolbar-reset').click();
    });
    await settle();
    await act(async () => {
      getFirstRowCheckbox().click();
    });
    expect(container.querySelector('.bulk-dock')).toBeTruthy();
    const page2Btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-page'))
      .find((btn) => btn.textContent?.trim() === '2');
    expect(page2Btn).toBeTruthy();
    await act(async () => {
      page2Btn!.click();
    });
    await settle();
    expect(container.querySelector('.bulk-dock')).toBeNull();

    // 再次勾选后修改每页条数，清空勾选
    await act(async () => {
      getFirstRowCheckbox().click();
    });
    expect(container.querySelector('.bulk-dock')).toBeTruthy();
    await act(async () => {
      button('.pagination-page-size-select button').click();
    });
    const perPage200Option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find((option) => option.textContent?.trim() === '200');
    expect(perPage200Option).toBeTruthy();
    await act(async () => {
      perPage200Option!.click();
    });
    await settle();
    expect(container.querySelector('.bulk-dock')).toBeNull();
  });

  it('renders a centered, non-overflowing empty stage without duplicate create button and with unclipped headers when no webhooks exist', async () => {
    useAppStore.setState({ language: 'zh-CN' });
    fetchMock.mockResolvedValueOnce(success({ items: [], total: 0, page: 1, total_pages: 1 }));

    await render(<WebhooksFeature />);

    const shell = container.querySelector('.data-table-shell');
    expect(shell?.classList.contains('data-table-shell-empty')).toBe(true);
    const table = container.querySelector('table.data-table');
    expect(table?.classList.contains('data-table-empty')).toBe(true);
    // 空态禁用右侧粘滞操作列并去掉宽列 minWidth，防止表头溢出裁切与横向滚动条
    expect(table?.classList.contains('data-table-sticky-last')).toBe(false);
    const headers = Array.from(container.querySelectorAll<HTMLTableCellElement>('thead th'));
    expect(headers.map((th) => th.textContent?.trim())).toContain('创建时间');
    expect(headers.map((th) => th.textContent?.trim())).toContain('签名密钥');
    expect(headers.every((th) => !th.style.minWidth)).toBe(true);

    const stage = container.querySelector('.data-table-empty-stage');
    expect(stage).toBeTruthy();
    expect(stage?.textContent).toContain(zhCN.webhooks.empty);
    expect(stage?.textContent).toContain(zhCN.webhooks.emptyDesc);

    // 工具栏右上角已有创建按钮，空态不再重复渲染新建 CTA
    expect(stage?.querySelector('.empty-state-action')).toBeNull();
    const createInToolbar = Array.from(container.querySelectorAll<HTMLButtonElement>('.console-list-toolbar-right button')).find(
      (btn) => btn.textContent?.includes(zhCN.webhooks.createButton)
    );
    expect(createInToolbar).toBeTruthy();
    await act(async () => {
      createInToolbar!.click();
    });
    expect(document.body.textContent).toContain(zhCN.webhooks.createTitle);
  });

  it('shows error toast, preserves selection, and disables row actions when bulk delete fails for all selected endpoints', async () => {
    useAppStore.setState({ language: 'zh-CN' });
    const items: WebhookEndpointDTO[] = [
      { ...endpoint, id: 15, name: 'Orders', url: 'https://notify.example.test/orders' },
      { ...endpoint, id: 16, name: 'Alerts', url: 'https://notify.example.test/alerts' }
    ];
    let rejectFirstDelete!: (value: Response) => void;
    fetchMock
      .mockResolvedValueOnce(success({ items, total: 2, page: 1, total_pages: 1 }))
      .mockImplementationOnce(() => new Promise((resolve) => { rejectFirstDelete = resolve; }))
      .mockResolvedValueOnce(Response.json({ success: false, error: 'delete failed' }, { status: 500 }))
      .mockResolvedValueOnce(success({ items, total: 2, page: 1, total_pages: 1 }));

    await render(<WebhooksFeature />);

    const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]'));
    await act(async () => {
      checkboxes[0].click();
      checkboxes[1].click();
    });
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');

    // 点击批量删除并确认
    const bulkDeleteBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn'))
      .find((btn) => btn.classList.contains('is-danger'))!;
    await act(async () => bulkDeleteBtn.click());
    await settle();

    const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent === zhCN.common.delete)!;
    await act(async () => confirmBtn.click());
    await settle();

    // 批量删除进行中（bulkBusy）：行的编辑、轮换密钥、删除按钮均被禁用
    const firstRow = container.querySelector<HTMLTableRowElement>('tbody tr[data-row-key="15"]')!;
    expect(firstRow.querySelector<HTMLButtonElement>(`button[title="${zhCN.webhooks.edit}"]`)?.disabled).toBe(true);
    expect(firstRow.querySelector<HTMLButtonElement>(`button[title="${zhCN.webhooks.rotateSecret}"]`)?.disabled).toBe(true);
    expect(firstRow.querySelector<HTMLButtonElement>(`button[title="${zhCN.webhooks.delete}"]`)?.disabled).toBe(true);

    // 全部删除请求失败后：弹出错误 toast 且保留勾选态
    await act(async () => {
      rejectFirstDelete(Response.json({ success: false, error: 'delete failed' }, { status: 500 }));
    });
    await settle();
    await settle();

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(container.querySelector('.bulk-dock')).toBeTruthy();
    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');
    const checkedAfter = Array.from(container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]'))
      .filter((input) => input.checked);
    expect(checkedAfter).toHaveLength(2);
  });
});
