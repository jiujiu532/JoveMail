import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type MailPlanes } from '../api';
import type { PublicSourcesResponse } from '../features/public-mailbox/types';
import { queryKeys } from '../lib/queryKeys';
import { PublicMailboxesPage, publicSourceErrorMessage } from './PublicMailboxesPage';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';

const listPublicSources = vi.fn();
const listPublicMailboxes = vi.fn();
const listPublicMail = vi.fn();
const getPublicMailMessage = vi.fn();
const purchasePublicCatalog = vi.fn();
const useMailPlanes = vi.fn();

vi.mock('../hooks/useMailPlanes', () => ({
  useMailPlanes: () => useMailPlanes()
}));

vi.mock('../features/public-mailbox/publicMailboxApi', () => ({
  listPublicSources: (...args: unknown[]) => listPublicSources(...args),
  listPublicMailboxes: (...args: unknown[]) => listPublicMailboxes(...args),
  listPublicMail: (...args: unknown[]) => listPublicMail(...args),
  getPublicMailMessage: (...args: unknown[]) => getPublicMailMessage(...args),
  putPublicSourceCredential: vi.fn(),
  purchasePublicCatalog: (...args: unknown[]) => purchasePublicCatalog(...args),
  deletePublicMailbox: vi.fn(),
  patchAdminPublicSource: vi.fn()
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}));

const OPEN_PLANES: MailPlanes = {
  domain_enabled: true,
  advanced_enabled: true,
  public_enabled: true,
  families: []
};

const CLOSED_PLANES: MailPlanes = {
  ...OPEN_PLANES,
  public_enabled: false
};

const SOURCE_CATALOG: PublicSourcesResponse = {
  buy_min: 1,
  buy_max: 20,
  ttl_min_hours: 0,
  ttl_max_hours: 72,
  items: [
    { source_id: 'guerrilla', enabled: true, credential_mode: 'none', user_configured: false, site_configured: false },
    { source_id: 'gptmail', enabled: true, credential_mode: 'user_only', user_configured: false, site_configured: false },
    { source_id: 'yyds', enabled: true, credential_mode: 'site_or_user', user_configured: true, site_configured: false }
  ]
};

const usage = (holding: number) => [
  { name: 'public_box_total', limit: 10, used: 10 - holding, remaining: holding },
  { name: 'public_box_daily', limit: 0, used: 4, remaining: -1 },
  { name: 'public_mailbox_daily', limit: 1, used: 1, remaining: 0 }
];

function mailPlanesResult(data: MailPlanes) {
  return {
    data,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn()
  };
}

describe('PublicMailboxesPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    listPublicSources.mockReset();
    listPublicMailboxes.mockReset();
    listPublicMail.mockReset();
    getPublicMailMessage.mockReset();
    listPublicSources.mockResolvedValue(SOURCE_CATALOG);
    listPublicMailboxes.mockResolvedValue([]);
    listPublicMail.mockResolvedValue([]);
    useMailPlanes.mockReturnValue(mailPlanesResult(OPEN_PLANES));
    purchasePublicCatalog.mockReset();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: usage(5) })));
    client.setQueryData(queryKeys.me, { user: { role: 'user' } });
    client.setQueryData(queryKeys.quotaUsage, usage(5));
    client.setQueryData(queryKeys.publicSources, SOURCE_CATALOG);
    client.setQueryData(queryKeys.publicMailboxes, []);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function button(label: string) {
    const buttons = Array.from(container.querySelectorAll('button'));
    const target = buttons.find((item) => item.textContent === label) ?? buttons.find((item) => item.textContent?.includes(label));
    expect(target, label).toBeDefined();
    return target!;
  }

  async function settle() {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PublicMailboxesPage />
        </QueryClientProvider>
      );
    });
    await flush();
    await flush();
  }

  it('shows PlaneClosedNotice when the public plane is closed', async () => {
    useMailPlanes.mockReturnValue(mailPlanesResult(CLOSED_PLANES));
    await renderPage();
    expect(container.textContent).toContain('管理员未开放');
    expect(container.textContent).not.toContain('Guerrilla');
    expect(listPublicSources).not.toHaveBeenCalled();
  });

  it('does not render a secret input for guerrilla none-mode', async () => {
    await renderPage();
    const guerrilla = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Guerrilla')
    );
    expect(guerrilla).toBeTruthy();
    await act(async () => {
      guerrilla?.click();
    });
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.querySelector('input[type="text"][name="secret"]')).toBeNull();
    expect(container.textContent).not.toContain('保存密钥');
    expect(container.textContent).not.toContain('先保存我的密钥再买');
    expect(container.textContent).toContain('抽取 1 只');
  });

  it('keeps buy disabled and explains the missing key for gptmail', async () => {
    await renderPage();
    const gptmail = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('GPTMail')
    );
    expect(gptmail).toBeTruthy();
    await act(async () => {
      gptmail?.click();
    });
    await flush();
    expect(container.textContent).toContain('先保存我的密钥再买');
    const buy = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('抽取')
    );
    expect(buy).toBeTruthy();
    expect(buy?.hasAttribute('disabled') || (buy as HTMLButtonElement | undefined)?.disabled).toBe(true);
  });

  it('keeps site-key draw disabled when the site credential is missing', async () => {
    await renderPage();
    const yyds = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('YYDS')
    );
    expect(yyds).toBeTruthy();
    await act(async () => {
      yyds?.click();
    });
    await flush();
    expect(container.textContent).toContain('本站密钥未配置');
    const buy = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('抽取')
    );
    expect(buy).toBeTruthy();
    expect(buy?.hasAttribute('disabled') || (buy as HTMLButtonElement | undefined)?.disabled).toBe(true);
  });

  it('uses the source minimum and public box quota, not the public domain quota', async () => {
    client.setQueryData(queryKeys.publicSources, { ...SOURCE_CATALOG, buy_min: 3 });
    await renderPage();
    act(() => button('Guerrilla').click());
    expect(container.textContent).toContain('本次可申请 3–5');
    expect(container.textContent).toContain('今日可建 不限');
    expect(button('抽取 3 只').disabled).toBe(false);
    act(() => client.setQueryData(queryKeys.quotaUsage, usage(0)));
    await settle();
    expect(container.textContent).toContain('持有额度不足');
    expect(container.textContent).not.toMatch(/\d–0(?!\d)/);
    expect(button('抽取 3 只').disabled).toBe(true);
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
  });

  it('retains the entered quantity and selected credential until the user corrects the order', async () => {
    await renderPage();
    act(() => button('YYDS').click());
    act(() => button(zhCN.placeholders.publicUseMine).click());
    const count = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    const change = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count, value);
      count.dispatchEvent(new Event('input', { bubbles: true }));
    });
    change('3');
    act(() => client.setQueryData(queryKeys.quotaUsage, usage(2)));
    await settle();
    expect(count.value).toBe('3');
    act(() => button('抽取').click());
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
    change('2');
    purchasePublicCatalog.mockResolvedValueOnce({ items: [{ id: 1 }, { id: 2 }] });
    await act(async () => button('抽取 2 只').click());
    await settle();
    expect(purchasePublicCatalog).toHaveBeenCalledExactlyOnceWith({ source_id: 'yyds', count: 2, ttl_hours: 0, credential: 'user' });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(zhCN.placeholders.publicBuySuccess.replace('{count}', '2'));
  });

  it('keeps the public source busy response distinct from an unknown gateway failure', async () => {
    client.setQueryData(queryKeys.publicSources, { ...SOURCE_CATALOG, buy_min: 2 });
    purchasePublicCatalog.mockRejectedValueOnce(new ApiError('source busy', 503, { kind: 'http' }));
    await renderPage();
    act(() => button('Guerrilla').click());
    await act(async () => button('抽取 2 只').click());
    await settle();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(zhCN.placeholders.publicErrBusy);
    expect(purchasePublicCatalog).toHaveBeenCalledOnce();
  });

  it.each(['duplicate IDs', 'connection lost'])('rechecks the mailbox list without selecting or resubmitting after %s', async (cause) => {
    client.setQueryData(queryKeys.publicSources, { ...SOURCE_CATALOG, buy_min: 2 });
    if (cause === 'connection lost') purchasePublicCatalog.mockRejectedValueOnce(new TypeError('offline'));
    else purchasePublicCatalog.mockResolvedValueOnce({ items: [{ id: 1 }, { id: 1 }] });
    await renderPage();
    act(() => button('Guerrilla').click());
    await act(async () => button('抽取 2 只').click());
    await settle();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(zhCN.placeholders.buyUnconfirmed);
    expect(toast.success).not.toHaveBeenCalled();
    expect(listPublicMailboxes).toHaveBeenCalledOnce();
    expect(listPublicMail).not.toHaveBeenCalled();
    expect(purchasePublicCatalog).toHaveBeenCalledOnce();
  });

  it('keeps an old mailbox readable through a source failure and distinguishes an empty retry', async () => {
    client.setQueryData(queryKeys.publicMailboxes, [{ id: 1, address: 'old@example.test' }]);
    listPublicSources.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...SOURCE_CATALOG, items: [] });
    await renderPage();
    act(() => button('Guerrilla').click());
    await act(async () => client.invalidateQueries({ queryKey: queryKeys.publicSources }));
    await settle();
    expect(container.textContent).toContain('公共源加载失败');
    expect(container.textContent).not.toContain('本次可申请');
    await act(async () => button('old@example.test').click());
    expect(listPublicMail).toHaveBeenCalledExactlyOnceWith(1);
    await act(async () => button(zhCN.common.retry).click());
    await settle();
    expect(listPublicSources).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('暂无可用的公共源');
    expect(container.textContent).toContain('old@example.test');
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
  });

  it('does not switch to a configured personal key when the chosen site origin disappears', async () => {
    const row = { ...SOURCE_CATALOG.items[2], site_configured: true };
    client.setQueryData(queryKeys.publicSources, { ...SOURCE_CATALOG, items: [row] });
    await renderPage();
    act(() => button('YYDS').click());
    expect(button('抽取').disabled).toBe(false);
    act(() => client.setQueryData(queryKeys.publicSources, {
      ...SOURCE_CATALOG, items: [{ ...row, credential_mode: 'user_only' }]
    }));
    await settle();
    expect(container.textContent).toContain('请重新选择');
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
    act(() => button('YYDS').click());
    expect(button('抽取').disabled).toBe(false);
  });

  it('renews public sources and quota only, stops on failure and never substitutes a different origin', async () => {
    vi.useFakeTimers();
    await renderPage();
    act(() => button('YYDS').click());
    act(() => button(zhCN.placeholders.publicUseMine).click());
    const [count, ttl] = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(ttl, '6');
      ttl.dispatchEvent(new Event('input', { bubbles: true }));
    });
    count.focus();
    const advance = async (ms: number) => {
      await act(async () => vi.advanceTimersByTimeAsync(ms));
      await act(async () => vi.advanceTimersByTimeAsync(1));
    };
    for (let tick = 1; tick <= 4; tick++) {
      await advance(15_100);
      expect(listPublicSources).toHaveBeenCalledTimes(tick);
      expect(fetch).toHaveBeenCalledTimes(tick);
      expect(button('抽取').disabled).toBe(false);
      expect(button(zhCN.placeholders.publicUseMine).getAttribute('aria-pressed')).toBe('true');
      expect(document.activeElement).toBe(count);
      expect(ttl.value).toBe('6');
    }
    await advance(5_000);
    listPublicSources.mockRejectedValueOnce(new Error('offline'));
    await advance(10_100);
    await advance(15_100);
    expect(listPublicSources).toHaveBeenCalledTimes(5);
    expect(container.textContent).toContain(zhCN.placeholders.publicSourcesFailed);
    expect(button('抽取').disabled).toBe(true);
    act(() => button('抽取').click());
    await act(async () => button(zhCN.common.retry).click());
    await advance(1);
    expect(listPublicSources).toHaveBeenCalledTimes(6);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(button('抽取').disabled).toBe(false);
    expect(listPublicMailboxes).not.toHaveBeenCalled();
    expect(listPublicMail).not.toHaveBeenCalled();
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
  });

  it('requires a manual read when a source lacks its ID, even after the snapshot expires', async () => {
    await renderPage();
    act(() => client.setQueryData(queryKeys.publicSources, {
      ...SOURCE_CATALOG, items: [{ enabled: true, credential_mode: 'none' }]
    }, { updatedAt: Date.now() - 20_000 }));
    await settle();
    expect(listPublicSources).not.toHaveBeenCalled();
    expect(container.textContent).toContain(zhCN.placeholders.buyUnknown);
    await act(async () => button(zhCN.common.retry).click());
    await settle();
    expect(listPublicSources).toHaveBeenCalledOnce();
    expect(button('Guerrilla')).toBeDefined();
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
  });

  it('keeps keyboard focus on a source during renewal without accepting a stale selection', async () => {
    await renderPage();
    const choice = button('Guerrilla');
    choice.focus();
    let finish!: (data: PublicSourcesResponse) => void;
    listPublicSources.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    act(() => client.setQueryData(queryKeys.publicSources, SOURCE_CATALOG, { updatedAt: Date.now() - 20_000 }));
    await settle();
    expect(document.activeElement).toBe(choice);
    act(() => choice.click());
    expect(container.querySelector('input[type="number"]')).toBeNull();
    await act(async () => finish(SOURCE_CATALOG));
    await settle();
    expect(document.activeElement).toBe(choice);
    act(() => choice.click());
    expect(button('抽取').disabled).toBe(false);
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
  });

  it('keeps a focused count while the source list refreshes and requires current rules', async () => {
    await renderPage();
    act(() => button('Guerrilla').click());
    const count = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    count.focus();
    let finish!: (data: PublicSourcesResponse) => void;
    listPublicSources.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    act(() => { void client.invalidateQueries({ queryKey: queryKeys.publicSources }); });
    await settle();
    expect(document.activeElement).toBe(count);
    expect(button('抽取').disabled).toBe(true);
    expect(container.textContent).not.toContain('本次可申请');
    await act(async () => finish(SOURCE_CATALOG));
    await settle();
    expect(document.activeElement).toBe(count);
    expect(button('抽取').disabled).toBe(false);
  });

  it('rechecks a failed plane switch instead of presenting a cached closure as current', async () => {
    const refetch = vi.fn();
    useMailPlanes.mockReturnValue({ ...mailPlanesResult(CLOSED_PLANES), isError: true, refetch });
    await renderPage();
    expect(container.textContent).toContain(zhCN.placeholders.buyRulesFailed);
    expect(container.textContent).not.toContain(zhCN.placeholders.planeClosed);
    act(() => button(zhCN.common.retry).click());
    expect(refetch).toHaveBeenCalledOnce();
    expect(listPublicSources).not.toHaveBeenCalled();
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
  });

  it('does not allow a purchase when the plane switch is missing or failed with cached data', async () => {
    await renderPage();
    act(() => button('Guerrilla').click());
    useMailPlanes.mockReturnValue({ ...mailPlanesResult(OPEN_PLANES), isError: true });
    await renderPage();
    expect(container.textContent).toContain(zhCN.placeholders.buyRulesFailed);
    expect(button('抽取').disabled).toBe(true);
    useMailPlanes.mockReturnValue({ data: {}, isPending: false, refetch: vi.fn() });
    await renderPage();
    expect(container.textContent).toContain('暂时无法确认');
    expect(container.textContent).not.toContain(zhCN.placeholders.planeClosed);
    expect(button('抽取').disabled).toBe(true);
    expect(purchasePublicCatalog).not.toHaveBeenCalled();
  });

  it('maps public source contract errors to the current locale', () => {
    expect(publicSourceErrorMessage('source credential rejected', zhCN)).toBe(zhCN.placeholders.publicErrCredentialRejected);
    expect(publicSourceErrorMessage('source credential rejected', enUS)).toBe(enUS.placeholders.publicErrCredentialRejected);
    expect(publicSourceErrorMessage('site credential is not configured', zhCN)).toBe(zhCN.placeholders.publicNeedSiteCredential);
  });
});
