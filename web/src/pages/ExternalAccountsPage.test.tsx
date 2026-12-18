import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { toast } from 'sonner';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteMailboxKeys } from '../features/remote-mailbox/remoteMailboxApi';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { ExternalAccountsPage } from './ExternalAccountsPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

describe('ExternalAccountsPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true,
      families: [
        { family: 'outlook', sell_enabled: true, bind_enabled: true, reclaim_hours: 24 },
        { family: 'gmail', sell_enabled: false, bind_enabled: true, reclaim_hours: 0 },
        { family: 'icloud', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 }
      ]
    });
    client.setQueryData(remoteMailboxKeys.connections('gmail'), [
      {
        id: 1,
        access_mode: 'self_bound',
        provider_kind: 'gmail_imap',
        address: 'alpha@gmail.com',
        display_name: 'Alpha Gmail',
        status: 'healthy',
        note: 'primary'
      }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      {
        id: 2,
        access_mode: 'self_bound',
        provider_kind: 'microsoft_graph',
        address: 'beta@outlook.com',
        status: 'reauthorization_required',
        last_error: 'Token expired'
      },
      {
        id: 3,
        access_mode: 'pool',
        provider_kind: 'microsoft_graph',
        address: 'rented-pool@outlook.com',
        status: 'healthy'
      }
    ]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    { bulk: false, partial: false }, { bulk: true, partial: false },
    { bulk: false, partial: true }, { bulk: true, partial: true }
  ])('shows import progress without reporting success (bulk=$bulk, partial=$partial)', async ({ bulk, partial }) => {
    vi.clearAllMocks();
    const connections = client.getQueryData(remoteMailboxKeys.connections('outlook'));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const ok = (data: unknown) => Response.json({ success: true, data });
      if (path.includes('/bulk-sync?')) return ok({ results: [{ connection_id: 2, status: partial ? 'error' : 'storage_exhausted', imported: 7 }] });
      if (partial && path.includes('/2/sync?')) return Response.json({
        success: false, error: 'Sync interrupted', data: { complete: false, stopped_reason: 'incomplete', imported: 7 }
      }, { status: 400 });
      if (path.includes('/2/sync?')) return ok({ status: 'healthy', complete: false, stopped_reason: 'storage_exhausted', imported: 7 });
      if (path.includes('/remote-connections?')) return ok(connections);
      return ok([]);
    }));
    await act(async () => {
      root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>);
    });
    if (bulk) act(() => container.querySelector<HTMLInputElement>('tbody input[type="checkbox"]')!.click());
    const buttons = container.querySelectorAll<HTMLButtonElement>(bulk ? '.toolbar-selection-actions button' : 'tbody button');
    const sync = Array.from(buttons).find((button) => button.textContent?.trim() === '同步');
    expect(sync).toBeTruthy();
    await act(async () => { sync!.click(); });
    if (!partial) expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('空间'));
    expect(partial && !bulk ? toast.error : toast.warning).toHaveBeenCalledWith(expect.stringContaining('7'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('switches enabled provider tabs, isolates Outlook credential refresh, supports selection and pagination', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    // 默认在 Outlook Tab：展示自绑 Outlook（不混入号池与 Gmail），且展示 Outlook 专属「刷新凭证」
    expect(container.textContent).toContain('beta@outlook.com');
    expect(container.textContent).not.toContain('rented-pool@outlook.com');
    expect(container.textContent).not.toContain('alpha@gmail.com');
    expect(container.textContent).toContain('Token expired');
    expect(container.textContent).toContain('刷新凭证');
    expect(container.textContent).not.toContain('尚未托管');

    // 未勾选时第二行批量操作栏也常驻展示（已选 0 项），勾选后自动切为激活态且不替换第一行常规控件
    const idleSelectionRow = container.querySelector('.external-toolbar-box .toolbar-selection-row');
    expect(idleSelectionRow?.textContent).toContain('已选 0 项');
    const rowCheckbox = container.querySelector<HTMLInputElement>('tbody input[type="checkbox"]')!;
    act(() => {
      rowCheckbox.click();
    });
    const activeToolbar = container.querySelector('.external-toolbar-box.is-selection-mode');
    expect(activeToolbar?.querySelector('.console-list-toolbar-row input[type="search"]')).toBeTruthy();
    expect(activeToolbar?.querySelector('.console-list-toolbar-row')?.textContent).toContain('导入账号');
    const selectionRow = activeToolbar?.querySelector('.toolbar-selection-row');
    expect(selectionRow?.textContent).toContain('已选 1 项');
    expect(selectionRow?.textContent).toContain('导出凭据');
    expect(container.querySelector('.external-table-box .external-bulk-bar')).toBeNull();

    // 统一分页器展示「总计：1」
    const pagination = container.querySelector('nav.pagination');
    expect(pagination?.textContent).toContain('总计：1');

    // 切换到 Gmail Tab：只展示 Gmail 账号，并隐藏 Outlook 专属「刷新凭证」
    const gmailTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) =>
      tab.textContent?.includes('Gmail')
    )!;
    expect(gmailTab).toBeTruthy();
    await act(async () => {
      gmailTab.click();
    });
    expect(container.textContent).toContain('alpha@gmail.com');
    expect(container.textContent).not.toContain('beta@outlook.com');
    expect(container.textContent).not.toContain('刷新凭证');

    // 搜索过滤
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'nomatch');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).not.toContain('alpha@gmail.com');
  });

  it('creates a first provider group and shared tag, edits self-bound labels, searches locally and confirms unlinking', async () => {
    const key = remoteMailboxKeys.connections('outlook');
    const account = { id: 4, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'box@example.test', status: 'healthy' };
    const group = { id: 21, family: 'outlook', name: 'Orders' };
    const tag = { id: 7, name: 'Returns' };
    let grouped = false;
    let tagged = false;
    let assigned = false;
    const connections = () => [{ ...account, group_id: assigned && grouped ? group.id : null, tags: assigned && tagged ? [tag] : [] }];
    const writes: Array<[string, unknown]> = [];
    client.setQueryData(key, []);
    vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
      const verb = init.method ?? 'GET';
      if (verb !== 'GET') writes.push([path, init.body ? JSON.parse(String(init.body)) : null]);
      const ok = (data: unknown) => Response.json({ success: true, data });
      if (path === '/api/remote-connection-groups?family=outlook') return ok(grouped ? [group, { ...group, id: 22, family: 'gmail', name: 'Other family' }] : []);
      if (path === '/api/remote-connection-tags' && verb === 'GET') return ok(tagged ? [tag] : []);
      if (path === '/api/remote-connection-groups' && verb === 'POST') { grouped = true; return ok(group); }
      if (path === '/api/remote-connection-tags' && verb === 'POST') { tagged = true; return ok(tag); }
      if (path === '/api/remote-connections/4?family=outlook' && verb === 'PATCH') { assigned = true; return ok(connections()[0]); }
      if (path === '/api/remote-connection-groups/21' && verb === 'DELETE') { grouped = false; return ok({ ok: true }); }
      if (path === '/api/remote-connection-tags/7' && verb === 'DELETE') { tagged = false; return ok({ ok: true }); }
      if (path === '/api/remote-connections?family=outlook') return ok(connections());
      if (path === '/api/remote-connections?family=gmail') return ok([]);
      throw new Error(`Unexpected request: ${path}`);
    }));
    async function click(label: string, scope: ParentNode = document) {
      const item = [...scope.querySelectorAll<HTMLElement>('button,[role="option"]')].find((el) =>
        el.title === label || el.getAttribute('aria-label') === label || el.textContent?.trim() === label);
      expect(item, label).toBeTruthy();
      await act(async () => item!.click());
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    function type(selector: string, value: string) {
      const input = document.querySelector<HTMLInputElement>(selector)!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await click('分组与标签');
    type('[aria-label="新建分组"]', ' Orders ');
    await click('添加分组');
    expect(document.body.textContent).not.toContain('Other family');
    type('[aria-label="新建标签"]', 'Returns');
    await click('添加标签');
    expect(writes).toEqual([
      ['/api/remote-connection-groups', { family: 'outlook', name: 'Orders' }],
      ['/api/remote-connection-tags', { name: 'Returns' }]
    ]);
    await click('关闭', document.querySelector('[role="dialog"]')!);
    await act(async () => { client.setQueryData(key, connections()); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await click('备注与标签', container.querySelector('tbody')!);
    await click('选择分组');
    expect(document.body.textContent).not.toContain('Other family');
    await click('Orders');
    act(() => document.querySelector<HTMLInputElement>('.remote-tag-checklist input')!.click());
    await click('保存', document.querySelector('.remote-meta-panel')!);
    expect(writes[2]).toEqual(['/api/remote-connections/4?family=outlook', expect.objectContaining({ group_id: 21, tag_ids: [7] })]);
    for (const name of ['orders', 'returns']) {
      type('input[type="search"]', name);
      expect(container.textContent).toContain(account.address);
    }
    type('input[type="search"]', '');
    await click('分组与标签');
    await click('删除分组 Orders');
    expect(document.body.textContent).toContain('不会删除连接');
    await click('取消', document.querySelector('[role="alertdialog"]')!);
    expect(writes).toHaveLength(3);
    await click('删除分组 Orders');
    await click('删除', document.querySelector('[role="alertdialog"]')!);
    await click('删除标签 Returns');
    expect(document.body.textContent).toContain('影响所有服务商');
    await click('删除', document.querySelector('[role="alertdialog"]')!);
    expect(writes.slice(3)).toEqual([['/api/remote-connection-groups/21', null], ['/api/remote-connection-tags/7', null]]);
    expect(container.textContent).toContain(account.address);
    expect(container.textContent).not.toMatch(/Orders|Returns/);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes('q='))).toBe(false);
  });

  it('hides provider tab when administrator disables bind_enabled', async () => {
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true,
      families: [
        { family: 'outlook', sell_enabled: true, bind_enabled: true, reclaim_hours: 24 },
        { family: 'gmail', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 }
      ]
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    const tabLabels = Array.from(container.querySelectorAll('[role="tab"]')).map((el) => el.textContent || '');
    expect(tabLabels.some((label) => label.includes('Outlook'))).toBe(true);
    expect(tabLabels.some((label) => label.includes('Gmail'))).toBe(false);
  });

  it('keeps a single primary CTA and table headers in empty state under the three-section shell', async () => {
    client.setQueryData(remoteMailboxKeys.connections('outlook'), []);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    expect(container.querySelector('.external-page-card')).toBeTruthy();
    expect(container.querySelector('.external-toolbar-box')).toBeTruthy();
    expect(container.querySelector('.external-table-box')).toBeTruthy();
    expect(container.querySelector('.external-pager-bar')).toBeTruthy();
    // 空态下保留表头且单屏仅一个「导入账号」主按钮，不重复堆砌第二套按钮
    expect(container.querySelectorAll('thead th').length).toBeGreaterThanOrEqual(4);
    const importButtons = Array.from(container.querySelectorAll('button')).filter((btn) =>
      btn.textContent?.includes('导入账号')
    );
    expect(importButtons.length).toBe(1);
    expect(container.textContent).toContain('还没有导入 Outlook 账号');
  });

  it('hides go-to-advanced button when advanced plane is closed or no families are enabled, and uses clean disabled copy', async () => {
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: false,
      families: [
        { family: 'outlook', sell_enabled: false, bind_enabled: true, reclaim_hours: 24 },
        { family: 'gmail', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 }
      ]
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });
    expect(container.textContent).not.toContain('去高级邮箱读信');

    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true,
      families: [
        { family: 'outlook', sell_enabled: false, bind_enabled: false, reclaim_hours: 24 },
        { family: 'gmail', sell_enabled: false, bind_enabled: false, reclaim_hours: 0 }
      ]
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });
    expect(container.textContent).not.toContain('去高级邮箱读信');
    expect(container.textContent).not.toContain('号池与平台管理');
    expect(container.textContent).toContain('请联系管理员在管理后台开启外部自绑接入后再使用');
  });
});
