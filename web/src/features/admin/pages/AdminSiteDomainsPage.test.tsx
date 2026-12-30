import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminSiteDomainsPage } from './AdminSiteDomainsPage';
import type { AdminSiteDomainItem, AdminSiteDomainsResponse } from '../../donate/types';

const listAdminSiteDomains = vi.fn();
const kickAdminSiteDomain = vi.fn();

vi.mock('../../donate/api', () => ({
  listAdminSiteDomains: (...args: unknown[]) => listAdminSiteDomains(...args),
  kickAdminSiteDomain: (...args: unknown[]) => kickAdminSiteDomain(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const SAMPLE_ITEM: AdminSiteDomainItem = {
  id: 3,
  domain: 'pool.example.test',
  origin: 'user',
  owner_id: 9,
  owner_email: 'donor@example.test',
  donated_at: '2026-01-02T00:00:00Z',
  mx_verified: true,
  wildcard_enabled: false,
  health: 'healthy',
  mailbox_count: 1,
  message_count: 2,
  mode: 'public',
};

const POPULATED_PAGE: AdminSiteDomainsResponse = {
  items: [SAMPLE_ITEM],
  page: 1,
  per_page: 50,
  total: 1,
  total_pages: 1,
  summary: {
    total: 1,
    in_pool: 1,
    suspended: 0,
    paused: 0,
    site_origin: 0,
    user_origin: 1,
    mx_verified: 1,
    unhealthy: 0,
  },
};

const EMPTY_PAGE: AdminSiteDomainsResponse = {
  items: [],
  page: 1,
  per_page: 50,
  total: 0,
  total_pages: 1,
  summary: {
    total: 0,
    in_pool: 0,
    suspended: 0,
    paused: 0,
    site_origin: 0,
    user_origin: 0,
    mx_verified: 0,
    unhealthy: 0,
  },
};

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('AdminSiteDomainsPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState(null, '', '/admin/domains/pool');
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    listAdminSiteDomains.mockReset();
    kickAdminSiteDomain.mockReset();
    listAdminSiteDomains.mockResolvedValue(POPULATED_PAGE);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
    window.history.replaceState(null, '', '/');
  });

  it('renders inventory table with 50/200/500 pagination and never hits domain health APIs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminSiteDomainsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    expect(container.textContent).toContain('pool.example.test');
    expect(container.textContent).toContain('用户捐入');
    expect(container.textContent).not.toContain('本轮只占入口');
    expect(listAdminSiteDomains).toHaveBeenCalled();
    const firstParams = listAdminSiteDomains.mock.calls[0]?.[0] as URLSearchParams;
    expect(firstParams.get('per_page')).toBe('50');

    const called = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(
      called.some(
        (url) => url.includes('/api/admin/domain-health') || url.includes('/api/admin/domains')
      )
    ).toBe(false);
    fetchSpy.mockRestore();
  });

  it('explains that removal preserves data and can be cancelled', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminSiteDomainsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    const action = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '移出'
    );
    expect(action).toBeTruthy();
    await act(async () => {
      action?.click();
    });
    expect(document.body.textContent).toContain('保留登记和已有邮箱、邮件及已获奖励');
    expect(document.body.textContent).not.toContain('硬清仓');
    await act(async () => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent?.trim() === '取消')
        ?.click();
    });
    expect(kickAdminSiteDomain).not.toHaveBeenCalled();
  });

  it('T12.1: keeps a single fixed onboarding CTA across populated, empty, and no-match states without misleading empty copy', async () => {
    // 1. 有数据态：右上角仅出现 1 个接入入口
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminSiteDomainsPage />
        </QueryClientProvider>
      );
    });
    await flush();
    expect(container.querySelectorAll('[data-domain-onboard-cta="true"]')).toHaveLength(1);

    // 2. 首次空库态：入口位置不变且仅出现 1 次，空态不出现移出后果提示或第二套接入按钮
    listAdminSiteDomains.mockResolvedValue(EMPTY_PAGE);
    act(() => root.unmount());
    client.clear();
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminSiteDomainsPage />
        </QueryClientProvider>
      );
    });
    await flush();
    expect(container.querySelectorAll('[data-domain-onboard-cta="true"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('硬清仓');
    expect(container.textContent).not.toContain('一键入池');

    // 3. 筛选无匹配态：仍仅 1 个固定入口，空态提供重置筛选
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'missing.example.test'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.querySelectorAll('[data-domain-onboard-cta="true"]')).toHaveLength(1);
  });
});
