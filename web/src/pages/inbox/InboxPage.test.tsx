import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User, UserOnboardingStatus } from '../../api';
import { OnboardingGuide } from '../../components/layout/OnboardingGuide';
import * as openApi from '../../lib/openapiClient';
import { queryKeys } from '../../lib/queryKeys';
import { clearUserSession } from '../../lib/queryClient';
import zhCN from '../../locales/zh-CN';
import { useAppStore } from '../../store';
import { Dashboard } from '../Dashboard';
import { InboxPage } from '../InboxPage';

vi.mock('../../lib/dissolve', () => ({ dissolveElement: vi.fn() }));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const user: User = {
  id: 1, email: 'new@example.test', nickname: 'new', role: 'user', enabled: true,
  daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0,
  public_mailbox_created: 0, public_mailbox_today: 0, private_mailbox_created: 0,
  created_at: '2026-12-13T00:00:00Z'
};

// 与控制台一样，切页就卸载收件箱，不能只检查地址偏好是否还在。
function GuidedInbox() {
  const page = useAppStore((state) => state.page);
  return <>{page === 'inbox' && <InboxPage />}<OnboardingGuide user={user} /></>;
}

const planes = {
  domain_enabled: true, domain_buy_min: 1, domain_buy_max: 20,
  domain_ttl_min_hours: 0, domain_ttl_max_hours: 72
};
const domainQuota = [
  { name: 'mailboxes_total', limit: 0, used: 9, remaining: -1 },
  { name: 'domain_mailbox_daily', limit: 20, used: 0, remaining: 20 },
  { name: 'public_mailbox_daily', limit: 0, used: 0, remaining: -1 }
];
const oldAddress = 'old@example.test';
const items = ['first', 'second', 'third'].map((name, index) => ({
  id: 10 + index,
  email: `${name}@example.test`,
  expires_at: null
}));
const expiresAt = '2030-12-13T09:30:00+08:00';
const timedItems = items.map((item) => ({ ...item, expires_at: expiresAt }));
const message = {
  id: 'second-message', recipient: items[1].email, subject: 'Second inbox subject',
  from_address: 'sender@example.test', created_at: '2026-12-13T00:00:00Z', seen: false
};

function success(data: unknown) {
  return Response.json({ success: true, data });
}

function rejection(error: string) {
  return Response.json({ success: false, error }, { status: 409 });
}

function change(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// TanStack Query 的观察者在下一轮通知组件。
async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('InboxPage mailbox generation', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const post = vi.fn<(path: string, body: unknown) => Promise<Response>>();
  const list = vi.fn<(page: number) => Response>();
  const onboarding = vi.fn<(init: RequestInit) => Response>();
  const emails = vi.fn<(email: string | null) => Response | Promise<Response>>();

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', { setItem: vi.fn(), removeItem: vi.fn(), length: 0 });
    vi.stubGlobal('scrollTo', vi.fn());
    useAppStore.setState({ email: oldAddress, apiKey: '', language: 'zh-CN', page: 'inbox' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    client.setQueryData(queryKeys.me, { installed: true, user });
    client.setQueryData(queryKeys.mailPlanes, planes);
    client.setQueryData(['domains-available', ''], { domains: ['example.test'] });
    vi.spyOn(openApi, 'getAvailableDomains').mockResolvedValue({
      domains: ['example.test'], private_domains: [],
      public_domains: [{ id: 1, domain: 'example.test', mode: 'public', message_count: 0 }]
    });
    client.setQueryData(queryKeys.quotaUsage, domainQuota);
    post.mockReset();
    onboarding.mockReset();
    emails.mockReset().mockImplementation((email) => success({ page: 1, items: email === items[1].email ? [message] : [] }));
    list.mockReset().mockImplementation((page) => success({
      items: [{ id: page, email: page === 1 ? oldAddress : 'older@example.test', message_count: 0 }],
      total: 9, total_pages: 2, page
    }));
    vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
      const url = new URL(path, 'https://example.test');
      if (init.method === 'POST') return post(path, JSON.parse(String(init.body)));
      if (init.method === 'DELETE' && url.pathname === '/api/mailboxes/1') return success({ deleted: true });
      switch (url.pathname) {
        case '/api/mail-planes': return success(planes);
        case '/api/notifications': return success([]);
        case '/api/mailboxes': return list(Number(url.searchParams.get('page')));
        case '/api/mailboxes/stats': return success(null);
        case '/api/quota/usage': return success(domainQuota);
        case '/api/user/onboarding': return onboarding(init);
        case '/api/inbox-stream': return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            init.signal?.addEventListener('abort', () => controller.close());
          }
        }));
        case '/api/emails': return emails(url.searchParams.get('email'));
        case '/api/email/second-message': return success({ ...message, text_content: 'Only in the second mailbox' });
        default: throw new Error(`Unexpected request: ${path}`);
      }
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<QueryClientProvider client={client}><InboxPage /></QueryClientProvider>);
    });
    await settle();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.useRealTimers();
    useAppStore.getState().logout();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function button(selector: string) {
    const element = container.querySelector<HTMLButtonElement>(selector);
    expect(element, selector).not.toBeNull();
    return element!;
  }

  const receipt = () => container.querySelector('.inbox-mailbox-column section[aria-labelledby]');
  const generate = () => button('[data-onboarding-target="create-mailbox"]');
  const numbers = () => container.querySelectorAll<HTMLInputElement>('.inbox-composer input[type="number"]');

  function selectDomain(domain: string) {
    act(() => button('.inbox-domain-trigger').click());
    const option = Array.from(container.querySelectorAll<HTMLButtonElement>('.inbox-domain-option'))
      .find((item) => item.textContent?.includes(domain))!;
    act(() => option.click());
  }

  async function submit(count: number, ttl = 0) {
    change(numbers()[0], String(count));
    change(numbers()[1], String(ttl));
    await act(async () => generate().click());
    await settle();
  }

  it.each([false, true])('keeps the receipt through onboarding refresh and completion (advanced=%s)', async (advanced) => {
    const starting: UserOnboardingStatus = {
      enabled: true, required: true, require_public_domain_for_quota: false, has_ready_public_domain: false,
      has_mailbox: false, has_api_key: false, can_complete: false, next_step: 'mailbox', completed: false, skipped: false
    };
    let progress = { ...starting, has_mailbox: true, can_complete: true, next_step: 'advanced' };
    onboarding.mockImplementation((init) => {
      if (init.method === 'PATCH') progress = { ...progress, required: false, completed: true };
      return success(progress);
    });
    act(() => {
      useAppStore.setState({ email: '' });
      client.setQueryData(queryKeys.mailPlanes, { ...planes, advanced_enabled: advanced });
      client.setQueryData([...queryKeys.userOnboarding, user.id], starting);
      root.render(<QueryClientProvider client={client}><GuidedInbox /></QueryClientProvider>);
    });
    const primary = () => button('.onboarding-guide .btn-primary');
    expect(primary().textContent).toBe(zhCN.onboarding.start);
    await act(async () => primary().click());
    expect(document.documentElement.dataset.onboardingActive).toBe('create-mailbox');
    post.mockResolvedValueOnce(success({ items }));
    await submit(3);
    await settle();
    expect(post).toHaveBeenCalledOnce();
    expect(onboarding).toHaveBeenCalledOnce();
    expect(useAppStore.getState().page).toBe('inbox');
    expect(receipt()?.querySelectorAll('li')).toHaveLength(3);
    expect(document.documentElement.dataset.onboardingActive).toBeUndefined();
    expect(primary().textContent).toBe(zhCN.onboarding.finish);
    expect(container.querySelector('[role="dialog"]')?.textContent?.includes(zhCN.onboarding.nextAdvanced)).toBe(advanced);
    await act(async () => primary().click());
    await settle();
    expect(onboarding).toHaveBeenCalledWith(expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ completed: true }) }));
    expect(container.querySelector('.onboarding-guide')).toBeNull();
    expect(useAppStore.getState().page).toBe('inbox');
    await act(async () => button('.inbox-generation-receipt li:nth-child(2) button').click());
    await settle();
    await act(async () => button('.mail-row-select').click());
    await settle();
    expect(container.querySelector('.inbox-detail-pane')?.textContent).toContain('Only in the second mailbox');
    await act(async () => button('.inbox-mobile-back').click());
    expect(useAppStore.getState().email).toBe(items[1].email);
    expect(receipt()?.querySelectorAll('li')).toHaveLength(3);
    expect(post).toHaveBeenCalledOnce();
  });

  function setNarrow(narrow: boolean) {
    const match = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ ...match(query), matches: narrow }));
  }

  it.each([false, true])('opens a single address, reads the message and returns to the same address (narrow=%s)', async (narrow) => {
    setNarrow(narrow);
    post.mockResolvedValueOnce(success({ email: items[1].email }));
    generate().focus();
    await submit(1);
    expect(container.querySelector('.inbox-message-column:not(.inbox-drilldown-hidden)')).not.toBeNull();
    if (narrow) expect(document.activeElement).toBe(button('.inbox-mobile-stepbar button'));
    await act(async () => button('.mail-row-select').click());
    await settle();
    expect(container.querySelector('.inbox-detail-pane:not(.inbox-drilldown-hidden)')?.textContent).toContain('Only in the second mailbox');
    if (narrow) expect(document.activeElement).toBe(button('.inbox-mobile-back'));
    await act(async () => button(narrow ? '.inbox-mobile-back' : '.mail-row-select').click());
    if (!narrow) expect(container.querySelector('.inbox-detail-pane')?.textContent).not.toContain('Only in the second mailbox');
    expect(container.querySelector('.inbox-message-column:not(.inbox-drilldown-hidden) .inbox-active-mailbox')?.textContent).toBe(items[1].email);
    expect(useAppStore.getState().email).toBe(items[1].email);
    if (narrow) {
      expect(document.activeElement).toBe(button('.mail-row-select'));
      await act(async () => button('.mail-row-select').click());
      expect(container.querySelector('.inbox-detail-pane:not(.inbox-drilldown-hidden)')?.textContent).toContain('Only in the second mailbox');
    }
  });

  it.each([0, 1, 3])('localizes mailbox and message totals of %i', async (total) => {
    const results = items.slice(0, total);
    list.mockImplementationOnce(() => success({ page: 1, items: results, total }));
    emails.mockImplementationOnce(() => success({
      page: 1, items: results.map(({ id }) => ({ ...message, id: String(id) })), total
    }));
    change(container.querySelector<HTMLInputElement>('.inbox-search-input')!, 'test');
    await act(async () => useAppStore.setState({ email: message.recipient }));
    await settle();
    const counts = () => [
      container.querySelector('.inbox-mailbox-list-section .inbox-section-heading > span')?.textContent,
      container.querySelector('.inbox-message-column .inbox-header-count')?.textContent
    ];
    expect(counts()).toEqual([`${total} 个邮箱`, `${total} 封邮件`]);
    act(() => useAppStore.setState({ language: 'en-US' }));
    expect(counts()).toEqual(total === 1 ? ['1 mailbox', '1 message'] : [`${total} mailboxes`, `${total} messages`]);
  });

  it('translates the open message without changing its download URL or selected receipt row', async () => {
    post.mockResolvedValueOnce(success({ items }));
    await submit(3);
    const second = button('.inbox-generation-receipt li:nth-child(2) button');
    await act(async () => second.click());
    await settle();
    await act(async () => button('.mail-row-select').click());
    await settle();
    const download = () => container.querySelector(`.message-download-row a[href="/api/email/${message.id}/raw"]`);
    expect(download()?.textContent).toBe('下载 EML');
    expect(container.querySelector('.mail-detail-panel')?.textContent).toContain(`收件人: ${message.recipient}`);
    act(() => useAppStore.setState({ language: 'en-US' }));
    expect(download()?.textContent).toBe('Download EML');
    expect(container.querySelector('.mail-detail-panel')?.textContent).toContain(`To: ${message.recipient}`);
    expect(second.getAttribute('aria-current')).toBe('true');
    expect(button('.mail-row-select').getAttribute('aria-current')).toBe('true');
  });

  it('lets a narrow reader back out of a failed message to the selected receipt row', async () => {
    setNarrow(true);
    post.mockResolvedValueOnce(success({ items }));
    await submit(3);
    const second = button('.inbox-generation-receipt li:nth-child(2) button');
    await act(async () => second.click());
    await settle();
    vi.mocked(fetch).mockResolvedValueOnce(rejection('Unable to read message'));
    await act(async () => button('.mail-row-select').click());
    await settle();
    expect(container.querySelector('.inbox-detail-pane')?.textContent).toContain(zhCN.common.retry);
    expect(document.activeElement).toBe(button('.inbox-mobile-back'));
    await act(async () => button('.inbox-mobile-back').click());
    expect(document.activeElement).toBe(button('.mail-row-select'));
    await act(async () => button('.inbox-mobile-stepbar button').click());
    expect(document.activeElement).toBe(second);
    expect(useAppStore.getState().email).toBe(items[1].email);
  });

  it('does not offer random generation when only the other address type is available', async () => {
    act(() => client.setQueryData(['domains-available', ''], {
      domains: [], private_domains: [],
      public_domains: [{ domain: 'example.test', mode: 'public', root_ready: false, wildcard_ready: true }]
    }));
    await settle();
    expect(generate().disabled).toBe(true);
    expect(container.textContent).not.toContain(zhCN.inbox.noAvailableDomainHint);
    expect(container.textContent).not.toContain(zhCN.inbox.randomDomain);
    expect(container.textContent).toContain(zhCN.inbox.switchAddressType.replace('{type}', zhCN.inbox.subdomainAddress));
    await act(async () => button('.inbox-address-type button:nth-child(2)').click());
    expect(generate().disabled).toBe(false);
    expect(container.textContent).toContain(zhCN.inbox.randomWildcardDomain);
    expect(post).not.toHaveBeenCalled();
  });

  it('requires an explicit private domain when no public root domain is available', async () => {
    act(() => client.setQueryData(['domains-available', ''], {
      domains: [], public_domains: [], private_domains: [{ domain: 'example.test', mode: 'private', root_ready: true }]
    }));
    await settle();
    expect(generate().disabled).toBe(true);
    expect(button('.inbox-domain-trigger').textContent).toContain(zhCN.inbox.selectPrivateDomain);
    await act(async () => button('.inbox-domain-trigger').click());
    expect(container.textContent).not.toContain(zhCN.inbox.randomDomain);
    await act(async () => button('.inbox-domain-option').click());
    expect(generate().disabled).toBe(false);
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce(success({ email: items[0].email }));
    await submit(1);
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/generate-email', expect.objectContaining({ domain: 'example.test' }));
  });

  it('distinguishes first domain load, failure, retry, empty results and available domains without blocking mail', async () => {
    let fail!: () => void;
    const domains = vi.spyOn(openApi, 'getAvailableDomains')
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('offline')); }))
      .mockResolvedValueOnce({ domains: [], public_domains: [], private_domains: [] })
      .mockResolvedValueOnce({ domains: ['example.test'], public_domains: [{ id: 1, domain: 'example.test', mode: 'public', message_count: 0 }], private_domains: [] });
    const key = { queryKey: ['domains-available', ''] };
    act(() => {
      useAppStore.setState({ email: items[1].email });
      void client.resetQueries(key);
    });
    await settle();
    expect(generate().disabled).toBe(true);
    expect(container.textContent).not.toContain(zhCN.inbox.noAvailableDomainHint);
    expect(container.textContent).toContain('正在加载可用域名');
    await act(async () => fail());
    await settle();
    expect(container.textContent).not.toContain(zhCN.inbox.noAvailableDomainHint);
    expect(container.textContent).toContain('域名加载失败');
    expect(generate().disabled).toBe(true);
    await act(async () => button('.mail-row-select').click());
    await settle();
    expect(container.querySelector('.inbox-detail-pane')?.textContent).toContain('Only in the second mailbox');
    const before = emails.mock.calls.length;
    await act(async () => button('.inbox-composer [role="alert"] button').click());
    await settle();
    expect(domains).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(zhCN.inbox.noAvailableDomainHint);
    expect(generate().disabled).toBe(true);
    await act(async () => client.invalidateQueries(key));
    await settle();
    expect(generate().disabled).toBe(false);
    expect(container.textContent).not.toContain(zhCN.inbox.noAvailableDomainHint);
    expect(useAppStore.getState().email).toBe(items[1].email);
    expect(emails.mock.calls).toHaveLength(before);
    expect(post).not.toHaveBeenCalled();
  });

  it('automatically rechecks an expired empty domain list without replaying creation', async () => {
    let finish!: () => void;
    const domains = vi.mocked(openApi.getAvailableDomains).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({
        domains: ['example.test'], public_domains: [{ id: 1, domain: 'example.test', mode: 'public', message_count: 0 }], private_domains: []
      });
    }));
    change(numbers()[0], '3');
    act(() => client.setQueryData(['domains-available', ''], { domains: [] }, { updatedAt: Date.now() - 20_000 }));
    await settle();
    expect(domains).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(zhCN.placeholders.buyLoading);
    expect(container.textContent).not.toContain(zhCN.inbox.noAvailableDomainHint);
    expect(generate().disabled).toBe(true);
    act(() => generate().click());
    await act(async () => finish());
    await settle();
    expect(numbers()[0].value).toBe('3');
    expect(generate().disabled).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('renews session conditions over 65 seconds without changing the draft or speeding up mailbox reads', async () => {
    await act(async () => root.render(null));
    vi.useFakeTimers();
    await act(async () => root.render(<QueryClientProvider client={client}><InboxPage /></QueryClientProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(5));
    vi.mocked(fetch).mockClear();
    list.mockClear();
    emails.mockClear();
    const prefix = container.querySelector<HTMLInputElement>('.inbox-composer input')!;
    change(prefix, 'kept');
    change(numbers()[0], '3');
    change(numbers()[1], '6');
    selectDomain('example.test');
    prefix.focus();
    for (let tick = 1; tick <= 13; tick++) {
      await act(async () => vi.advanceTimersByTimeAsync(5_020));
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(openApi.getAvailableDomains).toHaveBeenCalledTimes(Math.floor(tick / 2));
      expect(generate().disabled).toBe(false);
      expect(document.activeElement).toBe(prefix);
    }
    const requests = vi.mocked(fetch).mock.calls.map(([path]) => path);
    expect(requests.filter((path) => path === '/api/mail-planes')).toHaveLength(2);
    expect(requests.filter((path) => path === '/api/quota/usage')).toHaveLength(4);
    expect(list).toHaveBeenCalledTimes(2);
    expect(emails).toHaveBeenCalledTimes(2);
    expect(prefix.value).toBe('kept');
    expect(numbers()[0].value).toBe('3');
    expect(numbers()[1].value).toBe('6');
    expect(button('.inbox-domain-trigger').textContent).toContain('example.test');
    expect(post).not.toHaveBeenCalled();
  });

  it('requires a deliberate new selection when a chosen domain disappears on renewal', async () => {
    selectDomain('example.test');
    vi.mocked(openApi.getAvailableDomains).mockResolvedValueOnce({
      domains: ['next.test'], public_domains: [{ id: 2, domain: 'next.test', mode: 'public', message_count: 0 }], private_domains: []
    });
    act(() => client.setQueryData(queryKeys.domains.availableFor(), { domains: ['example.test'] }, { updatedAt: Date.now() - 20_000 }));
    await settle();
    await settle();
    expect(button('.inbox-domain-trigger').textContent).toContain('example.test');
    expect(container.textContent).toContain('请重新选择域名');
    expect(generate().disabled).toBe(true);
    act(() => generate().click());
    selectDomain('next.test');
    expect(generate().disabled).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('invalidates only the submitted key and the session pool without adding a metered read', async () => {
    const apiKey = 'explicit';
    const active = queryKeys.domains.availableFor(apiKey);
    const other = queryKeys.domains.availableFor('ignored');
    client.setQueryData(active, { domains: ['example.test'] });
    client.setQueryData(other, { domains: ['other.test'] });
    await act(async () => useAppStore.setState({ apiKey }));
    await settle();
    post.mockResolvedValueOnce(success({ email: items[0].email }));
    await submit(1);
    expect(post).toHaveBeenCalledOnce();
    expect(openApi.getAvailableDomains).not.toHaveBeenCalled();
    expect(client.getQueryState(queryKeys.domains.availableFor())?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    expect(client.getQueryState(active)?.isInvalidated).toBe(true);
    expect(generate().disabled).toBe(true);
    expect(container.textContent).toContain(zhCN.placeholders.buyStale);
  });

  it('never auto-renews metered domain reads or silently replaces them with session reads', async () => {
    const apiKey = 'explicit';
    const key = queryKeys.domains.availableFor(apiKey);
    client.setQueryData(key, { domains: ['example.test'] });
    act(() => useAppStore.setState({ apiKey }));
    await settle();
    act(() => client.setQueryData(key, { domains: ['example.test'] }, { updatedAt: Date.now() - 20_000 }));
    await settle();
    expect(openApi.getAvailableDomains).not.toHaveBeenCalled();
    act(() => client.setQueryData(queryKeys.mailPlanes, { ...planes, domain_enabled: false }));
    await settle();
    act(() => client.setQueryData(queryKeys.mailPlanes, planes));
    await settle();
    expect(openApi.getAvailableDomains).not.toHaveBeenCalled();
    expect(container.textContent).toContain(zhCN.placeholders.buyStale);
    expect(generate().disabled).toBe(true);
    await act(async () => button('.inbox-composer button.ui-button-secondary').click());
    await settle();
    expect(openApi.getAvailableDomains).toHaveBeenCalledExactlyOnceWith({ apiKey });
    expect(generate().disabled).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    {}, { public_domains: [{ mode: 'public' }] }, { domains: [null] },
    { domains: ['example.test'], public_domains: null, private_domains: null },
    { public_domains: [{ domain: 'example.test', mode: 'private' }], private_domains: [] },
    { public_domains: [{ domain: 'example.test', mode: 'public', capabilities: [null] }], private_domains: [] },
    { public_domains: [{ domain: 'example.test', mode: 'public' }], private_domains: [], public_unavailable_reason: 'blocked' }
  ])('keeps the selected receipt through incomplete domains %j and a successful retry', async (data) => {
    post.mockResolvedValueOnce(success({ items }));
    await submit(3);
    await act(async () => button('.inbox-generation-receipt li:nth-child(2) button').click());
    await settle();
    await act(async () => button('.inbox-mobile-stepbar button').click());
    const domains = vi.mocked(openApi.getAvailableDomains).mockClear();
    act(() => client.setQueryData(queryKeys.domains.availableFor(), data, { updatedAt: Date.now() - 20_000 }));
    await settle();
    expect(domains).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(zhCN.inbox.noAvailableDomainHint);
    expect(generate().disabled).toBe(true);
    await act(async () => button('.inbox-composer [role="alert"] button').click());
    await settle();
    expect(domains).toHaveBeenCalledOnce();
    expect(generate().disabled).toBe(false);
    expect(receipt()?.querySelector('[aria-current="true"]')?.textContent).toContain(items[1].email);
    expect(useAppStore.getState().email).toBe(items[1].email);
    expect(post).toHaveBeenCalledOnce();
  });

  async function sendMailEvents(...ids: string[]) {
    await act(async () => {
      for (const id of ids) {
        const event = { ...message, id, from: message.from_address };
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      }
    });
  }

  it('refreshes an idle inbox only for a message not already displayed', async () => {
    await act(async () => useAppStore.setState({ email: message.recipient }));
    await settle();
    emails.mockClear();
    await sendMailEvents(message.id);
    expect(emails).not.toHaveBeenCalled();
    await sendMailEvents('new-message');
    await settle();
    expect(emails).toHaveBeenCalledExactlyOnceWith(message.recipient);
  });

  it('refreshes on a new event after the initial list request has already failed', async () => {
    emails.mockClear().mockReturnValueOnce(rejection('read failed'));
    await act(async () => useAppStore.setState({ email: message.recipient }));
    await settle();
    expect(container.querySelector('.inbox-message-column')?.textContent).toContain('read failed');
    await sendMailEvents(message.id);
    await settle();
    expect(emails).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.mail-row-select')?.textContent).toContain(message.subject);
  });

  async function overlapMailRead(cached: boolean, ...ids: string[]) {
    const queryKey = ['emails', message.recipient, 1, ''];
    if (cached) client.setQueryData(queryKey, { page: 1, items: [] }, { updatedAt: 1 });
    let respond!: (value: Response) => void;
    emails.mockClear().mockReturnValueOnce(new Promise((resolve) => { respond = resolve; }));
    await act(async () => useAppStore.setState({ email: message.recipient }));
    const query = client.getQueryCache().find({ queryKey })!;
    const pending = query.promise;
    await sendMailEvents(...ids);
    expect(toast.info).toHaveBeenCalledTimes(ids.length);
    expect.soft(query.promise).toBe(pending);
    expect(emails).toHaveBeenCalledOnce();
    return respond;
  }

  it.each([false, true])('reads once more after overlapping mail events miss the in-flight page (cached=%s)', async (cached) => {
    const respond = await overlapMailRead(cached, message.id, 'other', message.id);
    await act(async () => respond(success({ page: 1, items: cached ? [message] : [] })));
    await settle();
    expect(emails).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.mail-row-select')?.textContent).toContain(message.subject);
  });

  it.each(['included', 'error', 'switch', 'unmount'])('skips the follow-up mail read after %s', async (result) => {
    const respond = await overlapMailRead(result === 'error', message.id);
    if (result === 'switch') await act(async () => useAppStore.setState({ email: oldAddress }));
    if (result === 'unmount') act(() => root.render(null));
    await act(async () => respond(result === 'error' ? rejection('read failed') : success({
      page: 1, items: result === 'included' ? [message] : []
    })));
    await settle();
    expect(emails.mock.calls.filter(([email]) => email === message.recipient)).toHaveLength(1);
  });

  it('keeps waiting instructions on background checks and replaces them on mail read failure', async () => {
    const column = () => container.querySelector('.inbox-message-column');
    const refresh = () => button(`.inbox-message-column button[title="${zhCN.common.refresh}"]`);
    let respond!: (value: Response) => void;
    emails.mockReturnValueOnce(new Promise((resolve) => { respond = resolve; }));
    expect(column()?.textContent).toContain('复制邮箱地址');
    await act(async () => refresh().click());
    await settle();
    expect(column()?.textContent).toContain('复制邮箱地址');
    expect(column()?.querySelector('.mail-list-skeleton')).toBeNull();
    await act(async () => respond(rejection('Unable to read messages')));
    await settle();
    expect(column()?.textContent).not.toContain('复制邮箱地址');
    expect(column()?.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => button('.inbox-message-column [role="alert"] button').click());
    await settle();
    expect(column()?.textContent).toContain('复制邮箱地址');
    expect(post).not.toHaveBeenCalled();
  });

  it('does not offer creation on a closed domain plane', async () => {
    act(() => client.setQueryData(queryKeys.mailPlanes, { domain_enabled: false }));
    await settle();
    expect(container.textContent).toContain(zhCN.placeholders.planeClosed);
    expect(container.querySelector('.inbox-composer')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('does not let a late dashboard read from before generation mark the old count fresh again', async () => {
    const stats = { domains: 0, public_domains: 0, api_keys: 0, mailboxes: 2, messages: 2, api_calls_today: 0, held_domain_mailboxes: 4 };
    let resolveOld!: (result: typeof stats) => void;
    const getStats = vi.spyOn(openApi, 'getStats')
      .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ ...stats, held_domain_mailboxes: 5 });
    client.setQueryData(['stats-timeseries'], {});
    client.setQueryData(queryKeys.plans, { plans: [] });
    const dashboard = <QueryClientProvider client={client}><Dashboard user={user} /></QueryClientProvider>;
    await act(async () => root.render(dashboard));
    await act(async () => root.render(<QueryClientProvider client={client}><InboxPage /></QueryClientProvider>));
    post.mockResolvedValueOnce(success({ email: items[0].email }));
    await submit(1);
    expect(post).toHaveBeenCalledOnce();
    await act(async () => resolveOld(stats));
    await act(async () => root.render(dashboard));
    await settle();
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(['stats'])).toMatchObject({ held_domain_mailboxes: 5 });
  });

  it.each(['single', 'batch', 'unconfirmed', 'delete'])('rechecks the personal dashboard on immediate return after %s', async (action) => {
    const stats = { domains: 0, public_domains: 0, api_keys: 0, mailboxes: 2, messages: 2, api_calls_today: 0, held_domain_mailboxes: 4 };
    client.setQueryData(['stats'], stats);
    client.setQueryData(['domains-available', 'ignored'], { domains: ['other.test'] });
    client.setQueryData(['stats-timeseries'], {});
    client.setQueryData(queryKeys.plans, { plans: [] });
    const refreshed = { ...stats, held_domain_mailboxes: action === 'delete' ? 3 : 5 };
    const getStats = vi.spyOn(openApi, 'getStats').mockResolvedValue(refreshed);
    const domains = vi.mocked(openApi.getAvailableDomains).mockResolvedValueOnce({ domains: [], public_domains: [], private_domains: [] });
    if (action === 'delete') {
      await act(async () => button('.mailbox-delete-btn').click());
      await act(async () => button('.mailbox-delete-btn').click());
      await settle();
    } else {
      post.mockResolvedValueOnce(success(action === 'single' ? { email: items[0].email } : { items: action === 'batch' ? items : [] }));
      await submit(action === 'single' ? 1 : 3);
    }
    expect(client.getQueryState(['stats'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['domains-available', 'ignored'])?.isInvalidated).toBe(false);
    expect(getStats).not.toHaveBeenCalled();
    await act(async () => root.render(<QueryClientProvider client={client}><Dashboard user={user} /></QueryClientProvider>));
    await settle();
    expect(getStats).toHaveBeenCalledOnce();
    expect(client.getQueryData(['stats'])).toEqual(refreshed);
    expect(domains).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(zhCN.dashboard.publicDomainsHint);
    expect(post).toHaveBeenCalledTimes(action === 'delete' ? 0 : 1);
  });

  it.each([false, true])('keeps the legacy single mailbox flow (reuse=%s)', async (reuse) => {
    post.mockResolvedValueOnce(success({ email: items[0].email, domain_id: 1, reuse }));
    await submit(1);
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/generate-email', {
      prefix: '', domain: '', address_type: 'root', subdomain: ''
    });
    expect(useAppStore.getState().email).toBe(items[0].email);
    expect(toast.success).toHaveBeenCalledWith(reuse ? zhCN.inbox.emailReuse : zhCN.toast.emailGenerated);
    expect(receipt()).toBeNull();
  });

  it('keeps one expiring mailbox on the catalog path without a batch receipt', async () => {
    post.mockResolvedValueOnce(success({ items: [timedItems[0]] }));
    await submit(1, 6);
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/domain-catalog/purchase', expect.objectContaining({ count: 1, ttl_hours: 6 }));
    expect(useAppStore.getState().email).toBe(items[0].email);
    expect(container.querySelector('.inbox-message-column:not(.inbox-drilldown-hidden)')?.textContent).toContain(zhCN.inbox.waitingForMail);
    expect(toast.success).toHaveBeenCalledWith(zhCN.toast.emailGenerated);
    expect(receipt()).toBeNull();
  });

  it('delivers only the three returned addresses, opens mail in the second and dismisses without deleting', async () => {
    await act(async () => button(`button[title="${zhCN.dashboard.next}"]`).click());
    await settle();
    expect(container.textContent).toContain('older@example.test');
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    post.mockResolvedValueOnce(success({ items: timedItems }));
    await submit(3, 6);
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/domain-catalog/purchase', expect.objectContaining({ count: 3, ttl_hours: 6 }));
    expect(useAppStore.getState().email).toBe(items[0].email);
    const panel = receipt();
    expect(panel?.textContent).toContain('本次生成了 3 个邮箱');
    expect(panel?.textContent).not.toContain(oldAddress);
    expect(panel?.textContent).not.toContain('older@example.test');
    const choices = Array.from(panel!.querySelectorAll<HTMLButtonElement>('li button'));
    expect(choices).toHaveLength(3);
    choices.forEach((choice, index) => {
      expect(choice.textContent).toContain(items[index].email);
      expect(choice.querySelector('time')?.dateTime).toBe(expiresAt);
    });
    expect(choices[0].getAttribute('aria-current')).toBe('true');
    expect(localStorage.setItem).toHaveBeenCalledExactlyOnceWith('jovemail.email', items[0].email);
    expect(list).toHaveBeenLastCalledWith(1);
    for (const key of [['mailboxes'], ['mailbox-stats'], queryKeys.userOnboarding]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: key });
    }
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.quotaUsage, refetchType: 'active' }), { cancelRefetch: false });
    choices[1].focus();
    expect(document.activeElement).toBe(choices[1]);
    await act(async () => choices[1].click());
    await settle();
    expect(useAppStore.getState().email).toBe(items[1].email);
    expect(choices[1].getAttribute('aria-current')).toBe('true');
    expect(container.querySelector('.inbox-message-column.inbox-drilldown-hidden')).toBeNull();
    expect(button('.mail-row-select').textContent).toContain(message.subject);
    await act(async () => button('.mail-row-select').click());
    await settle();
    expect(container.querySelector('.inbox-detail-pane')?.textContent).toContain('Only in the second mailbox');
    await act(async () => button('.inbox-mobile-back').click());
    await act(async () => button('.inbox-mobile-stepbar button').click());
    expect(container.querySelector('.inbox-mailbox-column.inbox-drilldown-hidden')).toBeNull();
    await act(async () => button(`section[aria-labelledby] button[aria-label="${zhCN.common.close}"]`).click());
    expect(receipt()).toBeNull();
    expect(document.activeElement).toBe(generate());
    expect(useAppStore.getState().email).toBe(items[1].email);
    expect(container.querySelector('.inbox-mailbox-list')?.textContent).toContain(oldAddress);
    expect(fetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'DELETE' }));
  });

  it.each([
    ['empty', () => success({ items: [] })],
    ['short', () => success({ items: items.slice(0, 2) })],
    ['extra', () => success({ items: [...items, { id: 15, email: 'extra@example.test' }] })],
    ['duplicate address', () => success({ items: [items[0], items[1], { ...items[2], email: items[0].email.toUpperCase() }] })],
    ['duplicate id', () => success({ items: [items[0], items[1], { ...items[2], id: items[0].id }] })],
    ['invalid address', () => success({ items: [items[0], items[1], { ...items[2], email: 'not-an-address' }] })],
    ['missing data', () => success(null)],
    ['truncated JSON', () => new Response('{"success":true,"data":')],
    ['connection interrupted', () => { throw new TypeError('disconnected'); }],
    ['gateway error', () => new Response('', { status: 502 })]
  ] as const)('does not claim success or replay a write for %s', async (_kind, response) => {
    post.mockImplementationOnce(async () => response());
    await submit(3);
    expect(post).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalledWith(zhCN.toast.emailGenerated);
    expect(useAppStore.getState().email).toBe(oldAddress);
    expect(receipt()?.textContent).toContain('请先核对邮箱列表');
    expect(receipt()?.querySelector('li')).toBeNull();
    const before = list.mock.calls.length;
    await act(async () => button('section[aria-labelledby] .ui-button').click());
    await settle();
    expect(list.mock.calls.length).toBeGreaterThan(before);
    expect(document.activeElement).toBe(container.querySelector('.inbox-search-input'));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['count is outside the allowed range', 'ttl is outside the allowed range', 'domain plane is disabled'])('does not resubmit a rejected batch: %s', async (error) => {
    const prefix = container.querySelector<HTMLInputElement>('.inbox-composer input')!;
    change(prefix, 'reserved');
    post.mockResolvedValueOnce(rejection(error));
    await submit(3);
    expect(prefix.value).toBe('reserved');
    expect(post).toHaveBeenCalledTimes(1);
    expect(generate().disabled).toBe(false);
    expect(toast.error).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
    expect(receipt()).toBeNull();
  });

  it('uses the submitted count and TTL, blocks double clicks, and clears the receipt when the user changes', async () => {
    let deliver!: (response: Response) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    change(numbers()[0], '3');
    await act(async () => { generate().click(); generate().click(); });
    expect(generate().disabled).toBe(true);
    change(numbers()[0], '1');
    change(numbers()[1], '4');
    act(() => useAppStore.setState({ language: 'en-US' }));
    await act(async () => deliver(success({ items })));
    await settle();
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/domain-catalog/purchase', expect.objectContaining({ count: 3, ttl_hours: 0 }));
    expect(receipt()?.textContent).toContain('Created 3 mailboxes');
    expect(receipt()?.textContent).toContain('No expiry');
    act(() => client.setQueryData(queryKeys.me, { installed: true, user: { id: 2 } }));
    await settle();
    expect(receipt()).toBeNull();
    act(() => client.setQueryData(queryKeys.me, { installed: true, user: { id: 1 } }));
    await settle();
    expect(receipt()).toBeNull();
  });

  it.each(['confirmed', 'unconfirmed'])('shows a late %s receipt in the visible mobile pane', async (result) => {
    setNarrow(true);
    let deliver!: (response: Response) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    await submit(3);
    await act(async () => button('.inbox-mailbox-list .mailbox-row-main').click());
    expect(container.querySelector('.inbox-mailbox-column.inbox-drilldown-hidden')).not.toBeNull();
    await act(async () => deliver(success({ items: result === 'confirmed' ? items : [] })));
    await settle();
    expect(receipt()).not.toBeNull();
    expect(receipt()?.closest('.inbox-mailbox-column:not(.inbox-drilldown-hidden)')).not.toBeNull();
    expect(receipt()?.contains(document.activeElement)).toBe(true);
    expect(useAppStore.getState().email).toBe(result === 'confirmed' ? items[0].email : oldAddress);
  });

  it.each(['open', 'closed'])('clears the selected address and message on user change with the receipt %s', async (state) => {
    post.mockResolvedValueOnce(success({ items }));
    await submit(3);
    await act(async () => button('section[aria-labelledby] li:nth-child(2) button').click());
    await settle();
    if (state === 'closed') {
      await act(async () => button(`section[aria-labelledby] button[aria-label="${zhCN.common.close}"]`).click());
      expect(receipt()).toBeNull();
      expect(useAppStore.getState().email).toBe(items[1].email);
    }
    await act(async () => button('.mail-row-select').click());
    await settle();
    expect(container.textContent).toContain('Only in the second mailbox');
    act(() => client.setQueryData(queryKeys.me, { installed: true, user: { id: 2 } }));
    await settle();
    expect(receipt()).toBeNull();
    expect(container.textContent).not.toContain(items[1].email);
    expect(container.textContent).not.toContain('Only in the second mailbox');
    expect(container.querySelector('.inbox-mailbox-column:not(.inbox-drilldown-hidden)')).not.toBeNull();
  });

  it('returns focus to the form when the disabled trigger and empty list cannot take focus', async () => {
    list.mockImplementation(() => success({ items: [], total: 0, total_pages: 1, page: 1 }));
    post.mockResolvedValueOnce(success({ items: [] }));
    await submit(3);
    change(numbers()[0], '0');
    expect(generate().disabled).toBe(true);
    const close = button(`section[aria-labelledby] button[aria-label="${zhCN.common.close}"]`);
    close.focus();
    await act(async () => close.click());
    expect(receipt()).toBeNull();
    expect(container.querySelector('.inbox-search-input')).toBeNull();
    expect(container.querySelector('.inbox-composer')?.contains(document.activeElement)).toBe(true);
  });

  it('drops the previous batch as soon as a new request starts and never restores it on rejection', async () => {
    post.mockResolvedValueOnce(success({ items }));
    await submit(3);
    expect(receipt()?.textContent).toContain(items[2].email);
    let deliver!: (response: Response) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    await submit(2);
    expect(receipt()).toBeNull();
    await act(async () => deliver(rejection('email address already in use; change the prefix or generate a random address')));
    await settle();
    expect(receipt()).toBeNull();
    expect(post).toHaveBeenCalledTimes(2);
    expect(toast.error).toHaveBeenCalledWith(zhCN.inbox.addressInUse);
    expect(generate().disabled).toBe(false);
  });

  it('applies the public domain cap to public targets only and flags a mixed random wildcard pool', async () => {
    act(() => {
      client.setQueryData(queryKeys.mailPlanes, { ...planes, domain_buy_min: 3 });
      client.setQueryData(['domains-available', ''], {
        public_domains: [{ domain: 'example.test', mode: 'public', root_ready: true, wildcard_ready: true }],
        private_domains: [{ domain: 'private.test', mode: 'private', root_ready: true, wildcard_ready: true }]
      });
      client.setQueryData(queryKeys.quotaUsage, [
        domainQuota[0], { name: 'domain_mailbox_daily', limit: 8, used: 3, remaining: 5 },
        { name: 'public_mailbox_daily', limit: 2, used: 0, remaining: 2 },
        { name: 'public_box_daily', limit: 1, used: 1, remaining: 0 }
      ]);
    });
    await settle();
    expect(generate().disabled).toBe(true);
    expect(container.textContent).toContain('公开域今日额度不足');
    expect(numbers()[0].max).toBe('');
    expect(numbers()[0].value).toBe('3');
    act(() => button('.inbox-address-type button:nth-child(2)').click());
    expect(container.textContent).toContain('随机子域');
    expect(container.textContent).toContain('以实际选中的域名为准');
    expect(container.textContent).not.toContain('本次可申请 3–5');
    selectDomain('example.test');
    expect(generate().disabled).toBe(true);
    selectDomain('private.test');
    expect(generate().disabled).toBe(false);
    expect(container.textContent).toContain('本次可申请 3–5');
    expect(container.textContent).not.toContain('公开域今日额度不足');
    expect(post).not.toHaveBeenCalled();
  });

  it('uses the domain mode for a public domain the owner kept in the private list', async () => {
    act(() => {
      client.setQueryData(['domains-available', ''], {
        public_domains: [], private_domains: [{ domain: 'kept.test', mode: 'public', root_ready: true }]
      });
      client.setQueryData(queryKeys.quotaUsage, [
        ...domainQuota.slice(0, 2), { name: 'public_mailbox_daily', limit: 2, used: 2, remaining: 0 }
      ]);
    });
    await settle();
    act(() => button('.inbox-domain-trigger').click());
    act(() => button('.inbox-domain-option').click());
    expect(generate().disabled).toBe(true);
    expect(container.textContent).toContain('公开域今日额度不足');
    expect(post).not.toHaveBeenCalled();
  });

  it('blocks incomplete or failed usage snapshots and retries the read without replaying a purchase', async () => {
    change(numbers()[0], '3');
    act(() => client.setQueryData(queryKeys.quotaUsage, domainQuota.slice(0, 2)));
    await settle();
    expect(generate().disabled).toBe(true);
    expect(container.textContent).toContain('暂时无法确认');
    vi.mocked(fetch).mockClear().mockRejectedValueOnce(new Error('offline'));
    const retry = () => button('.inbox-composer button.ui-button-secondary');
    await act(async () => retry().click());
    await settle();
    expect(container.textContent).toContain('额度加载失败');
    expect(container.textContent).toContain(oldAddress);
    expect(generate().disabled).toBe(true);
    await act(async () => retry().click());
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls.every(([path]) => path === '/api/quota/usage')).toBe(true);
    expect(generate().disabled).toBe(false);
    expect(numbers()[0].value).toBe('3');
    expect(post).not.toHaveBeenCalled();
  });

  it('requires actual domain purchase and lifetime rules without blocking existing mail', async () => {
    act(() => client.setQueryData(queryKeys.mailPlanes, { domain_enabled: true }));
    await settle();
    expect(generate().disabled).toBe(true);
    expect(container.textContent).toContain('暂时无法确认');
    expect(container.textContent).toContain(oldAddress);
    vi.mocked(fetch).mockClear().mockResolvedValueOnce(success({ ...planes, domain_ttl_min_hours: 2 }));
    await act(async () => button('.inbox-composer button.ui-button-secondary').click());
    await settle();
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('/api/mail-planes');
    expect(numbers()[1].value).toBe('2');
    expect(generate().disabled).toBe(false);
    change(numbers()[1], '0');
    expect(generate().disabled).toBe(true);
    expect(container.textContent).toContain(zhCN.inbox.generationTtlInvalid);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not shrink a requested batch when the available quota falls', async () => {
    change(numbers()[0], '3');
    act(() => client.setQueryData(queryKeys.quotaUsage, [
      { name: 'mailboxes_total', limit: 10, used: 8, remaining: 2 }, ...domainQuota.slice(1)
    ]));
    await settle();
    expect(generate().disabled).toBe(true);
    expect(container.textContent).toContain(zhCN.inbox.generationCountInvalid);
    expect(numbers()[0].value).toBe('3');
    change(numbers()[0], '4');
    expect(numbers()[0].value).toBe('4');
    act(() => generate().click());
    expect(post).not.toHaveBeenCalled();
  });

  it('only falls back to a random prefix on a confirmed legacy address collision', async () => {
    vi.useFakeTimers();
    try {
      change(container.querySelector<HTMLInputElement>('.inbox-composer input')!, 'busy');
      post.mockResolvedValueOnce(rejection('邮箱地址已被占用，请更换前缀或先随机生成'));
      post.mockResolvedValueOnce(success({ email: items[0].email }));
      await act(async () => generate().click());
      change(numbers()[0], '3');
      await act(async () => vi.advanceTimersByTimeAsync(550));
      expect(post).toHaveBeenCalledTimes(2);
      expect(post).toHaveBeenNthCalledWith(1, '/api/generate-email', expect.objectContaining({ prefix: 'busy' }));
      expect(post).toHaveBeenNthCalledWith(2, '/api/generate-email', expect.objectContaining({ prefix: '' }));
      expect(useAppStore.getState().email).toBe(items[0].email);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restore a confirmed receipt after logout and login as the same user', async () => {
    post.mockResolvedValueOnce(success({ items }));
    await submit(3);
    expect(receipt()?.textContent).toContain(items[2].email);
    act(() => {
      clearUserSession(client);
      client.setQueryData(queryKeys.me, { installed: true, user: { id: 1 } });
    });
    await settle();
    expect(receipt()).toBeNull();
    expect(useAppStore.getState().email).toBe('');
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });

  it('keeps the new user’s receipt if the previous response arrives last', async () => {
    let deliver!: (response: Response) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    await submit(3);
    act(() => client.setQueryData(queryKeys.me, { installed: true, user: { id: 2 } }));
    await settle();
    const next = items.slice(0, 2).map((item) => ({ ...item, email: `new-${item.email}` }));
    post.mockResolvedValueOnce(success({ items: next }));
    await submit(2);
    await act(async () => deliver(success({ items })));
    await settle();
    expect(post).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().email).toBe(next[0].email);
    expect(receipt()?.textContent).toContain(next[1].email);
    expect(receipt()?.textContent).not.toContain(items[2].email);
  });

  it.each(['logout', 'switch user', 'leave page', 'navigate away'])('ignores late responses after %s', async (action) => {
    let deliver!: (response: Response) => void;
    post.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    await submit(3);
    act(() => {
      if (action === 'logout') clearUserSession(client);
      if (action === 'switch user') client.setQueryData(queryKeys.me, { installed: true, user: { id: 2 } });
      if (action === 'leave page') root.render(null);
      if (action === 'navigate away') useAppStore.setState({ page: 'dashboard' });
    });
    const expectedEmail = action === 'logout' || action === 'switch user' ? '' : oldAddress;
    expect(useAppStore.getState().email).toBe(expectedEmail);
    await act(async () => deliver(success({ items })));
    await settle();
    expect(useAppStore.getState().email).toBe(expectedEmail);
    expect(receipt()).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
