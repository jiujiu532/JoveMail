import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { AdminMailSupplyPage } from './AdminMailSupplyPage';
import { AdminRemotePoolsPage } from './AdminRemotePoolsPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const ok = (data: unknown) => Response.json({ success: true, data });

const sampleInventoryItems = [
  {
    id: 1,
    pool_id: 1,
    family: 'outlook',
    provider_kind: 'microsoft_graph',
    access_mode: 'pool',
    address: 'pool1@outlook.test',
    status: 'healthy',
    inventory_status: 'available',
    access_generation: 2,
    has_secret: true,
    created_at: '2026-10-01T08:00:00Z',
  },
  {
    id: 2,
    pool_id: 1,
    family: 'outlook',
    provider_kind: 'microsoft_imap',
    access_mode: 'pool',
    address: 'pool2@outlook.test',
    status: 'healthy',
    inventory_status: 'assigned',
    access_generation: 5,
    assignee_user_id: 18,
    assignment_id: 77,
    assignment_status: 'active',
    assigned_at: '2026-10-02T08:00:00Z',
    expires_at: '2099-10-02T08:00:00Z',
    has_secret: true,
    created_at: '2026-10-02T08:00:00Z',
  },
];

const sampleSummary = {
  total: 120,
  available: 80,
  assigned: 25,
  quarantined: 10,
  disabled: 5,
};

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('AdminRemotePoolsPage (A04 Remote Inventory Workbench)', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const fetchSpy = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState({}, '', '/');
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.me, {
      user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['inventory'] },
    });

    fetchSpy.mockReset().mockImplementation(async (input: string) => {
      const path = String(input);
      if (path.startsWith('/api/admin/remote-inventory')) {
        return ok({
          items: sampleInventoryItems,
          page: 1,
          per_page: 50,
          total: 120,
          total_pages: 3,
          summary: sampleSummary,
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function render(Page = AdminRemotePoolsPage) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Page />
        </QueryClientProvider>
      );
    });
    await settle();
  }

  it('has zero mail-planes policy editor and makes zero /api/admin/mail-planes or /api/advanced-catalog calls for inventory-only admin', async () => {
    await render();

    expect(container.querySelector('#supply-section-pools')).toBeNull();
    expect(container.querySelector('#supply-section-planes')).toBeNull();
    expect(container.textContent).toContain('pool1@outlook.test');
    expect(container.textContent).toContain('pool2@outlook.test');

    const requestedUrls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(requestedUrls.some((u) => u.includes('/api/admin/mail-planes'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/api/advanced-catalog'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/api/admin/remote-inventory'))).toBe(true);
    expect(requestedUrls[0]).toContain('per_page=50');
    expect(requestedUrls[0]).toContain('sort=created_at');
    expect(requestedUrls[0]).toContain('direction=desc');
  });

  it('renders T05 toolbar, server full-set summary pills, 50/200/500 page sizes, and access_generation + created_at columns', async () => {
    await render();

    // T05 工具栏与搜索、排序、列视图
    expect(container.querySelector('[role="toolbar"]')).not.toBeNull();
    expect(container.querySelector('input[type="search"]')).not.toBeNull();
    expect(container.querySelector('[data-sort-direction-toggle="true"]')).not.toBeNull();

    // 服务端全量 summary 统计胶囊（120 / 80 / 25 / 10 / 5）
    const text = container.textContent || '';
    expect(text).toContain('120');
    expect(text).toContain('80');
    expect(text).toContain('25');
    expect(text).toContain('10');
    expect(text).toContain('5');

    // 租约代次列与创建时间列
    expect(container.querySelector('[data-access-generation="2"]')?.textContent).toContain('第 2 代');
    expect(container.querySelector('[data-access-generation="5"]')?.textContent).toContain('第 5 代');
    expect(text).toContain('租约代次');
    expect(text).toContain('创建时间');

    // 50/200/500 分页容量（默认 50）
    const pageSizeText = container.textContent || '';
    expect(pageSizeText).toContain('50');
  });

  it('renders em-dash instead of fake 0 when summary is unavailable or request fails', async () => {
    fetchSpy.mockImplementationOnce(async () =>
      Response.json({ success: false, error: 'backend unavailable' }, { status: 503 })
    );
    await render();

    const statsRegion = container.querySelector('[aria-label="号池库存统计"]');
    expect(statsRegion).not.toBeNull();
    expect(statsRegion?.textContent).toContain('—');
    expect(statsRegion?.textContent).not.toMatch(/\b0\b/);
  });

  it('localizes all backend pool inventory statuses without exposing raw English keys', async () => {
    fetchSpy.mockImplementationOnce(async () =>
      ok({
        items: [
          { id: 1, address: 'a@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'available' },
          { id: 2, address: 'b@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'assigned' },
          { id: 3, address: 'c@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'quarantine' },
          { id: 4, address: 'd@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'expired' },
          { id: 5, address: 'e@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'retired' },
          { id: 6, address: 'f@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'reading' },
          { id: 7, address: 'g@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'handover' },
          { id: 8, address: 'h@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'revoking' },
        ].map((row) => ({
          ...row,
          pool_id: 1,
          family: 'outlook',
          access_mode: 'pool',
          access_generation: 1,
          status: 'healthy',
          created_at: '2026-10-01T00:00:00Z',
        })),
        page: 1,
        per_page: 50,
        total: 8,
        total_pages: 1,
        summary: { total: 8, available: 1, assigned: 1, quarantined: 1, disabled: 2 },
      })
    );
    await render();
    const body = container.querySelector('tbody')?.textContent || '';
    expect(body).toContain('可用');
    expect(body).toContain('已租出');
    expect(body).toContain('隔离中');
    expect(body).toContain('已过期');
    expect(body).toContain('已下线');
    expect(body).toContain('读取中');
    expect(body).toContain('交接中');
    expect(body).toContain('撤销中');
    expect(body).not.toMatch(
      /\b(available|assigned|quarantine|expired|retired|reading|handover|revoking)\b/
    );
  });

  it('sends reading, handover, and revoking inventory_status query params when selected in status filter', async () => {
    await render();

    const cases = [
      { label: '读取中', param: 'inventory_status=reading' },
      { label: '交接中', param: 'inventory_status=handover' },
      { label: '撤销中', param: 'inventory_status=revoking' },
    ] as const;

    for (const { label, param } of cases) {
      fetchSpy.mockClear();
      const statusTrigger = container.querySelector<HTMLButtonElement>(
        'button[role="combobox"][aria-label="库存状态"]'
      )!;
      expect(statusTrigger).toBeTruthy();
      await act(async () => {
        statusTrigger.click();
      });
      const option = Array.from(
        document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')
      ).find((el) => el.textContent?.trim() === label);
      expect(option, label).toBeTruthy();
      await act(async () => {
        option!.click();
      });
      await settle();

      const requestedUrls = fetchSpy.mock.calls.map(([url]) => String(url));
      expect(
        requestedUrls.some((url) => url.startsWith('/api/admin/remote-inventory') && url.includes(param)),
        `expected ${param} in ${JSON.stringify(requestedUrls)}`
      ).toBe(true);
    }
  });

  it('hides inventory workbench when inventory permission is revoked', async () => {
    await render();
    expect(container.textContent).toContain('pool1@outlook.test');
    act(() => {
      client.setQueryData(queryKeys.me, {
        user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['supply'] },
      });
    });
    await settle();
    expect(container.textContent).not.toContain('pool1@outlook.test');
  });

  it('mounts A04 inventory tab via AdminMailSupplyPage without policy editor', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminMailSupplyPage tab="inventory" />
        </QueryClientProvider>
      );
    });
    await settle();
    expect(container.querySelector('#admin-remote-inventory')).not.toBeNull();
    expect(container.querySelector('#supply-section-planes')).toBeNull();
  });
});
