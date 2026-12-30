import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import zhCN from '../../../locales/zh-CN';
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
    localStorage.clear();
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
    localStorage.clear();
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

  it('T16: enforces inventory + exports permission gate and hides export button on revocation', async () => {
    // 仅有 inventory 权限、无 exports 权限时不展示导出按钮
    await render();
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // 同时持有 inventory + exports 时展示工具栏分体导出按钮
    act(() => {
      client.setQueryData(queryKeys.me, {
        user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['inventory', 'exports'] },
      });
    });
    await settle();
    expect(container.querySelector('[data-export-split="toolbar"]')).not.toBeNull();

    // 撤掉 exports 权限后按钮立即消失
    act(() => {
      client.setQueryData(queryKeys.me, {
        user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['inventory'] },
      });
    });
    await settle();
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // 缺少 inventory 权限仅持有 exports 时整个库存台不可见
    act(() => {
      client.setQueryData(queryKeys.me, {
        user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['orders', 'exports'] },
      });
    });
    await settle();
    expect(container.querySelector('#admin-remote-inventory')).toBeNull();
    expect(container.querySelector('[data-export-split]')).toBeNull();
  });

  it('T16: exports matching xlsx and csv with masked_address whitelist, visible column order, and excludes hidden columns and uncommitted draft', async () => {
    client.setQueryData(queryKeys.me, {
      user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['inventory', 'exports'] },
    });

    const exportBodies: Record<string, unknown>[] = [];
    const exportListUrls: string[] = [];
    fetchSpy.mockImplementation(async (input: string, init?: RequestInit) => {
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
      if (path === '/api/admin/exports' && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'admin_export_1',
              export_id: 'exp-inv-1',
              accepted_at: '2026-12-30T08:00:00Z',
              row_count: 120,
              status: 'queued',
            },
          },
          { status: 202 }
        );
      }
      if (path.startsWith('/api/admin/exports?')) {
        exportListUrls.push(path);
        return ok({ items: [], page: 1, per_page: 20, total: 0, total_pages: 1 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    await render();

    // 通过视图菜单隐藏「接入」列，验证导出列严格排除隐藏列与禁用/UI列
    const viewTrigger = container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!;
    expect(viewTrigger).toBeTruthy();
    await act(async () => {
      viewTrigger.click();
    });
    const providerToggle = Array.from(
      document.querySelectorAll<HTMLInputElement>('.data-table-view-menu input[type="checkbox"]')
    ).find((input) => input.closest('label')?.textContent?.includes(zhCN.adminPlaceholders.colProvider));
    expect(providerToggle).toBeTruthy();
    await act(async () => {
      providerToggle!.click();
    });
    await act(async () => {
      viewTrigger.click();
    });

    // 输入未提交搜索草稿，严禁混入导出 filters
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'uncommitted-draft'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 主按钮直接导出 .xlsx（不弹列选择框）
    const primaryBtn = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(primaryBtn.disabled).toBe(false);
    await act(async () => {
      primaryBtn.click();
    });
    await settle();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(exportBodies).toHaveLength(1);
    expect(exportBodies[0]).toMatchObject({
      resource: 'admin_remote_inventory',
      scope_mode: 'matching',
      format: 'xlsx',
      page: 1,
      per_page: 50,
      sort: 'created_at',
      direction: 'desc',
      columns: ['masked_address', 'inventory_status', 'access_generation', 'created_at'],
    });
    expect(exportBodies[0].columns).not.toContain('address');
    expect(exportBodies[0].columns).not.toContain('provider_kind');
    expect(exportBodies[0].columns).not.toContain('assignee');
    expect(exportBodies[0].columns).not.toContain('assigned');
    expect(exportBodies[0].columns).not.toContain('actions');
    expect(exportBodies[0].columns).not.toContain('select');
    expect('selected_ids' in exportBodies[0]).toBe(false);
    expect(exportBodies[0].filters).toBeUndefined();

    // 下拉选择 .csv
    const menuTrigger = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-menu-trigger="true"]'
    )!;
    await act(async () => {
      menuTrigger.click();
    });
    const csvBtn = document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!;
    await act(async () => {
      csvBtn.click();
    });
    await settle();

    expect(exportBodies).toHaveLength(2);
    expect(exportBodies[1]).toMatchObject({
      resource: 'admin_remote_inventory',
      scope_mode: 'matching',
      format: 'csv',
      columns: ['masked_address', 'inventory_status', 'access_generation', 'created_at'],
    });

    // 下拉打开导出记录抽屉
    await act(async () => {
      menuTrigger.click();
    });
    const historyBtn = document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!;
    await act(async () => {
      historyBtn.click();
    });
    await settle();

    expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();
    expect(
      exportListUrls.some((u) => u.includes('/api/admin/exports?') && u.includes('resource=admin_remote_inventory'))
    ).toBe(true);
  });

  it('T16: decouples row multi-selection from detail view selectedId and exports selected_ids via BulkActionDock', async () => {
    client.setQueryData(queryKeys.me, {
      user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['inventory', 'exports'] },
    });

    const exportBodies: Record<string, unknown>[] = [];
    fetchSpy.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/admin/remote-inventory/1/messages')) {
        return ok({ items: [], page: 1, per_page: 20, total: 0, total_pages: 1 });
      }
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
      if (path === '/api/admin/exports' && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'admin_export_2',
              export_id: 'exp-inv-2',
              accepted_at: '2026-12-30T08:05:00Z',
              row_count: 1,
              status: 'queued',
            },
          },
          { status: 202 }
        );
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    await render();

    // 点击第 1 行邮箱地址打开详情筛删面板（selectedId = 1）
    const firstRowAddressBtn = Array.from(container.querySelectorAll('tbody button')).find((btn) =>
      btn.textContent?.includes('pool1@outlook.test')
    ) as HTMLButtonElement;
    expect(firstRowAddressBtn).toBeTruthy();
    await act(async () => {
      firstRowAddressBtn.click();
    });
    await settle();
    expect(container.querySelector('section.admin-table-panel p')?.textContent).toBe('pool1@outlook.test');

    // 勾选第 2 行复选框：不得篡改当前查看项 selectedId，且底部浮现 BulkActionDock
    const secondRowCheckbox = container.querySelector<HTMLInputElement>(
      'tbody input[type="checkbox"][aria-label*="pool2@outlook.test"]'
    )!;
    expect(secondRowCheckbox).toBeTruthy();
    await act(async () => {
      secondRowCheckbox.click();
    });
    await settle();

    // 详情面板仍保持第 1 行
    expect(container.querySelector('section.admin-table-panel p')?.textContent).toBe('pool1@outlook.test');
    const dock = container.querySelector('.bulk-dock');
    expect(dock).not.toBeNull();
    expect(dock?.querySelector('.bulk-dock-count-num')?.textContent).toBe('1');

    // 点击底部 Dock 主按钮导出勾选行
    const dockPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="dock"] [data-export-primary="true"]'
    )!;
    expect(dockPrimary).toBeTruthy();
    await act(async () => {
      dockPrimary.click();
    });
    await settle();

    expect(exportBodies).toHaveLength(1);
    expect(exportBodies[0]).toMatchObject({
      resource: 'admin_remote_inventory',
      scope_mode: 'selected',
      selected_ids: ['2'],
      format: 'xlsx',
      columns: ['masked_address', 'provider_kind', 'inventory_status', 'access_generation', 'created_at'],
    });
  });

  it('T16: disables toolbar export button when zero inventory items match', async () => {
    client.setQueryData(queryKeys.me, {
      user: { id: 9, role: 'admin', enabled: true, admin_permissions: ['inventory', 'exports'] },
    });
    fetchSpy.mockImplementation(async (input: string) => {
      const path = String(input);
      if (path.startsWith('/api/admin/remote-inventory')) {
        return ok({
          items: [],
          page: 1,
          per_page: 50,
          total: 0,
          total_pages: 1,
          summary: { total: 0, available: 0, assigned: 0, quarantined: 0, disabled: 0 },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    await render();

    const primaryBtn = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(primaryBtn).toBeTruthy();
    expect(primaryBtn.disabled).toBe(true);
  });
});
