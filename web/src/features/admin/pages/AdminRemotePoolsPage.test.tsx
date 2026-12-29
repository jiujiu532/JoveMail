import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { remoteMailboxKeys } from '../../remote-mailbox/remoteMailboxApi';
import { AdminMailPlanesPage } from './AdminMailPlanesPage';
import { AdminMailSupplyPage } from './AdminMailSupplyPage';
import { AdminRemotePoolsPage } from './AdminRemotePoolsPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const outlook = { family: 'outlook', sell_enabled: true, reclaim_hours: 24 };
const gmail = { family: 'gmail', sell_enabled: true, reclaim_hours: 12 };
const preset = { family: 'icloud', sell_enabled: true, reclaim_hours: 0 };
const settings = {
  version: 1,
  domain_enabled: true, advanced_enabled: true,
  domain_buy_min: 2, domain_buy_max: 10, domain_ttl_min_hours: 1, domain_ttl_max_hours: 48,
  families: [outlook, gmail, preset]
};
const stock = { family: 'outlook', sell_enabled: true, available: 8, lease_hours: 24, unit_cents: 150, discount_bps: 2000, amount_cents: 120 };
const success = (data: unknown) => Response.json({ success: true, data });
const failure = () => Response.json({ success: false, error: 'Unavailable' }, { status: 503 });

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('Admin mail plane settings and pool supply', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const getPlanes = vi.fn<() => Response>();
  const getCatalog = vi.fn<() => Response | Promise<Response>>();
  const patch = vi.fn<(body: unknown) => Response>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.me, { user: { role: 'admin', enabled: true, is_root: true } });
    client.setQueryData(queryKeys.admin.mailPlanes, settings);
    client.setQueryData(queryKeys.mailPlanes, settings);
    client.setQueryData(remoteMailboxKeys.adminInventory(), {
      items: [1, 2].map((id) => ({ id, pool_id: 1, access_mode: 'pool', address: `pool${id}@example.test`, inventory_status: 'available' })),
      page: 1, per_page: 20, total: 22, total_pages: 2
    });
    getPlanes.mockReset().mockImplementation(() => success(settings));
    getCatalog.mockReset().mockImplementation(() => success({ items: [stock] }));
    patch.mockReset().mockImplementation(() => success(settings));
    vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
      if (path === '/api/admin/mail-planes' && init.method === 'PATCH') return patch(JSON.parse(String(init.body)));
      if (path === '/api/admin/mail-planes' || path === '/api/mail-planes') return getPlanes();
      if (path === '/api/advanced-catalog') return getCatalog();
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
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function render(Page = AdminRemotePoolsPage) {
    await act(async () => root.render(<QueryClientProvider client={client}><Page /></QueryClientProvider>));
    await settle();
  }

  function family(name: string) {
    return Array.from(container.querySelectorAll<HTMLElement>('.ops-family-row'))
      .find((row) => row.querySelector('strong')?.textContent === name)!;
  }

  async function click(label: string) {
    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes(label));
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
    await settle();
  }

  it('separates inventory and supply controls when permissions change during a session', async () => {
    const manager = (permission: string) => ({ user: { role: 'admin', enabled: true, admin_permissions: [permission] } });
    client.setQueryData(queryKeys.me, manager('inventory'));
    await render();
    expect(container.textContent).toContain('pool1@example.test');
    expect(container.querySelector('#supply-section-pools')).toBeNull();
    expect(getCatalog).not.toHaveBeenCalled();
    act(() => client.setQueryData(queryKeys.me, manager('supply')));
    await settle();
    expect(container.querySelector('#supply-section-pools')).not.toBeNull();
    expect(container.textContent).not.toContain('pool1@example.test');
    await act(async () => client.invalidateQueries({ queryKey: remoteMailboxKeys.adminInventory() }));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith('/api/admin/remote-inventory'))).toBe(false);
    expect(patch).not.toHaveBeenCalled();
  });

  it('distinguishes presets, self-binding and site supply even when unsupported sale switches are on', async () => {
    client.setQueryData(queryKeys.admin.mailPlanes, { ...settings, families: [{ ...outlook, sell_enabled: false }, gmail, preset] });
    getCatalog.mockImplementationOnce(() => success({ items: [{ ...stock, family: 'gmail' }] }));
    await render();
    expect(family('iCloud').textContent).toContain('仅登记');
    expect(family('Gmail').textContent).toContain('可自绑');
    for (const name of ['Gmail', 'iCloud']) {
      expect(family(name).textContent).toContain('暂不支持本站提供');
      expect(family(name).querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
    }
    expect(family('Outlook').textContent).toContain('支持本站提供');
    expect(container.textContent).toContain('Outlook 未开售');
    expect(container.textContent).toContain('打开开售开关并保存');
    expect(container.textContent).not.toMatch(/本站可用库存|已开售|可购买/);
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'full settings', families: settings.families },
    { reason: 'missing families', families: [] }
  ])('points a closed entrance at Feature Access: $reason', async ({ families }) => {
    client.setQueryData(queryKeys.admin.mailPlanes, { ...settings, families, advanced_enabled: false });
    await render();
    expect(container.textContent).toMatch(/高级邮箱入口已关闭.*功能开放/);
    expect(container.textContent).not.toMatch(/本站可用库存|升级/);
  });

  it('checks only Outlook for effective supply and displays the saved base price and lease', async () => {
    getCatalog.mockImplementationOnce(() => success({ items: [{ family: 'gmail', sell_enabled: false, available: 0 }, stock] }));
    await render();
    expect(container.textContent).toContain('本站可用库存 8');
    expect(container.textContent).toContain('¥1.50');
    expect(container.textContent).toContain('24 小时');
  });

  it('explains why zero-price inventory stays off sale even if its switch is on', async () => {
    getCatalog.mockImplementationOnce(() => success({ items: [{ ...stock, sell_enabled: false, available: 0, unit_cents: 0, amount_cents: 0 }] }));
    await render();
    expect(container.querySelector('.ops-supply-banner')?.textContent).toContain('租金');
    expect(container.textContent).not.toMatch(/本站可用库存|Outlook 已开售/);
  });

  it('points zero stock at enabled pools and available inventory', async () => {
    getCatalog.mockImplementationOnce(() => success({ items: [{ ...stock, available: 0 }] }));
    await render();
    expect(container.textContent).toContain('Outlook 已开售');
    expect(container.textContent).toMatch(/暂无库存.*号池.*启用.*可用/);
    expect(container.textContent).not.toMatch(/未开售|升级/);
  });

  it('uses the aggregate, not the two displayed rows or the page total, in both languages', async () => {
    await render();
    expect(container.textContent).toContain('pool1@example.test');
    expect(container.textContent).toContain('pool2@example.test');
    expect(container.textContent).toContain('高级邮箱入口已开放');
    expect(container.textContent).toContain('本站可用库存 8');
    expect(container.textContent).not.toMatch(/本站可用库存 2|可申请 8|还能买|可购买 8/);
    act(() => useAppStore.setState({ language: 'en-US' }));
    expect(container.textContent).toContain('Available site stock: 8');
    expect(family('Gmail').textContent).toContain('Self-binding only');
    expect(container.textContent).not.toContain('本站可用库存');
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'missing Outlook', sale: true, items: [] },
    { reason: 'catalog switch off', sale: true, items: [{ ...stock, sell_enabled: false }] },
    { reason: 'saved switch off', sale: false, items: [stock] },
    { reason: 'unreadable listing', sale: false, items: [null] },
    { reason: 'ambiguous count', sale: true, items: [stock, { ...stock, available: 3 }] },
    { reason: 'missing count', sale: true, items: [{ ...stock, available: undefined }] },
    { reason: 'invalid count', sale: true, items: [{ ...stock, available: -1 }] }
  ])('does not infer supply from an inconsistent summary: $reason', async ({ sale, items }) => {
    client.setQueryData(queryKeys.admin.mailPlanes, { ...settings, families: [{ ...outlook, sell_enabled: sale }] });
    getCatalog.mockImplementationOnce(() => success({ items }));
    await render();
    expect(container.textContent).toContain('暂时无法核对');
    expect(container.textContent).not.toMatch(/本站可用库存|暂无库存|未开售/);
    await click('刷新状态');
    expect(container.textContent).toContain('本站可用库存 8');
    expect(patch).not.toHaveBeenCalled();
  });

  it('keeps loading and failed reads distinct from off sale and retries without saving', async () => {
    let finish!: (value: Response) => void;
    getCatalog.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await render();
    expect(container.textContent).toContain('正在核对');
    await act(async () => finish(failure()));
    await settle();
    expect(container.textContent).toContain('暂时无法核对');
    expect(container.textContent).not.toMatch(/未开售|暂无库存/);
    await click('刷新状态');
    expect(container.textContent).toContain('本站可用库存 8');
    expect(patch).not.toHaveBeenCalled();
  });

  it.each(['catalog', 'settings'])('withdraws expired %s claims and refreshes without saving a draft', async (source) => {
    await render();
    act(() => family('Outlook').querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    const expired = { updatedAt: Date.now() - 60_000 };
    act(() => {
      if (source === 'catalog') client.setQueryData(queryKeys.advancedCatalog, { items: [stock] }, expired);
      else client.setQueryData(queryKeys.admin.mailPlanes, settings, expired);
    });
    await settle();
    expect(container.textContent).toContain('暂时无法核对');
    expect(container.textContent).not.toContain('本站可用库存');
    if (source === 'settings') {
      expect(container.textContent).not.toMatch(/入口已开放|已保存：/);
      await click('保存');
    }
    await click('刷新状态');
    expect(container.textContent).toContain('本站可用库存 8');
    expect(family('Outlook').textContent).toContain('草稿未保存');
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'missing reclaim hours', families: [{ ...outlook, reclaim_hours: undefined }, gmail] },
    { reason: 'missing edited family', families: [gmail] }
  ])('keeps all drafts when the settings refresh is incomplete: $reason', async ({ families }) => {
    await render();
    act(() => family('Outlook').querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    act(() => family('Gmail').querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    getPlanes.mockImplementationOnce(() => success({ ...settings, families }));
    await click('刷新状态');
    expect(container.textContent).toContain('暂时无法核对');
    expect(container.textContent).not.toMatch(/本站可用库存|undefined/);
    await click('保存');
    expect(patch).not.toHaveBeenCalled();
    await click('刷新状态');
    expect(family('Outlook').textContent).toContain('草稿未保存');
    expect(family('Gmail').textContent).toContain('草稿未保存');
  });

  it('does not reuse an in-flight pre-save listing for the post-save stock check', async () => {
    let finish!: (value: Response) => void;
    getCatalog.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    getCatalog.mockImplementationOnce(() => success({ items: [] }));
    patch.mockImplementationOnce(() => success({ ...settings, families: [{ ...outlook, sell_enabled: false }] }));
    await render();
    act(() => family('Outlook').querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await click('保存');
    await act(async () => finish(success({ items: [stock] })));
    await settle();
    await click('保存');
    expect(patch).toHaveBeenCalledOnce();
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Outlook 未开售');
  });

  it('preserves edited fields on a background refresh, hides stale stock and rechecks only after explicit save', async () => {
    await render();
    const toggle = () => family('Outlook').querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => toggle().click());
    const updated = { ...outlook, reclaim_hours: 48 };
    act(() => {
      client.setQueryData(queryKeys.admin.mailPlanes, { ...settings, families: [gmail, updated, preset] });
      client.setQueryData(queryKeys.advancedCatalog, { items: [{ ...stock, lease_hours: 48 }] });
    });
    await settle();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(family('Outlook').querySelector('input')?.value).toBe('48');
    expect(family('Outlook').textContent).toContain('草稿未保存');
    expect(container.textContent).toContain('Outlook 已开售');
    getPlanes.mockImplementationOnce(() => success({ ...settings, families: [gmail, updated, preset] }));
    getCatalog.mockImplementationOnce(failure);
    await click('刷新状态');
    expect(container.textContent).toContain('暂时无法核对');
    expect(container.textContent).not.toContain('本站可用库存 8');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(patch).not.toHaveBeenCalled();
    patch.mockImplementationOnce(failure);
    await click('保存');
    expect(toast.error).toHaveBeenCalledOnce();
    expect(family('Outlook').textContent).toContain('草稿未保存');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    const edited = { ...updated, sell_enabled: false };
    patch.mockImplementationOnce(() => success({ ...settings, families: [edited, gmail, preset] }));
    getCatalog.mockImplementationOnce(() => success({ items: [] }));
    await click('保存');
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenLastCalledWith({ expected_version: 1, families: [edited] });
    expect(getCatalog).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('Outlook 未开售');
    expect(container.textContent).not.toContain('草稿未保存');
  });

  it('blocks invalid lease hours and quantity ranges and only saves corrected values', async () => {
    client.setQueryData(queryKeys.admin.mailPlanes, { ...settings, advanced_buy_min: 2, advanced_buy_max: 10 });
    await render();
    function change(field: HTMLInputElement, value: string) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    const hours = family('Outlook').querySelector('input')!;
    const minimum = Array.from(container.querySelectorAll('label')).find((label) => label.textContent === '最少')!.querySelector('input')!;
    for (const value of ['0', '1.5', '2562048']) {
      change(hours, value);
      await click('保存');
      expect(patch).not.toHaveBeenCalled();
    }
    change(hours, '48');
    change(minimum, '11');
    await click('保存');
    expect(patch).not.toHaveBeenCalled();
    expect(container.textContent).toContain('最大数量不得小于最小数量');
    expect(container.querySelector('.ops-supply-banner')?.textContent).toContain('24 小时');
    change(minimum, '3');
    const updated = { ...outlook, reclaim_hours: 48 };
    patch.mockImplementationOnce(() => success({ ...settings, families: [updated, gmail, preset], advanced_buy_min: 3, advanced_buy_max: 10 }));
    getCatalog.mockImplementationOnce(() => success({ items: [{ ...stock, lease_hours: 48 }] }));
    await click('保存');
    expect(patch).toHaveBeenCalledExactlyOnceWith({ expected_version: 1, families: [updated], advanced_buy_min: 3 });
    expect(container.querySelector('.ops-supply-banner')?.textContent).toContain('48 小时');
  });

  it('keeps a zero-hour draft when the saved settings cannot be refreshed', async () => {
    await render();
    const hours = () => family('Gmail').querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(hours(), '0');
      hours().dispatchEvent(new Event('input', { bubbles: true }));
    });
    getPlanes.mockImplementationOnce(failure);
    await click('刷新状态');
    expect(container.textContent).toContain('暂时无法核对已生效的设置');
    expect(container.textContent).not.toContain('本站可用库存 8');
    expect(hours().value).toBe('0');
    await click('刷新状态');
    expect(hours().value).toBe('0');
    expect(family('Gmail').textContent).toContain('草稿未保存');
    expect(container.textContent).toContain('本站可用库存 8');
    expect(patch).not.toHaveBeenCalled();
  });

  it('renders only the two mailbox switches and saves a single change from cached settings', async ({ onTestFinished }) => {
    const { page } = useAppStore.getState();
    onTestFinished(() => useAppStore.setState({ page }));
    useAppStore.setState({ page: 'admin-mail-planes' });
    await render(AdminMailSupplyPage);
    const switches = container.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    expect(switches).toHaveLength(2);
    expect(fetch).not.toHaveBeenCalled();
    act(() => switches[0].click());
    await click('保存');
    expect(patch).toHaveBeenCalledExactlyOnceWith({ expected_version: 1, domain_enabled: false });
  });

  it.each(['advanced_enabled', 'domain_ttl_max_hours'])('does not guess a missing Feature Access value: %s', async (key) => {
    client.setQueryData(queryKeys.admin.mailPlanes, { ...settings, [key]: undefined });
    await render(AdminMailPlanesPage);
    expect(container.textContent).toContain('暂时无法核对');
    expect(container.textContent).not.toContain('入口已开放');
    await click('重试');
    expect(container.textContent).toContain('高级邮箱入口已开放');
    expect(patch).not.toHaveBeenCalled();
  });

  it('rechecks expired Feature Access settings before saving without losing edits', async () => {
    await render(AdminMailPlanesPage);
    const entrance = () => container.querySelectorAll<HTMLButtonElement>('[role="switch"]')[1];
    act(() => entrance().click());
    act(() => client.setQueryData(queryKeys.admin.mailPlanes, settings, { updatedAt: Date.now() - 60_000 }));
    await settle();
    expect(container.textContent).toContain('暂时无法核对');
    expect(container.textContent).not.toContain('入口已开放');
    await click('保存');
    await click('重试');
    expect(entrance().getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('入口已开放');
    expect(patch).not.toHaveBeenCalled();
  });

  it('keeps Feature Access drafts separate from the saved entrance and respects refreshed settings', async () => {
    await render(AdminMailPlanesPage);
    const entrance = () => container.querySelectorAll<HTMLButtonElement>('[role="switch"]')[1];
    act(() => entrance().click());
    const refreshed = { ...settings, domain_buy_min: 3 };
    act(() => client.setQueryData(queryKeys.admin.mailPlanes, refreshed));
    await settle();
    expect(entrance().getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toMatch(/高级邮箱入口已开放.*号池.*Outlook/);
    expect(container.textContent).toContain('草稿未保存');
    expect(patch).not.toHaveBeenCalled();
    patch.mockImplementationOnce(failure);
    await click('保存');
    expect(entrance().getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('高级邮箱入口已开放');
    patch.mockImplementationOnce(() => success({ ...refreshed, advanced_enabled: false }));
    await click('保存');
    expect(patch).toHaveBeenLastCalledWith({ expected_version: 1, advanced_enabled: false });
    expect(container.querySelector('input')?.value).toBe('3');
    expect(container.textContent).toContain('高级邮箱入口已关闭');
    expect(container.textContent).not.toContain('草稿未保存');
  });

  it('localizes all backend pool inventory statuses without exposing raw English keys', async () => {
    client.setQueryData(remoteMailboxKeys.adminInventory({ page: 1, perPage: 20 }), {
      items: [
        { id: 1, address: 'a@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'available' },
        { id: 2, address: 'b@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'assigned' },
        { id: 3, address: 'c@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'quarantine' },
        { id: 4, address: 'd@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'expired' },
        { id: 5, address: 'e@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'retired' },
        { id: 6, address: 'f@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'reading' },
        { id: 7, address: 'g@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'handover' },
        { id: 8, address: 'h@outlook.test', provider_kind: 'microsoft_graph', inventory_status: 'revoking' }
      ].map((row) => ({ ...row, pool_id: 1, access_mode: 'pool', status: 'healthy' })),
      page: 1,
      per_page: 20,
      total: 8,
      total_pages: 1
    });
    await render(AdminRemotePoolsPage);
    const body = container.querySelector('tbody')?.textContent || '';
    expect(body).toContain('可用');
    expect(body).toContain('已租出');
    expect(body).toContain('隔离中');
    expect(body).toContain('已过期');
    expect(body).toContain('已下线');
    expect(body).toContain('读取中');
    expect(body).toContain('交接中');
    expect(body).toContain('撤销中');
    expect(body).not.toMatch(/\b(available|assigned|quarantine|expired|retired|reading|handover|revoking)\b/);
  });

  it('does not fetch /api/admin/mail-planes for unseeded inventory-only admin and fetches version after switching to supply', async () => {
    const manager = (permission: string) => ({
      user: { role: 'admin', enabled: true, admin_permissions: [permission] }
    });
    // 清空未预填缓存，验证 inventory-only 管理员冷启动零调用 /api/admin/mail-planes。
    client.removeQueries({ queryKey: queryKeys.admin.mailPlanes });
    client.removeQueries({ queryKey: queryKeys.mailPlanes });
    client.setQueryData(queryKeys.me, manager('inventory'));
    getPlanes.mockImplementation(() => success({ ...settings, version: 7 }));

    await render();
    expect(getPlanes).not.toHaveBeenCalled();

    // 切换为 supply 管理员后主动拉取 /api/admin/mail-planes 并拿到 version=7。
    act(() => client.setQueryData(queryKeys.me, manager('supply')));
    await settle();
    expect(getPlanes).toHaveBeenCalledTimes(1);
    expect(client.getQueryData<{ version?: number }>(queryKeys.admin.mailPlanes)?.version).toBe(7);
  });
});
