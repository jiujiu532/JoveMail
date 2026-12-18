import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { AdminSiteDomainsPage } from './AdminSiteDomainsPage';
import type { AdminSiteDomainItem } from '../../donate/types';
import type { PaginatedResponse } from '../../../api';

const listAdminSiteDomains = vi.fn();
const kickAdminSiteDomain = vi.fn();

vi.mock('../../donate/api', () => ({
  listAdminSiteDomains: (...args: unknown[]) => listAdminSiteDomains(...args),
  kickAdminSiteDomain: (...args: unknown[]) => kickAdminSiteDomain(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const PAGE: PaginatedResponse<AdminSiteDomainItem> = {
  items: [
    {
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
    },
  ],
  page: 1,
  per_page: 20,
  total: 1,
  total_pages: 1,
};

describe('AdminSiteDomainsPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    listAdminSiteDomains.mockReset();
    kickAdminSiteDomain.mockReset();
    listAdminSiteDomains.mockResolvedValue(PAGE);
    client.setQueryData(queryKeys.admin.siteDomains('all', '', 1, 20), PAGE);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
  });

  it('renders inventory table and never hits domain health APIs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminSiteDomainsPage />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('pool.example.test');
    expect(container.textContent).toContain('用户捐入');
    expect(container.textContent).not.toContain('本轮只占入口');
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
});
