import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../api';
import * as openApi from '../lib/openapiClient';
import { clearUserSession } from '../lib/queryClient';
import { queryKeys } from '../lib/queryKeys';
import zhCN from '../locales/zh-CN';
import { useAppStore } from '../store';
import { Dashboard } from './Dashboard';

vi.mock('../hooks/useCountUp', () => ({ useCountUp: (value: number) => value }));

const user: User = {
  id: 12, role: 'user', nickname: 'reader', email: 'reader@example.test', enabled: true,
  daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0, public_mailbox_created: 0,
  public_mailbox_today: 0, private_mailbox_created: 0, created_at: '2026-01-01T00:00:00Z'
};
const stats = { domains: 0, public_domains: 0, api_keys: 0, mailboxes: 2, messages: 8, api_calls_today: 9, held_domain_mailboxes: 4 };
const domain = { id: 1, domain: 'shared.test', mode: 'public', message_count: 0, root_ready: true };
const available = { domains: ['shared.test'], public_domains: [domain], private_domains: [] };
const sessionDomains = ['domains-available', ''];

describe('Dashboard workspace resources', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLElement;
  const card = (label: string) => container.querySelector<HTMLElement>(`.metric[aria-label="${label}"]`)!;
  const value = (label: string) => card(label).querySelector('.metric-value')!.textContent;
  const held = zhCN.dashboard.mailboxesTotal;
  const pool = zhCN.dashboard.publicMailboxes;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN', apiKey: 'ignored' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['dashboard-recent-emails', 5], { items: [], page: 1, per_page: 5, total: 0, total_pages: 1 });
    client.setQueryData(['stats-timeseries'], {});
    client.setQueryData(['notifications-dashboard'], []);
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true
    });
    client.setQueryData(queryKeys.plans, { plans: [] });
    client.setQueryData(queryKeys.quotaUsage, [
      { name: 'mailboxes_total', used: 5, limit: 20, remaining: 15 },
      { name: 'domain_mailbox_daily', used: 3, limit: 11, remaining: 8 }
    ]);
    vi.spyOn(openApi, 'getStats').mockResolvedValue(stats);
    vi.spyOn(openApi, 'getAvailableDomains').mockResolvedValue(available);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    useAppStore.setState({ apiKey: '' });
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(actor = user) {
    await act(async () => root.render(<QueryClientProvider client={client}><Dashboard user={actor} /></QueryClientProvider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it('shows the effective tier and ignores an expired assignment for permanent grants', async () => {
    await render({ ...user, plan_id: 2, plan_name: 'Old assignment', plan_expires_at: '2020-01-01T00:00:00Z',
      effective_plan_id: 3, effective_plan_name: 'Reward tier' });
    expect(container.textContent).toContain('Reward tier');
    expect(container.textContent).not.toContain('Old assignment');
    expect(container.querySelector('.dashboard-welcome-expiry')).toBeNull();
  });

  it.each(['user', 'admin'] as const)('separates own holdings, accessible public domains and quota use (%s)', async (role) => {
    client.setQueryData(['domains-available', 'ignored'], { domains: [] });
    await render({ ...user, role });
    expect(value(held)).toBe('4');
    expect(value(pool)).toBe('1');
    expect(held).toBe('当前持有的域名邮箱');
    expect(pool).toBe('我可用的公开域');
    expect(container.textContent).toContain('域名邮箱配额占用');
    expect(container.querySelector('.quota-badge-value')?.textContent).toBe('5/20');
    expect(container.textContent).toContain('3/11');
    expect(openApi.getAvailableDomains).toHaveBeenCalledOnce();
    expect(vi.mocked(openApi.getAvailableDomains).mock.calls[0][0]?.apiKey).toBeFalsy();
    expect(client.getQueryData(sessionDomains)).toEqual(available);
    await act(async () => useAppStore.setState({ language: 'en-US' }));
    expect(container.textContent).toContain('Domain mailbox quota used');
    expect(openApi.getAvailableDomains).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'legacy', data: { domains: ['Shared.test.', 'shared.test'] }, count: '1', hint: '' },
    { name: 'empty', data: { public_domains: [], private_domains: [] }, count: '0', hint: '不能随机' },
    { name: 'private and owner-reserved only', data: { public_domains: [], private_domains: [domain, { ...domain, mode: 'private' }] }, count: '0', hint: '不能随机' },
    { name: 'wildcard only', data: { domains: [], public_domains: [{ ...domain, root_ready: false, wildcard_ready: true }, { ...domain, domain: '*.SHARED.test.' }] }, count: '1', hint: '仅支持泛子域' },
    { name: 'no address capability', data: { public_domains: [{ ...domain, root_ready: false, wildcard_ready: false }] }, count: '0', hint: '不能随机' },
    { name: 'prerequisite', data: { public_domains: [], public_unavailable_reason: 'requires an owned domain' }, count: '0', hint: '先在「我的域名」' },
    { name: 'missing public data', data: { private_domains: [], domains: [] }, count: '暂不可用', hint: '' },
    { name: 'malformed', data: { public_domains: [null], domains: [] }, count: '暂不可用', hint: '' },
    { name: 'malformed capabilities', data: { public_domains: [{ ...domain, capabilities: [null] }] }, count: '暂不可用', hint: '' },
    { name: 'invalid restriction', data: { public_domains: [], public_unavailable_reason: true }, count: '暂不可用', hint: '' },
    { name: 'contradiction', data: { public_domains: [domain], public_unavailable_reason: 'blocked' }, count: '暂不可用', hint: '' },
    { name: 'unknown', data: {}, count: '暂不可用', hint: '' }
  ])('shares the inbox session cache and handles $name', async ({ data, count, hint }) => {
    client.setQueryData(sessionDomains, data);
    client.setQueryData(['stats'], { ...stats, held_domain_mailboxes: 0, public_domains: 6 });
    await render();
    expect(value(held)).toBe('0');
    expect(value(pool)).toBe(count);
    if (hint) expect(card(pool).textContent).toContain(hint);
    else expect(card(pool).textContent).not.toContain(zhCN.dashboard.publicDomainsHint);
    expect(openApi.getAvailableDomains).not.toHaveBeenCalled();
  });

  it.each([undefined, -1, 1.5, '4', null])('does not use recipient counts or quota for invalid holdings: %s', async (heldCount) => {
    client.setQueryData(['stats'], { ...stats, held_domain_mailboxes: heldCount });
    await render();
    expect(value(held)).toBe('暂不可用');
    expect(value(pool)).toBe('1');
  });

  it.each(['stats', 'domains'])('hides stale counts on independent %s failure and retries only that query', async (failure) => {
    client.setQueryData(['stats'], stats, { updatedAt: 1 });
    client.setQueryData(sessionDomains, available, { updatedAt: 1 });
    const failed = failure === 'stats' ? vi.mocked(openApi.getStats) : vi.mocked(openApi.getAvailableDomains);
    failed.mockRejectedValueOnce(new Error('unavailable'));
    await render();
    expect(value(held)).toBe(failure === 'stats' ? '暂不可用' : '4');
    expect(value(pool)).toBe(failure === 'domains' ? '暂不可用' : '1');
    expect(card(pool).textContent).not.toContain(zhCN.dashboard.publicDomainsHint);
    await act(async () => container.querySelector<HTMLButtonElement>('.dashboard-alert button')!.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(value(held)).toBe('4');
    expect(value(pool)).toBe('1');
    expect(openApi.getStats).toHaveBeenCalledTimes(failure === 'stats' ? 2 : 1);
    expect(openApi.getAvailableDomains).toHaveBeenCalledTimes(failure === 'domains' ? 2 : 1);
  });

  it('shows loading rather than a stale success or zero and drops both private caches on logout', async () => {
    client.setQueryData(['stats'], stats, { updatedAt: 1 });
    client.setQueryData(sessionDomains, available, { updatedAt: 1 });
    vi.mocked(openApi.getStats).mockReturnValueOnce(new Promise(() => {}));
    vi.mocked(openApi.getAvailableDomains).mockReturnValueOnce(new Promise(() => {}));
    await render();
    for (const label of [held, pool]) {
      expect(card(label).querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(value(label)).toBe('');
    }
    act(() => root.render(null));
    clearUserSession(client);
    expect(client.getQueryState(['stats'])).toBeUndefined();
    expect(client.getQueryState(sessionDomains)).toBeUndefined();

    client.setQueryData(['dashboard-recent-emails', 5], { items: [], page: 1, per_page: 5, total: 0, total_pages: 1 });
    client.setQueryData(['stats-timeseries'], {});
    client.setQueryData(['notifications-dashboard'], []);
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true
    });
    client.setQueryData(queryKeys.plans, { plans: [] });
    client.setQueryData(queryKeys.quotaUsage, []);
    vi.mocked(openApi.getStats).mockResolvedValueOnce({ ...stats, held_domain_mailboxes: 1 });
    vi.mocked(openApi.getAvailableDomains).mockResolvedValueOnce({ domains: [], public_domains: [], private_domains: [] });
    await render({ ...user, id: 13 });
    expect(value(held)).toBe('1');
    expect(value(pool)).toBe('0');
  });

  it('renders recent received messages with verification code and navigates to mailbox on click', async () => {
    client.setQueryData(['dashboard-recent-emails', 5], {
      items: [
        {
          id: 'm-1',
          recipient: 'demo@shared.test',
          from_address: 'security@linear.app',
          from_name: 'Linear',
          subject: 'Your sign-in code',
          verification_code: '654321',
          seen: false,
          preview: 'Code 654321',
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 3600_000).toISOString()
        }
      ],
      page: 1,
      per_page: 5,
      total: 1,
      total_pages: 1
    });
    await render();
    expect(container.textContent).toContain('Linear');
    expect(container.textContent).toContain('Your sign-in code');
    expect(container.textContent).toContain('654321');
    const row = container.querySelector<HTMLElement>('.dashboard-recent-item')!;
    act(() => row.click());
    expect(useAppStore.getState().email).toBe('demo@shared.test');
    expect(window.location.pathname).toBe('/app/inbox');
    expect(window.location.hash).toBe('');
  });

  it('switches workspace trend tabs, renders single-day data and computes accurate interval summary', async () => {
    client.setQueryData(['stats-timeseries'], {
      days: ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'],
      messages: [0, 0, 7, 0],
      api_calls: [4, 12, 8, 16],
      domains: [1, 1, 2, 2],
    });
    await render();

    // 默认选中收信趋势：仅 1 天有数据也应渲染图表而非空态
    expect(container.querySelector('.dashboard-trend-canvas .chart-svg')).not.toBeNull();
    expect(container.querySelector('.dashboard-trend-summary')?.textContent).toContain('12-10');
    expect(container.querySelector('.dashboard-trend-summary')?.textContent).toContain('1/ 4 天');

    // 切换至 API 调用并验证合计与峰值
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('.dashboard-trend-tabs [role="tab"]'));
    expect(tabs).toHaveLength(3);
    act(() => tabs[1].click());
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.dashboard-trend-summary')?.textContent).toContain('40');
    expect(container.querySelector('.dashboard-trend-summary')?.textContent).toContain('12-11');

    // 切换至域名资产：显示期末保有(2)与区间净增(+1)，而非把每日累计相加成 6
    act(() => tabs[2].click());
    expect(tabs[2].getAttribute('aria-selected')).toBe('true');
    const summaryText = container.querySelector('.dashboard-trend-summary')?.textContent || '';
    expect(summaryText).toContain('期末域名数');
    expect(summaryText).toContain('+1');

    // 切换柱状图模式
    const barBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.dashboard-trend-mode-tabs [role="tab"]')).find(
      (btn) => btn.textContent?.includes('柱状'),
    );
    act(() => barBtn?.click());
    expect(container.querySelector('.chart-wrap')?.getAttribute('data-chart-type')).toBe('bar');
  });

  it('hides quick actions and inbox links for disabled mail planes', async () => {
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: false,
      advanced_enabled: false
    });
    await render();
    const actionLabels = Array.from(container.querySelectorAll('.dashboard-action-tile')).map(
      (el) => el.textContent || ''
    );
    expect(actionLabels.some((label) => label.includes('生成域名邮箱'))).toBe(false);
    expect(actionLabels.some((label) => label.includes('绑定外部邮箱'))).toBe(false);
    expect(actionLabels.some((label) => label.includes('接入我的域名'))).toBe(true);
    expect(container.textContent).not.toContain('前往收件箱');
  });
});
