import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { toast } from 'sonner';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteMailboxKeys } from '../features/remote-mailbox/remoteMailboxApi';
import type { RemoteConnection } from '../features/remote-mailbox/types';
import { runDeleteRowsEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { waitForAlertDialogUnmount } from '../test/modalHelpers';
import { ExternalAccountsPage } from './ExternalAccountsPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('../lib/feedback', () => ({
  notifySuccess: vi.fn(),
  runDeleteEffect: vi.fn().mockResolvedValue(undefined),
  runDeleteRowsEffect: vi.fn().mockResolvedValue(undefined)
}));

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
    client.setQueryData(remoteMailboxKeys.groups('outlook'), []);
    client.setQueryData(remoteMailboxKeys.groups('gmail'), []);
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), []);
    client.setQueryData(remoteMailboxKeys.refreshJobs('gmail'), []);
    client.setQueryData(remoteMailboxKeys.importJobs('outlook'), []);
    client.setQueryData(remoteMailboxKeys.importJobs('gmail'), []);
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

  async function clickLabel(label: string, scope: ParentNode = document) {
    const item = [...scope.querySelectorAll<HTMLElement>('button,[role="option"],[role="tab"]')].find(
      (el) =>
        el.title === label ||
        el.getAttribute('aria-label') === label ||
        el.textContent?.trim() === label
    );
    expect(item, label).toBeTruthy();
    await act(async () => {
      item!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function typeInput(selector: string, value: string) {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    expect(input, selector).toBeTruthy();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it.each([
    { partial: false },
    { partial: true }
  ])('shows inline single-row refresh import progress without reporting success (partial=$partial)', async ({ partial }) => {
    vi.clearAllMocks();
    const connections = client.getQueryData(remoteMailboxKeys.connections('outlook'));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const ok = (data: unknown) => Response.json({ success: true, data });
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
    // 第一行为 beta@outlook.com (id=2)，行内按钮文案统一为「刷新」
    const buttons = container.querySelectorAll<HTMLButtonElement>('tbody button');
    const refreshBtn = Array.from(buttons).find((button) => button.textContent?.trim() === '刷新');
    expect(refreshBtn).toBeTruthy();
    await act(async () => { refreshBtn!.click(); });
    if (!partial) expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('空间'));
    expect(partial ? toast.error : toast.warning).toHaveBeenCalledWith(expect.stringContaining('7'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('defaults to all providers when multiple families are enabled, shows badges, and switches cleanly between Outlook and Gmail', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    // 默认在「全部服务商」视图：合并展示自绑 Outlook 与 Gmail（排除号池），每行带服务商徽章
    expect(container.textContent).toContain('beta@outlook.com');
    expect(container.textContent).toContain('alpha@gmail.com');
    expect(container.textContent).not.toContain('rented-pool@outlook.com');
    expect(container.textContent).toContain('Token expired');
    expect(container.textContent).not.toContain('去高级邮箱读信');
    const badges = Array.from(container.querySelectorAll('tbody .external-provider-badge')).map((el) => el.textContent?.trim());
    expect(badges).toEqual(['Outlook', 'Gmail']);

    // 未勾选时工具栏按所有自绑账号计数；号池不参与刷新。
    expect(container.querySelector('.external-more-trigger')).toBeNull();
    const row1Buttons = Array.from(container.querySelectorAll('.external-toolbar-right button')).map((btn) =>
      btn.textContent?.trim()
    );
    expect(row1Buttons).toEqual(['刷新全部 (2)', '分组与标签', '批量导入', '导入账号']);

    // 勾选后发起入口只在底部轻浮层出现。
    expect(container.querySelector('.bulk-dock')).toBeNull();
    const rowCheckbox = container.querySelector<HTMLInputElement>('tbody input[type="checkbox"]')!;
    act(() => {
      rowCheckbox.click();
    });
    const bulkDock = container.querySelector('.bulk-dock');
    expect(bulkDock?.textContent).toContain('1');
    expect(bulkDock?.textContent).toContain('项已选');
    expect(rowCheckbox.checked).toBe(true);
    expect(container.querySelector('.external-bulk-refresh-trigger')).toBeNull();
    expect(bulkDock?.textContent).toContain('刷新所选 (1)');
    expect(bulkDock?.textContent).not.toContain('同步刷新');
    expect(bulkDock?.textContent).toContain('分组 / 标签');
    expect(bulkDock?.textContent).toContain('导出凭据');
    expect(bulkDock?.textContent).toContain('删除');

    // 统一分页器展示「总计：2」
    const pagination = container.querySelector('nav.pagination');
    expect(pagination?.textContent).toContain('总计：2');

    // 打开服务商下拉确认首项为「全部服务商 (2)」，切换到 Gmail 后只展示 Gmail
    const providerTrigger = container.querySelector<HTMLButtonElement>('.external-provider-filter button[role="combobox"]')!;
    expect(providerTrigger.textContent).toContain('全部服务商 (2)');
    act(() => {
      providerTrigger.click();
    });
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]'));
    expect(options.map((el) => el.textContent?.trim())).toEqual(['全部服务商 (2)', 'Outlook (1)', 'Gmail (1)']);
    const gmailOption = options.find((opt) => opt.textContent?.includes('Gmail'))!;
    await act(async () => {
      gmailOption.click();
    });
    expect(container.textContent).toContain('alpha@gmail.com');
    expect(container.textContent).not.toContain('beta@outlook.com');
    expect(container.querySelectorAll('.external-provider-badge').length).toBe(0);
    const gmailRow1Buttons = Array.from(container.querySelectorAll('.external-toolbar-right button')).map((btn) =>
      btn.textContent?.trim()
    );
    expectSelectionCleared();
    expect(gmailRow1Buttons).toEqual(['刷新 Gmail (1)', '分组与标签', '批量导入', '导入账号']);

    // 即使匹配该服务商的所有账号，关键词仍优先于服务商决定刷新范围文案。
    typeInput('input[type="search"]', 'alpha');
    expect(container.querySelector('.external-bulk-refresh-trigger')?.textContent?.trim()).toBe('刷新筛选结果 (1)');
    typeInput('input[type="search"]', 'nomatch');
    expect(container.textContent).not.toContain('alpha@gmail.com');
    const noMatches = container.querySelector<HTMLButtonElement>('.external-bulk-refresh-trigger')!;
    expect(noMatches.textContent?.trim()).toBe('刷新筛选结果 (0)');
    expect(noMatches.disabled).toBe(true);
  });

  it('creates a first provider group and shared tag, switches group families inside dialog, edits self-bound labels, searches locally and confirms unlinking', async () => {
    const key = remoteMailboxKeys.connections('outlook');
    const account = { id: 4, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'box@example.test', status: 'healthy' };
    const group = { id: 21, family: 'outlook', name: 'Orders' };
    const gmailGroup = { id: 31, family: 'gmail', name: 'GmailVip' };
    const tag = { id: 7, name: 'Returns' };
    let grouped = false;
    let gmailGrouped = false;
    let tagged = false;
    let assigned = false;
    const connections = () => [{ ...account, group_id: assigned && grouped ? group.id : null, tags: assigned && tagged ? [tag] : [] }];
    const writes: Array<[string, unknown]> = [];
    client.setQueryData(key, []);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), []);
    vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
      const verb = init.method ?? 'GET';
      if (verb !== 'GET') writes.push([path, init.body ? JSON.parse(String(init.body)) : null]);
      const ok = (data: unknown) => Response.json({ success: true, data });
      if (path === '/api/remote-connection-groups?family=outlook') return ok(grouped ? [group, { ...group, id: 22, family: 'gmail', name: 'Other family' }] : []);
      if (path === '/api/remote-connection-groups?family=gmail') return ok(gmailGrouped ? [gmailGroup] : []);
      if (path === '/api/remote-connection-tags' && verb === 'GET') return ok(tagged ? [tag] : []);
      if (path === '/api/remote-connection-groups' && verb === 'POST') {
        const body = JSON.parse(String(init.body));
        if (body.family === 'gmail') {
          gmailGrouped = true;
          return ok(gmailGroup);
        }
        grouped = true;
        return ok(group);
      }
      if (path === '/api/remote-connection-tags' && verb === 'POST') { tagged = true; return ok(tag); }
      if (path === '/api/remote-connections/4?family=outlook' && verb === 'PATCH') { assigned = true; return ok(connections()[0]); }
      if (path === '/api/remote-connection-groups/21' && verb === 'DELETE') { grouped = false; return ok({ ok: true }); }
      if (path === '/api/remote-connection-tags/7' && verb === 'DELETE') { tagged = false; return ok({ ok: true }); }
      if (path === '/api/remote-connections?family=outlook') return ok(connections());
      if (path === '/api/remote-connections?family=gmail') return ok([]);
      throw new Error(`Unexpected request: ${path}`);
    }));

    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    // 直接点击工具栏中的「分组与标签」
    await clickLabel('分组与标签');
    typeInput('[aria-label="新建分组"]', ' Orders ');
    await clickLabel('添加分组');
    expect(document.body.textContent).not.toContain('Other family');

    // 在弹窗内使用 SelectDropdown 切换分组所属服务商到 Gmail 并添加分组，无需关闭弹窗
    const labelsDialog = document.querySelector('[role="dialog"]')!;
    expect(labelsDialog.querySelector('[role="tab"]')).toBeNull();
    await clickLabel('切换分组所属服务商', labelsDialog);
    await clickLabel('Gmail');
    typeInput('[aria-label="新建分组"]', 'GmailVip');
    await clickLabel('添加分组');

    typeInput('[aria-label="新建标签"]', 'Returns');
    await clickLabel('添加标签');
    expect(writes).toEqual([
      ['/api/remote-connection-groups', { family: 'outlook', name: 'Orders' }],
      ['/api/remote-connection-groups', { family: 'gmail', name: 'GmailVip' }],
      ['/api/remote-connection-tags', { name: 'Returns' }]
    ]);
    await clickLabel('关闭', document.querySelector('[role="dialog"]')!);
    await act(async () => { client.setQueryData(key, connections()); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await clickLabel('备注与标签', container.querySelector('tbody')!);
    await clickLabel('选择分组');
    expect(document.body.textContent).not.toContain('Other family');
    await clickLabel('Orders');
    act(() => document.querySelector<HTMLInputElement>('.remote-tag-checklist input')!.click());
    await clickLabel('保存', document.querySelector('.remote-meta-panel')!);
    expect(writes[3]).toEqual(['/api/remote-connections/4?family=outlook', expect.objectContaining({ group_id: 21, tag_ids: [7] })]);
    for (const name of ['orders', 'returns']) {
      typeInput('input[type="search"]', name);
      expect(container.textContent).toContain(account.address);
    }
    typeInput('input[type="search"]', '');
    await clickLabel('分组与标签');
    await clickLabel('删除分组 Orders');
    expect(document.body.textContent).toContain('不会删除连接');
    await clickLabel('取消', document.querySelector('[role="alertdialog"]')!);
    expect(writes).toHaveLength(4);
    await clickLabel('删除分组 Orders');
    await clickLabel('删除', document.querySelector('[role="alertdialog"]')!);
    await clickLabel('删除标签 Returns');
    expect(document.body.textContent).toContain('影响所有服务商');
    await clickLabel('删除', document.querySelector('[role="alertdialog"]')!);
    expect(writes.slice(4)).toEqual([['/api/remote-connection-groups/21', null], ['/api/remote-connection-tags/7', null]]);
    expect(container.textContent).toContain(account.address);
    expect(container.textContent).not.toMatch(/Orders|Returns/);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes('q='))).toBe(false);
  });

  // 将原有的一对 Outlook / Gmail 账号推到第二页，第一页的 10 个账号也能命中 primary 搜索。
  function prependOutlookPage() {
    const firstPage = Array.from({ length: 10 }, (_, idx) => ({
      id: 100 + idx,
      access_mode: 'self_bound',
      provider_kind: 'microsoft_graph',
      address: `user${idx + 1}@outlook.com`,
      status: 'healthy',
      note: 'primary'
    }));
    client.setQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('outlook'), (rows) => [
      ...firstPage, ...(rows ?? [])
    ]);
    return firstPage.map((row) => row.id);
  }

  function togglePageSelection() {
    act(() => container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!.click());
  }

  function expectSelectionCleared() {
    expect(container.querySelector('tbody input[type="checkbox"]:checked')).toBeNull();
    const header = container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!;
    expect(header.checked).toBe(false);
    expect(header.indeterminate).toBe(false);
    expect(container.querySelector('.bulk-dock')).toBeNull();
  }

  async function selectMixedSecondPage() {
    togglePageSelection();
    expect(container.querySelectorAll('tbody input:checked')).toHaveLength(10);
    await clickLabel('2', container.querySelector('nav.pagination')!);
    expectSelectionCleared();
    togglePageSelection();
    expect(Array.from(container.querySelectorAll('tbody input:checked'), (box) => box.getAttribute('aria-label')))
      .toEqual(['beta@outlook.com', 'alpha@gmail.com']);
  }

  it('bulk assigns groups and tags across mixed Outlook and Gmail rows without overwriting other metadata', async () => {
    vi.clearAllMocks();
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      {
        id: 2,
        access_mode: 'self_bound',
        provider_kind: 'microsoft_graph',
        address: 'beta@outlook.com',
        status: 'healthy',
        tags: [{ id: 10, owner_id: 1, name: 'Existing' }]
      }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), [
      {
        id: 1,
        access_mode: 'self_bound',
        provider_kind: 'gmail_imap',
        address: 'alpha@gmail.com',
        status: 'healthy',
        tags: []
      }
    ]);
    client.setQueryData(remoteMailboxKeys.groups('outlook'), [{ id: 21, owner_id: 1, family: 'outlook', name: 'OutGroup', sort_order: 0 }]);
    client.setQueryData(remoteMailboxKeys.groups('gmail'), [{ id: 31, owner_id: 1, family: 'gmail', name: 'GmGroup', sort_order: 0 }]);
    client.setQueryData(remoteMailboxKeys.tags(), [
      { id: 10, owner_id: 1, name: 'Existing' },
      { id: 11, owner_id: 1, name: 'VIP' }
    ]);

    const bulkCalls: Array<[string, Record<string, unknown>]> = [];
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const ok = (data: unknown) => Response.json({ success: true, data });
      if (init?.method === 'POST' && path.includes('/remote-connections/bulk-meta')) {
        const body = JSON.parse(String(init.body));
        bulkCalls.push([path, body]);
        return ok({
          results: (body.connection_ids as number[]).map((id) => ({ connection_id: id, status: 'updated' }))
        });
      }
      if (path.includes('/remote-connections?family=outlook')) return ok(client.getQueryData(remoteMailboxKeys.connections('outlook')));
      if (path.includes('/remote-connections?family=gmail')) return ok(client.getQueryData(remoteMailboxKeys.connections('gmail')));
      return ok([]);
    }));

    prependOutlookPage();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await selectMixedSecondPage();
    await clickLabel('分组 / 标签', container.querySelector('.bulk-dock')!);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Outlook 1 · Gmail 1');

    // 选择 Outlook 分组 = OutGroup，Gmail 分组 = 清除分组
    await clickLabel('Outlook 分组', dialog);
    await clickLabel('OutGroup');
    await clickLabel('Gmail 分组', dialog);
    await clickLabel('清除分组');

    // 选择标签模式 = 追加标签，并勾选 VIP
    await clickLabel('追加标签', dialog);
    const vipCheckbox = Array.from(dialog.querySelectorAll<HTMLLabelElement>('.bulk-labels-tag-chip'))
      .find((el) => el.textContent?.includes('VIP'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(vipCheckbox).toBeTruthy();
    act(() => vipCheckbox!.click());

    await clickLabel('应用到 2 个账号', dialog);

    expect(bulkCalls).toEqual([
      ['/api/remote-connections/bulk-meta?family=outlook', { connection_ids: [2], group_id: 21, tag_mode: 'add', tag_ids: [11] }],
      ['/api/remote-connections/bulk-meta?family=gmail', { connection_ids: [1], clear_group: true, tag_mode: 'add', tag_ids: [11] }]
    ]);
    // 确认不会携带 display_name / note / proxy_url 覆盖用户原字段
    for (const [, body] of bulkCalls) {
      expect(body).not.toHaveProperty('display_name');
      expect(body).not.toHaveProperty('note');
      expect(body).not.toHaveProperty('proxy_url');
    }
    expect(toast.success).toHaveBeenCalled();
  });

  function stubBulkRequests() {
    const calls: Array<[string, unknown]> = [];
    const outlookList = client.getQueryData(remoteMailboxKeys.connections('outlook'));
    const gmailList = client.getQueryData(remoteMailboxKeys.connections('gmail'));
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const ok = (data: unknown) => Response.json({ success: true, data });
      if (init?.method === 'POST') {
        const parsedBody = init.body ? JSON.parse(String(init.body)) : null;
        calls.push([path, parsedBody]);
        if (path === '/api/remote-connections/refresh-jobs') {
          const fam = parsedBody.family;
          return ok({
            id: fam === 'outlook' ? 101 : 102,
            family: fam,
            status: 'completed',
            total: parsedBody.connection_ids.length,
            succeeded: parsedBody.connection_ids.length,
            failed: 0,
            concurrency: 20
          });
        }
        if (path.includes('/bulk-delete?family=outlook')) return ok({ results: [{ connection_id: 2, status: 'deleted' }] });
        if (path.includes('/bulk-delete?family=gmail')) return ok({ results: [{ connection_id: 1, status: 'deleted' }] });
      }
      if (path.includes('/remote-connections/refresh-jobs')) return ok([]);
      if (path.includes('/remote-connections/refresh-logs')) return ok([]);
      if (path.includes('/remote-connections?family=outlook')) return ok(outlookList);
      if (path.includes('/remote-connections?family=gmail')) return ok(gmailList);
      return ok([]);
    }));

    return calls;
  }

  it('refreshes only checked accounts on the current page directly, split by family', async () => {
    prependOutlookPage();
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await selectMixedSecondPage();
    expect(container.querySelector('.external-bulk-refresh-trigger')).toBeNull();
    expect(calls).toHaveLength(0);
    await clickLabel('刷新所选 (2)', container.querySelector('.bulk-dock')!);
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual(['/api/remote-connections/refresh-jobs', { family: 'outlook', only_failed: false, connection_ids: [2] }]);
    expect(calls).toContainEqual(['/api/remote-connections/refresh-jobs', { family: 'gmail', only_failed: false, connection_ids: [1] }]);
  });

  it('does not refresh unchecked rows or submit an empty provider job for a partial selection', async () => {
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    act(() => container.querySelector<HTMLInputElement>('tbody input[aria-label="alpha@gmail.com"]')!.click());
    await clickLabel('刷新所选 (1)', container.querySelector('.bulk-dock')!);
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    expect(calls).toEqual([
      ['/api/remote-connections/refresh-jobs', { family: 'gmail', only_failed: false, connection_ids: [1] }]
    ]);
  });

  it('bulk deletes only the current page after confirmation, split by family', async () => {
    prependOutlookPage();
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await selectMixedSecondPage();
    await clickLabel('删除', container.querySelector('.bulk-dock')!);
    expect(calls).toHaveLength(0);
    await clickLabel('批量删除', document.querySelector('[role="alertdialog"]')!);
    expect(calls).toEqual([
      ['/api/remote-connections/bulk-delete?family=outlook', { connection_ids: [2] }],
      ['/api/remote-connections/bulk-delete?family=gmail', { connection_ids: [1] }]
    ]);
  });

  it('shows only the newly checked page in the export confirmation without exporting anything', async () => {
    prependOutlookPage();
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await selectMixedSecondPage();
    await clickLabel('导出凭据', container.querySelector('.bulk-dock')!);
    const summary = document.querySelector('[role="dialog"] p')?.textContent;
    expect(summary).toContain('已选 2 个');
    expect(summary).toMatch(/Outlook.*\(1\).*Gmail.*\(1\)/);
    expect(calls).toHaveLength(0);
  });

  it('intersects provider group and status in both the confirmation and the submitted IDs', async () => {
    client.setQueryData(remoteMailboxKeys.groups('outlook'), [
      { id: 21, owner_id: 1, family: 'outlook', name: 'Orders', sort_order: 0 }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { id: 2, provider_kind: 'microsoft_graph', address: 'a@example.test', status: 'error', group_id: 21 },
      { id: 3, provider_kind: 'microsoft_graph', address: 'b@example.test', status: 'healthy', group_id: 21 },
      { id: 4, provider_kind: 'microsoft_graph', address: 'c@example.test', status: 'error', group_id: null }
    ]);
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await clickLabel('按分组筛选');
    await clickLabel('Outlook · Orders', document.querySelector('[role="listbox"]')!);
    await clickLabel('状态', container.querySelector('.external-toolbar-left')!);
    await clickLabel('异常', document.querySelector('[role="listbox"]')!);
    await clickLabel('刷新筛选结果 (1)');
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('Outlook · Orders · 异常');
    expect(confirm.textContent).not.toContain('全部服务商');
    expect(calls).toHaveLength(0);
    await clickLabel('确认刷新', confirm);
    expect(calls).toEqual([
      ['/api/remote-connections/refresh-jobs', { family: 'outlook', only_failed: false, connection_ids: [2] }]
    ]);
  });

  it('confirms one provider without submitting the other provider or a pooled ID', async () => {
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await clickLabel('外部邮箱服务筛选');
    await clickLabel('Outlook (1)', document.querySelector('[role="listbox"]')!);
    await clickLabel('刷新 Outlook (1)', container.querySelector('.external-toolbar-right')!);
    expect(calls).toHaveLength(0);
    await clickLabel('确认刷新', document.querySelector('[role="alertdialog"]')!);
    expect(calls).toEqual([
      ['/api/remote-connections/refresh-jobs', { family: 'outlook', only_failed: false, connection_ids: [2] }]
    ]);
  });

  it.each([
    { search: '', label: '刷新全部 (12)', secondPageCount: 2 },
    { search: 'primary', label: '刷新筛选结果 (11)', secondPageCount: 1 }
  ])('confirms $label before posting every matching ID across pages', async ({ search, label, secondPageCount }) => {
    const firstPageIds = prependOutlookPage();
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    if (search) typeInput('input[type="search"]', search);
    await clickLabel('2', container.querySelector('nav.pagination')!);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(secondPageCount);
    expect(container.querySelector('.external-bulk-refresh-trigger')?.textContent?.trim()).toBe(label);
    await clickLabel(label, container.querySelector('.external-toolbar-right')!);
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('确认刷新');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(calls).toHaveLength(0);
    await clickLabel('取消', confirm);
    expect(calls).toHaveLength(0);

    await clickLabel(label, container.querySelector('.external-toolbar-right')!);
    await clickLabel('确认刷新', document.querySelector('[role="alertdialog"]')!);
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual(['/api/remote-connections/refresh-jobs', {
      family: 'outlook', only_failed: false, connection_ids: search ? firstPageIds : [...firstPageIds, 2]
    }]);
    expect(calls).toContainEqual(['/api/remote-connections/refresh-jobs', {
      family: 'gmail', only_failed: false, connection_ids: [1]
    }]);
  });

  it('keeps a single page selector outside mobile cards and shares its selection with the table', async () => {
    prependOutlookPage();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    const toggle = container.querySelector<HTMLInputElement>('.external-mobile-select-page input')!;
    const cards = container.querySelectorAll('.data-table-mobile-card');
    expect(cards).toHaveLength(10);
    expect(cards[0].querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    act(() => toggle.click());
    expect(container.querySelectorAll('tbody input:checked')).toHaveLength(10);
    act(() => cards[0].querySelector<HTMLInputElement>('input')!.click());
    expect(toggle.indeterminate).toBe(true);
    expect(container.querySelector('.bulk-dock')?.textContent).toContain('刷新所选 (9)');
    await clickLabel('2', container.querySelector('nav.pagination')!);
    expectSelectionCleared();
    expect(toggle.indeterminate).toBe(false);
  });

  it('does not submit a replaced account even if the confirmation count is unchanged', async () => {
    const calls = stubBulkRequests();
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await clickLabel('刷新全部 (2)');
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('包含所有分页');
    await act(async () => {
      client.setQueryData(remoteMailboxKeys.connections('gmail'), [
        { id: 444, access_mode: 'self_bound', address: 'new@example.test', provider_kind: 'gmail_imap', status: 'healthy' }
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(confirm.textContent).toContain('邮箱名单已变化');
    await clickLabel('确认刷新', confirm);
    expect(calls).toHaveLength(0);
  });

  it('never treats a partial provider list as all accounts', async () => {
    client.removeQueries({ queryKey: remoteMailboxKeys.connections('gmail') });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: false }, { status: 503 })));
    await act(async () => {
      root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(client.getQueryState(remoteMailboxKeys.connections('gmail'))?.status).toBe('error');
    const trigger = container.querySelector<HTMLButtonElement>('.external-bulk-refresh-trigger')!;
    expect(trigger.disabled).toBe(true);
    expect(trigger.textContent).not.toContain('(1)');
    act(() => trigger.click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('disables refresh all when a provider has no data and its first request is paused', async () => {
    const key = remoteMailboxKeys.connections('gmail');
    client.removeQueries({ queryKey: key });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: [] })));
    onlineManager.setOnline(false);
    try {
      await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
      expect(client.getQueryState(key)?.fetchStatus).toBe('paused');
      expect(container.querySelector<HTMLButtonElement>('.external-bulk-refresh-trigger')!.disabled).toBe(true);
      expect(container.textContent).not.toContain('刷新全部 (1)');
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
  });

  it('resets to page one rather than the last page of the new provider', async () => {
    prependOutlookPage();
    client.setQueryData(remoteMailboxKeys.connections('gmail'), Array.from({ length: 10 }, (_, i) => ({
      id: 300 + i, access_mode: 'self_bound', provider_kind: 'gmail_imap', address: `g${i}@example.test`, status: 'healthy'
    })));
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    await clickLabel('3', container.querySelector('nav.pagination')!);
    togglePageSelection();
    await clickLabel('外部邮箱服务筛选');
    await clickLabel('Outlook (11)', document.querySelector('[role="listbox"]')!);
    expectSelectionCleared();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(10);
    expect(container.querySelector('tbody')?.textContent).toContain('user1@outlook.com');
  });

  it('rechecks only the unconfirmed provider after a missing receipt and never resubmits the job', async () => {
    vi.clearAllMocks();
    const postFamilies: string[] = [];
    const reads: string[] = [];
    const job = { status: 'running', total: 1, succeeded: 0, failed: 0, concurrency: 20 };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const { family } = JSON.parse(String(init.body));
        postFamilies.push(family);
        if (family === 'gmail') throw new TypeError('network unavailable');
        return Response.json({ success: true, data: { ...job, family, id: 151 } });
      }
      reads.push(url);
      return Response.json({ success: true, data: [{ ...job, family: 'gmail', id: 152 }] });
    }));
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    togglePageSelection();
    await clickLabel('刷新所选 (2)');
    expect(reads).toEqual(['/api/remote-connections/refresh-jobs?family=gmail&limit=30']);
    expect(postFamilies).toEqual(['outlook', 'gmail']);
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Gmail'));
    expect(container.querySelector('.external-refresh-jobs-trigger')?.textContent).toContain('正在刷新 0 / 2');
  });

  it('deduplicates rapid clicks, keeps submitted IDs fixed and refreshes connections on completion with the drawer closed', async () => {
    const job = { id: 21, family: 'outlook', status: 'running', total: 1, succeeded: 0, failed: 0, concurrency: 20 };
    let reply!: (r: Response) => void;
    const post = new Promise<Response>((resolve) => { reply = resolve; });
    const sent: number[][] = [];
    const reloaded: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        sent.push(JSON.parse(String(init.body)).connection_ids);
        return post;
      }
      reloaded.push(url);
      return Response.json({ success: true, data: [] });
    }));
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    act(() => container.querySelector<HTMLInputElement>('tbody input[aria-label="beta@outlook.com"]')!.click());
    const submit = container.querySelector<HTMLButtonElement>('.bulk-dock-actions button')!;
    await act(async () => { submit.click(); submit.click(); });
    // 等待 TanStack Query 批量通知，但保持 POST 未完成。
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(sent).toEqual([[2]]);
    expect(submit.disabled).toBe(true);
    typeInput('input[type="search"]', 'alpha');
    expectSelectionCleared();
    await act(async () => {
      reply(Response.json({ success: true, data: job }));
      await vi.waitFor(() => expect(client.getQueryData(remoteMailboxKeys.refreshJobs('outlook'))).toEqual([job]));
    });
    expect(sent).toEqual([[2]]);
    expect(container.querySelector('.external-refresh-jobs-trigger')?.textContent).toContain('正在刷新 0 / 1');
    expect(reloaded).toEqual([]);
    await act(async () => {
      client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [{ ...job, status: 'completed', succeeded: 1 }]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reloaded).toEqual(['/api/remote-connections?family=outlook']);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('.external-refresh-jobs-trigger')?.textContent).toBe('刷新任务');
  });

  it('uses SelectDropdown (not SegmentedTabs) to switch target provider in Create, BatchImport, and Labels dialogs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: [] })));
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));

    // 1. ConnectionCreateDialog：顶部「目标服务商」用 SelectDropdown，下层文案为「接入方式」避免重名
    await clickLabel('导入账号', container.querySelector('.external-toolbar-right')!);
    const createDialog = document.querySelector('[role="dialog"]')!;
    expect(createDialog.textContent).toContain('目标服务商');
    expect(createDialog.textContent).toContain('接入方式');
    expect(createDialog.querySelector('[role="tab"]')).toBeNull();
    const createProviderBtn = createDialog.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="选择目标服务商"]')!;
    expect(createProviderBtn).toBeTruthy();
    await act(async () => { createProviderBtn.click(); });
    await clickLabel('Gmail');
    expect(createProviderBtn.textContent?.trim()).toBe('Gmail');
    await clickLabel('关闭', createDialog);

    // 2. BatchImportDialog：顶部「目标服务商」用 SelectDropdown
    await clickLabel('批量导入', container.querySelector('.external-toolbar-right')!);
    const importDialog = document.querySelector('[role="dialog"]')!;
    expect(importDialog.textContent).toContain('目标服务商');
    expect(importDialog.querySelector('[role="tab"]')).toBeNull();
    const importProviderBtn = importDialog.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="选择导入目标服务商"]')!;
    expect(importProviderBtn).toBeTruthy();
    await act(async () => { importProviderBtn.click(); });
    await clickLabel('Gmail');
    expect(importProviderBtn.textContent?.trim()).toBe('Gmail');
    await clickLabel('关闭', importDialog);

    // 3. ConnectionLabelsDialog：分组服务商切换用 SelectDropdown
    await clickLabel('分组与标签', container.querySelector('.external-toolbar-right')!);
    const labelsDialog = document.querySelector('[role="dialog"]')!;
    expect(labelsDialog.querySelector('[role="tab"]')).toBeNull();
    const labelsProviderBtn = labelsDialog.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="切换分组所属服务商"]')!;
    expect(labelsProviderBtn).toBeTruthy();
    await act(async () => { labelsProviderBtn.click(); });
    await clickLabel('Gmail');
    expect(labelsProviderBtn.textContent?.trim()).toBe('Gmail');
  });

  it('renders DawmUI dropzone card, live error pill, and clear button without password-auth button', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: [] })));
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));

    expect(container.textContent).not.toContain('密码换令牌');

    await clickLabel('批量导入', container.querySelector('.external-toolbar-right')!);
    const dialog = document.querySelector('[role="dialog"]')!;
    const dropzone = dialog.querySelector<HTMLElement>('.remote-dropzone-card');
    expect(dropzone).toBeTruthy();
    expect(dropzone?.getAttribute('role')).toBe('button');
    expect(dropzone?.getAttribute('tabindex')).toBe('0');
    expect(dropzone?.textContent).toContain('拖拽 .txt / .json / .csv 文件到此处，或点击选择');
    expect(dropzone?.textContent).toContain('TXT');
    expect(dropzone?.textContent).toContain('JSON');
    expect(dropzone?.textContent).toContain('CSV');

    // 输入 1 条有效 + 1 条异常，校验无 50 条上限胶囊、允许跳过异常直接导入有效行，以及清空按钮
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea.remote-alias-textarea')!;
    expect(textarea).toBeTruthy();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'valid@outlook.com----cid-1----rt-1\nbad-line'
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(dialog.querySelector('.remote-import-count-pill.is-active')?.textContent?.trim()).toBe('有效 1');
    expect(dialog.querySelector('.remote-import-count-pill.is-bad')?.textContent?.trim()).toBe('异常 1');
    expect(dialog.textContent).toContain('跳过 1 条异常，导入 1 个');
    expect(dialog.querySelector('.automation-hint')?.textContent?.trim()).toContain('后台并发导入');

    await clickLabel('清空', dialog);
    expect(textarea.value).toBe('');
    expect(dialog.querySelector('.remote-import-count-pill.is-bad')).toBeNull();
  });

  it('omits redundant all-providers option when administrator disables one family', async () => {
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

    const providerTrigger = container.querySelector<HTMLButtonElement>('.external-provider-filter button[role="combobox"]')!;
    expect(providerTrigger).toBeTruthy();
    act(() => {
      providerTrigger.click();
    });
    const optionLabels = Array.from(document.querySelectorAll('[role="listbox"] [role="option"]')).map((el) => el.textContent || '');
    expect(optionLabels.some((label) => label.includes('全部服务商'))).toBe(false);
    expect(optionLabels.some((label) => label.includes('Outlook'))).toBe(true);
    expect(optionLabels.some((label) => label.includes('Gmail'))).toBe(false);
    expect(container.textContent).not.toContain('alpha@gmail.com');
  });

  it('keeps a single primary CTA and table headers in empty state under the three-section shell', async () => {
    client.setQueryData(remoteMailboxKeys.connections('outlook'), []);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), []);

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
    expect(container.textContent).toContain('还没有导入外部邮箱账号');
  });

  it('never renders go-to-advanced button and uses clean disabled copy when no families are enabled', async () => {
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true,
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

  it('sets indeterminate tri-state on the select-all header checkbox when partially selected', async () => {
    client.setQueryData(remoteMailboxKeys.connections('gmail'), []);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      {
        id: 2,
        access_mode: 'self_bound',
        provider_kind: 'microsoft_graph',
        address: 'one@outlook.com',
        status: 'healthy'
      },
      {
        id: 5,
        access_mode: 'self_bound',
        provider_kind: 'microsoft_graph',
        address: 'two@outlook.com',
        status: 'healthy'
      }
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    const headerCheckbox = container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!;
    const rowCheckboxes = container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]');
    expect(rowCheckboxes.length).toBe(2);
    expect(headerCheckbox.checked).toBe(false);
    expect(headerCheckbox.indeterminate).toBe(false);

    // 勾选第一行 -> 半选态
    act(() => {
      rowCheckboxes[0].click();
    });
    expect(headerCheckbox.checked).toBe(false);
    expect(headerCheckbox.indeterminate).toBe(true);

    // 勾选第二行 -> 全选态
    act(() => {
      rowCheckboxes[1].click();
    });
    expect(headerCheckbox.checked).toBe(true);
    expect(headerCheckbox.indeterminate).toBe(false);
  });

  it('splits toolbar into two rows with read-only stat pills, dynamic reset, and maintenance cluster', async () => {
    client.setQueryData(remoteMailboxKeys.connections('gmail'), []);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { id: 10, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'ok@outlook.com', status: 'healthy' },
      { id: 11, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'reauth@outlook.com', status: 'reauthorization_required' },
      { id: 12, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'err@outlook.com', status: 'error' }
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    const toolbar = container.querySelector('.external-toolbar-box')!;
    const row1 = toolbar.querySelector('.console-list-toolbar-row')!;
    const row2 = toolbar.querySelector('.external-toolbar-row-secondary')!;
    expect(row1).toBeTruthy();
    expect(row2).toBeTruthy();

    // 页头纯标题不放 CTA，「导入账号」主按钮统一位于工具栏 Row 1 右侧最末。
    const headerButtons = Array.from(container.querySelectorAll('.external-card-head button')).map((btn) =>
      btn.textContent?.trim()
    );
    expect(headerButtons).toEqual([]);
    const row1ActionButtons = Array.from(row1.querySelectorAll('.external-toolbar-right button')).map((btn) =>
      btn.textContent?.trim()
    );
    expect(row1ActionButtons).toEqual(['刷新全部 (3)', '分组与标签', '批量导入', '导入账号']);

    // Row 2 左侧为只读彩色竖条统计胶囊，右侧的重新加载只更新表格。
    expect(row2.querySelectorAll('.external-stat-pill button').length).toBe(0);
    const pills = Array.from(row2.querySelectorAll('.external-stat-pill')).map((el) => el.textContent?.trim());
    expect(pills).toEqual(['全部3', '正常1', '需重授权1', '异常1']);
    const maint = row2.querySelector('.external-toolbar-maint')!;
    expect(maint.textContent).toContain('视图');
    expect(maint.textContent).not.toContain('密码换令牌');
    expect(maint.textContent).not.toContain('刷新凭证');
    expect(maint.textContent).not.toContain('批量刷新');
    expect(maint.querySelector('button.icon-btn[aria-label="重新加载列表"]')).toBeTruthy();
    expect(maint.querySelector('.external-refresh-jobs-trigger')).toBeNull();
    const calls = stubBulkRequests();
    await clickLabel('重新加载列表', maint);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => path === '/api/remote-connections?family=outlook')).toBe(true);
    expect(calls).toHaveLength(0);

    // 动态重置按钮仅在存在筛选时出现并能一键恢复
    expect(row1.querySelector('.console-toolbar-reset')).toBeNull();
    togglePageSelection();
    expect(container.querySelectorAll('tbody input:checked')).toHaveLength(3);
    typeInput('input[type="search"]', 'err@');
    expect(container.textContent).toContain('err@outlook.com');
    expect(container.textContent).not.toContain('ok@outlook.com');
    expectSelectionCleared();
    expect(row1.querySelector('.external-bulk-refresh-trigger')?.textContent?.trim()).toBe('刷新筛选结果 (1)');

    togglePageSelection();
    expect(container.querySelectorAll('tbody input:checked')).toHaveLength(1);
    const resetBtn = row1.querySelector<HTMLButtonElement>('.console-toolbar-reset')!;
    expect(resetBtn).toBeTruthy();
    act(() => { resetBtn.click(); });
    expect(row1.querySelector('.console-toolbar-reset')).toBeNull();
    expect(container.textContent).toContain('ok@outlook.com');
    expectSelectionCleared();
    expect(row1.querySelector('.external-bulk-refresh-trigger')?.textContent?.trim()).toBe('刷新全部 (3)');
  });

  it('filters by group and ungrouped, adjusts prefixes by provider scope, and resets group filter when switching providers', async () => {
    client.setQueryData(remoteMailboxKeys.groups('outlook'), [
      { id: 21, owner_id: 1, family: 'outlook', name: '账单与风控', sort_order: 0 }
    ]);
    client.setQueryData(remoteMailboxKeys.groups('gmail'), [
      { id: 31, owner_id: 1, family: 'gmail', name: '核心通知', sort_order: 0 }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { id: 2, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'billing@outlook.com', status: 'healthy', group_id: 21 },
      { id: 4, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'plain@outlook.com', status: 'healthy', group_id: null }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), [
      { id: 1, access_mode: 'self_bound', provider_kind: 'gmail_imap', address: 'core@gmail.com', status: 'healthy', group_id: 31 }
    ]);

    await act(async () => {
      root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>);
    });

    // 全部服务商视图下，分组选项带服务商前缀
    const groupTrigger = container.querySelector<HTMLButtonElement>('.external-group-filter button[role="combobox"]')!;
    expect(groupTrigger.textContent?.trim()).toBe('全部分组');
    await act(async () => { groupTrigger.click(); });
    const allGroupLabels = Array.from(document.querySelectorAll('[role="listbox"] [role="option"]')).map((el) => el.textContent?.trim());
    expect(allGroupLabels).toEqual(['全部分组', '未分组', 'Outlook · 账单与风控', 'Gmail · 核心通知']);

    // 筛选具体分组
    await clickLabel('Outlook · 账单与风控');
    expect(container.textContent).toContain('billing@outlook.com');
    expect(container.textContent).not.toContain('plain@outlook.com');
    expect(container.textContent).not.toContain('core@gmail.com');
    expect(container.querySelector('.console-toolbar-reset')).toBeTruthy();

    // 筛选未分组
    await act(async () => { groupTrigger.click(); });
    await clickLabel('未分组');
    expect(container.textContent).toContain('plain@outlook.com');
    expect(container.textContent).not.toContain('billing@outlook.com');
    expect(container.textContent).not.toContain('core@gmail.com');

    // 切换到单一服务商 Outlook 时自动重置分组为「全部分组」，且下拉不再带多余服务商前缀
    const providerTrigger = container.querySelector<HTMLButtonElement>('.external-provider-filter button[role="combobox"]')!;
    await act(async () => { providerTrigger.click(); });
    await clickLabel('Outlook (2)');
    expect(groupTrigger.textContent?.trim()).toBe('全部分组');
    expect(container.textContent).toContain('billing@outlook.com');
    expect(container.textContent).toContain('plain@outlook.com');

    await act(async () => { groupTrigger.click(); });
    const outlookGroupLabels = Array.from(document.querySelectorAll('[role="listbox"] [role="option"]')).map((el) => el.textContent?.trim());
    expect(outlookGroupLabels).toEqual(['全部分组', '未分组', '账单与风控']);
  });

  it.each([
    { filter: '外部邮箱服务筛选', option: 'Outlook (1)', restore: '全部服务商 (2)', label: '刷新 Outlook (1)' },
    { filter: '按分组筛选', option: '未分组', restore: '全部分组', label: '刷新筛选结果 (2)' },
    { filter: '状态', option: '健康', restore: '全部状态', label: '刷新筛选结果 (1)' }
  ])('clears checked rows when changing $filter, even for accounts still visible', async ({ filter, option, restore, label }) => {
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    togglePageSelection();
    expect(container.querySelectorAll('tbody input:checked')).toHaveLength(2);
    const toolbar = container.querySelector('.external-toolbar-box')!;
    await clickLabel(filter, toolbar);
    await clickLabel(option, document.querySelector('[role="listbox"]')!);
    expectSelectionCleared();
    expect(toolbar.querySelector('.external-bulk-refresh-trigger')?.textContent?.trim()).toBe(label);

    await clickLabel(filter, toolbar);
    await clickLabel(restore, document.querySelector('[role="listbox"]')!);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expectSelectionCleared();
    expect(toolbar.querySelector('.external-bulk-refresh-trigger')?.textContent?.trim()).toBe('刷新全部 (2)');
  });

  it('clears the selection on page and page-size changes without restoring it on return', async () => {
    prependOutlookPage();

    await act(async () => {
      root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>);
    });

    // 默认每页 10 条，表格上方无插入横幅（0px 跳动）
    expect(container.querySelectorAll('tbody tr').length).toBe(10);
    expect(container.querySelector('.external-select-all-banner')).toBeNull();

    await selectMixedSecondPage();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(container.querySelector('.external-select-all-banner')).toBeNull();
    expect(container.querySelector('.bulk-dock')?.textContent).toContain('刷新所选 (2)');
    expect(container.textContent).not.toContain('全选全部');

    await clickLabel('1', container.querySelector('nav.pagination')!);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(10);
    expectSelectionCleared();
    togglePageSelection();
    expect(container.querySelector('.bulk-dock')?.textContent).toContain('刷新所选 (10)');
    expect(container.textContent).not.toContain('全选全部');

    for (const [size, visible] of [['100', 12], ['10', 10]] as const) {
      const pageSizeTrigger = container.querySelector<HTMLButtonElement>('nav.pagination button[role="combobox"]')!;
      await act(async () => { pageSizeTrigger.click(); });
      await clickLabel(size, document.querySelector('[role="listbox"]')!);
      expect(container.querySelectorAll('tbody tr')).toHaveLength(visible);
      expectSelectionCleared();
    }
    togglePageSelection();
    act(() => container.querySelector<HTMLButtonElement>('.bulk-dock-close')!.click());
    expectSelectionCleared();
  });

  it.each([
    { status: 'running', succeeded: 3, label: '正在刷新 3 / 10' },
    { status: 'completed', succeeded: 10, label: '刷新任务' }
  ])('opens $status job history from maintenance without starting another refresh', async ({ status, succeeded, label }) => {
    const job = { id: 88, family: 'outlook', status, total: 10, succeeded, failed: 0, concurrency: 20 };
    client.setQueryData(remoteMailboxKeys.connections('outlook'), []);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), []);
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [job]);
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const ok = (data: unknown) => Response.json({ success: true, data });
      if (path.includes('/refresh-jobs/88/stream')) return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
      if (path.includes('/refresh-jobs/88?family=outlook')) return ok(job);
      if (path.includes('/refresh-jobs?family=outlook')) return ok([job]);
      return ok([]);
    }));
    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));

    const start = container.querySelector<HTMLButtonElement>('.external-bulk-refresh-trigger')!;
    expect(start.disabled).toBe(true);
    const maint = container.querySelector('.external-toolbar-maint')!;
    const jobs = maint.querySelector<HTMLButtonElement>('.external-refresh-jobs-trigger')!;
    expect(jobs.textContent?.trim()).toBe(label);
    expect(jobs.disabled).toBe(false);
    await clickLabel(label, maint);
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    if (status === 'running') {
      expect(jobs.querySelector('.external-btn-progress-rail .is-ok')).toBeTruthy();
    }
  });

  it('offers auto-fix confirmation in BatchImportDialog, submits live-verify background job, and shows toolbar progress rail', async () => {
    const createdPayloads: unknown[] = [];
    const createdJob = {
      id: 77,
      family: 'outlook',
      status: 'running',
      verify_live: true,
      total: 2,
      processed: 1,
      created: 1,
      skipped: 0,
      rejected: 0,
      degraded: 0,
      failed: 0,
      storage_stopped: 0,
      concurrency: 10
    };
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const ok = (data: unknown) => Response.json({ success: true, data });
      if (init?.method === 'POST' && path === '/api/remote-connections/import-jobs') {
        createdPayloads.push(JSON.parse(String(init.body)));
        return ok(createdJob);
      }
      if (path.includes('/import-jobs/77/stream')) {
        return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (path.includes('/import-jobs/77?family=outlook')) return ok(createdJob);
      if (path.includes('/import-jobs?family=outlook')) return ok([createdJob]);
      if (path.includes('/import-logs?')) return ok([]);
      return ok([]);
    }));

    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));

    await clickLabel('批量导入', container.querySelector('.external-toolbar-right')!);
    const dialog = document.querySelector('[role="dialog"]')!;
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea.remote-alias-textarea')!;

    // 输入带全角分隔符 + 重复行的脏数据：先提示用户是否采用修正版，不静默覆盖
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'USER1@outlook.com————cid-1————rt-1\nuser1@outlook.com----cid-1----rt-1\nuser2@outlook.com\tcid-2\trt-2'
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(dialog.querySelector('.remote-import-fix-banner')?.textContent).toContain('是否采用修正后的清单');
    expect(textarea.value).toContain('————');

    // 点击「采用修正后的清单」替换为干净规范文本
    await clickLabel('采用修正后的清单', dialog);
    expect(textarea.value).toBe('user1@outlook.com----cid-1----rt-1\nuser2@outlook.com----cid-2----rt-2');
    expect(dialog.querySelector('.remote-import-fix-banner')).toBeNull();

    // 打开「验活并剔除失效账号」开关并提交后台导入
    const verifySwitch = dialog.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="验活并剔除失效账号"]')!;
    expect(verifySwitch).toBeTruthy();
    act(() => verifySwitch.click());
    await clickLabel('验活并导入 2 个账号', dialog);

    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toMatchObject({
      family: 'outlook',
      verify_live: true
    });
    // 提交后弹窗内原地展示进度视图
    expect(dialog.textContent).toContain('导入任务 #77');
    expect(dialog.textContent).toContain('1 / 2');

    // 点「后台运行」收起弹窗 -> 工具栏按钮显示 2px 进度条与「导入中 1 / 2」
    await clickLabel('后台运行', dialog);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const importBtn = container.querySelector<HTMLButtonElement>('.external-import-trigger')!;
    expect(importBtn.classList.contains('is-running')).toBe(true);
    expect(importBtn.textContent?.trim()).toBe('导入中 1 / 2');
    expect(importBtn.querySelector('.external-btn-progress-rail .is-ok')).toBeTruthy();
  });

  it('opens batch share dialog prefilled with selected self-bound accounts from BulkActionDock', async () => {
    vi.clearAllMocks();
    const bulkShareBodies: unknown[] = [];
    const ok = (data: unknown) => Response.json({ success: true, data });
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/share-links/bulk-create' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        bulkShareBodies.push(body);
        return ok({
          items: [
            {
              id: 301,
              resource_type: 'remote_connection',
              remote_connection_id: 1,
              remote_connection_address: 'alpha@gmail.com',
              token_prefix: 'share-jovemail-301',
              share_url: 'http://localhost/share/share-jovemail-301full',
              access_url: 'http://localhost/share/share-jovemail-301full#key=K7M9P2X4',
              access_key: 'K7M9P2X4',
              key_set: true,
              can_copy: true,
              note: '外部账号批量发',
              access_count: 0,
              created_at: '2026-12-23T00:00:00Z',
              updated_at: '2026-12-23T00:00:00Z'
            },
            {
              id: 302,
              resource_type: 'remote_connection',
              remote_connection_id: 2,
              remote_connection_address: 'beta@outlook.com',
              token_prefix: 'share-jovemail-302',
              share_url: 'http://localhost/share/share-jovemail-302full',
              access_url: 'http://localhost/share/share-jovemail-302full#key=M8N4Q5R6',
              access_key: 'M8N4Q5R6',
              key_set: true,
              can_copy: true,
              note: '外部账号批量发',
              access_count: 0,
              created_at: '2026-12-23T00:00:00Z',
              updated_at: '2026-12-23T00:00:00Z'
            }
          ],
          failed: [],
          created_count: 2,
          failed_count: 0
        });
      }
      if (path.includes('/remote-connections?family=gmail')) return ok(client.getQueryData(remoteMailboxKeys.connections('gmail')));
      if (path.includes('/remote-connections?family=outlook')) return ok(client.getQueryData(remoteMailboxKeys.connections('outlook')));
      return ok([]);
    }));

    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));

    // 全选当前页 2 个自绑外部邮箱（号池账号 id=3 已被过滤不在列表中）
    const selectAll = container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!;
    expect(selectAll).toBeTruthy();
    await act(async () => {
      selectAll.click();
    });

    const dock = document.querySelector('.external-selection-dock')!;
    expect(dock).toBeTruthy();
    await clickLabel('批量分享', dock);

    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('已选 2 个');

    // 填备注并提交（默认提取码为随机 8 位短码 auto）
    const noteInput = dialog.querySelector<HTMLInputElement>('#share-create-note')!;
    expect(noteInput).toBeTruthy();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(noteInput, '外部账号批量发');
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await clickLabel('批量创建 (2)', dialog);
    expect(bulkShareBodies).toHaveLength(1);
    expect(bulkShareBodies[0]).toMatchObject({
      resource_type: 'remote_connection',
      access_key_mode: 'auto',
      note: '外部账号批量发'
    });
    expect((bulkShareBodies[0] as { remote_connection_ids: number[] }).remote_connection_ids.sort()).toEqual([1, 2]);

    // 创建完成后自动弹出批量结果清单弹窗
    const resultDialog = document.querySelector('[role="dialog"]')!;
    expect(resultDialog.textContent).toContain('alpha@gmail.com');
    expect(resultDialog.textContent).toContain('K7M9P2X4');
    expect(resultDialog.textContent).toContain('一键复制全部');
  });

  it('keeps BatchImportDialog stream subscribed once across job updates and falls back to polling without reconnect storm on disconnect', async () => {
    vi.clearAllMocks();
    const runningJob = {
      id: 77,
      family: 'outlook' as const,
      status: 'running' as const,
      verify_live: true,
      total: 10,
      processed: 2,
      created: 2,
      skipped: 0,
      rejected: 0,
      degraded: 0,
      failed: 0,
      storage_stopped: 0,
      concurrency: 10
    };
    client.setQueryData(remoteMailboxKeys.importJobs('outlook'), [runningJob]);

    const encoder = new TextEncoder();
    let streamCount = 0;
    let firstController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let secondController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let latestJob = runningJob;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = typeof input === 'string' ? input : String(input);
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (path.includes('/import-jobs/77/stream')) {
          streamCount += 1;
          const idx = streamCount;
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              if (idx === 1) firstController = ctrl;
              else secondController = ctrl;
            }
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (path.includes('/import-jobs/77?family=outlook')) return ok(latestJob);
        if (path.includes('/import-jobs?family=outlook')) return ok([latestJob]);
        if (path.includes('/import-logs?')) return ok([]);
        return ok([]);
      })
    );

    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    // 点击运行中的「导入中 2 / 10」打开批量导入进度弹窗
    await clickLabel('导入中 2 / 10', container.querySelector('.external-toolbar-right')!);
    expect(streamCount).toBe(1);
    expect(firstController).toBeTruthy();

    // 推送一次进度事件，触发父组件 upsertJob 重渲染，流连接仍保持仅 1 次，绝不断流重连
    latestJob = { ...runningJob, processed: 4, created: 4 };
    await act(async () => {
      firstController!.enqueue(encoder.encode(`event: job\ndata: ${JSON.stringify(latestJob)}\n\n`));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('4 / 10');
    expect(streamCount).toBe(1);

    // 服务端意外提前关闭流 -> 触发 onError 降级为轮询，即便触发 invalidateQueries 重渲染也不再自动重连
    await act(async () => {
      firstController!.close();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('实时连接已断开，自动切换为轮询更新');
    expect(streamCount).toBe(1);

    // 关闭弹窗后重新打开，应重置断流状态并仅重新建立 1 次流连接
    await clickLabel('关闭', document.querySelector('[role="dialog"]')!);
    await clickLabel('导入中 4 / 10', container.querySelector('.external-toolbar-right')!);
    expect(streamCount).toBe(2);
    expect(secondController).toBeTruthy();
  });

  it('locks row delete buttons during delete animation and scopes runDeleteRowsEffect to the table container', async () => {
    vi.clearAllMocks();
    const deleteEffectMock = vi.mocked(runDeleteRowsEffect);
    deleteEffectMock.mockReset();

    let resolveSingleEffect!: () => void;
    const singleEffectPromise = new Promise<void>((resolve) => {
      resolveSingleEffect = resolve;
    });
    deleteEffectMock.mockImplementationOnce(() => singleEffectPromise);

    let outlookList = client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('outlook')) ?? [];
    const gmailList = client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('gmail')) ?? [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === 'string' ? input : String(input);
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'DELETE' && path.includes('/api/remote-connections/2?family=outlook')) {
          outlookList = outlookList.filter((row) => row.id !== 2);
          return ok({ ok: true });
        }
        if (init?.method === 'POST' && path.includes('/api/remote-connections/bulk-delete?family=gmail')) {
          return ok({ results: [{ connection_id: 1, status: 'deleted' }] });
        }
        if (path.includes('/remote-connections?family=outlook')) return ok(outlookList);
        if (path.includes('/remote-connections?family=gmail')) return ok(gmailList);
        return ok([]);
      })
    );

    await act(async () => root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>));
    const tableBox = container.querySelector<HTMLDivElement>('.external-table-box')!;
    expect(tableBox).toBeTruthy();

    // 触发第一行单删确认
    const firstDeleteBtn = container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]')[0]!;
    expect(firstDeleteBtn).toBeTruthy();
    expect(firstDeleteBtn.disabled).toBe(false);
    await act(async () => {
      firstDeleteBtn.click();
    });

    const confirmDialog = document.querySelector('[role="alertdialog"]')!;
    expect(confirmDialog).toBeTruthy();
    await clickLabel('删除连接', confirmDialog);

    // 删除请求完成并进入消散动画：精确传入表格容器 scope，且动画期间锁定全部行内删除按钮防双击
    await vi.waitFor(() => expect(deleteEffectMock).toHaveBeenCalledTimes(1));
    expect(deleteEffectMock).toHaveBeenLastCalledWith([2], { scope: tableBox });
    const rowDeleteBtnsDuringAnim = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]'));
    expect(rowDeleteBtnsDuringAnim).toHaveLength(2);
    expect(rowDeleteBtnsDuringAnim.every((btn) => btn.disabled)).toBe(true);

    // 等前一个 ConfirmModal 退场后，在动画锁定窗口内点击行内删除按钮不会弹出新的确认框
    await waitForAlertDialogUnmount();
    act(() => {
      rowDeleteBtnsDuringAnim[0].click();
      rowDeleteBtnsDuringAnim[1].click();
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    // 动画结束后解锁按钮并刷新列表
    await act(async () => {
      resolveSingleEffect();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const remainingDeleteBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]'));
    expect(remainingDeleteBtns).toHaveLength(1);
    expect(remainingDeleteBtns[0].disabled).toBe(false);

    // 批删路径同样精确传入 scope，并等待批删确认框彻底卸载
    deleteEffectMock.mockResolvedValueOnce(undefined);
    act(() => {
      container.querySelector<HTMLInputElement>('tbody input[aria-label="alpha@gmail.com"]')!.click();
    });
    await clickLabel('删除', container.querySelector('.bulk-dock')!);
    await clickLabel('批量删除', document.querySelector('[role="alertdialog"]')!);
    expect(deleteEffectMock).toHaveBeenCalledTimes(2);
    expect(deleteEffectMock).toHaveBeenLastCalledWith([1], { scope: tableBox });
    await waitForAlertDialogUnmount();
  });

  it('locks row and bulk-dock delete buttons during bulk delete animation, unmounts modal, and isolates scope from sibling tables', async () => {
    vi.clearAllMocks();
    const deleteEffectMock = vi.mocked(runDeleteRowsEffect);
    deleteEffectMock.mockReset();

    let resolveBulkEffect!: () => void;
    const bulkEffectPromise = new Promise<void>((resolve) => {
      resolveBulkEffect = resolve;
    });
    deleteEffectMock.mockImplementationOnce(() => bulkEffectPromise);

    // 预置 3 个自绑账号（2 个 Outlook + 1 个 Gmail），便于批删 2 条后在动画锁定期验证剩余行与批量操作条禁用态
    let outlookList: RemoteConnection[] = [
      ...(client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('outlook')) ?? []),
      {
        id: 4,
        access_mode: 'self_bound',
        provider_kind: 'microsoft_graph',
        address: 'gamma@outlook.com',
        status: 'healthy'
      }
    ];
    let gmailList: RemoteConnection[] = [
      ...(client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('gmail')) ?? [])
    ];
    client.setQueryData(remoteMailboxKeys.connections('outlook'), outlookList);

    let singleDeleteRequests = 0;
    let bulkDeleteRequests = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === 'string' ? input : String(input);
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'DELETE' && path.includes('/api/remote-connections/')) {
          singleDeleteRequests += 1;
          return ok({ ok: true });
        }
        if (init?.method === 'POST' && path.includes('/api/remote-connections/bulk-delete?family=outlook')) {
          bulkDeleteRequests += 1;
          outlookList = outlookList.filter((row) => row.id !== 2);
          return ok({ results: [{ connection_id: 2, status: 'deleted' }] });
        }
        if (init?.method === 'POST' && path.includes('/api/remote-connections/bulk-delete?family=gmail')) {
          bulkDeleteRequests += 1;
          gmailList = gmailList.filter((row) => row.id !== 1);
          return ok({ results: [{ connection_id: 1, status: 'deleted' }] });
        }
        if (path.includes('/remote-connections?family=outlook')) return ok(outlookList);
        if (path.includes('/remote-connections?family=gmail')) return ok(gmailList);
        return ok([]);
      })
    );

    // 在 document.body 额外挂载一个含相同 data-row-key 的兄弟表格，验证 scope 严格隔离不串表
    const siblingTableBox = document.createElement('div');
    siblingTableBox.className = 'external-table-box sibling-table-probe';
    siblingTableBox.innerHTML =
      '<table><tbody><tr data-row-key="1"><td>sibling-1</td></tr><tr data-row-key="2"><td>sibling-2</td></tr></tbody></table>';
    document.body.appendChild(siblingTableBox);

    try {
      await act(async () => {
        root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>);
      });
      const tableBox = container.querySelector<HTMLDivElement>('.external-table-box')!;
      expect(tableBox).toBeTruthy();

      // 勾选 beta@outlook.com (id=2) 与 alpha@gmail.com (id=1) 发起整组批删
      act(() => {
        container.querySelector<HTMLInputElement>('tbody input[aria-label="beta@outlook.com"]')!.click();
        container.querySelector<HTMLInputElement>('tbody input[aria-label="alpha@gmail.com"]')!.click();
      });
      await clickLabel('删除', container.querySelector('.bulk-dock')!);
      const bulkConfirmDialog = document.querySelector('[role="alertdialog"]');
      expect(bulkConfirmDialog).toBeTruthy();
      await clickLabel('批量删除', bulkConfirmDialog!);

      // 进入整组消散动画：校验 scope 精确指向当前页面表格容器，绝不串表到兄弟表格
      await vi.waitFor(() => expect(deleteEffectMock).toHaveBeenCalledTimes(1));
      expect(deleteEffectMock).toHaveBeenLastCalledWith([2, 1], { scope: tableBox });
      const passedScope = deleteEffectMock.mock.calls[0]?.[1]?.scope as HTMLElement | null | undefined;
      expect(passedScope).toBe(tableBox);
      expect(passedScope).not.toBe(siblingTableBox);
      expect(siblingTableBox.contains(passedScope ?? null)).toBe(false);
      expect(passedScope?.contains(siblingTableBox.querySelector('tr[data-row-key="1"]'))).toBe(false);
      expect(passedScope?.contains(siblingTableBox.querySelector('tr[data-row-key="2"]'))).toBe(false);
      expect(bulkDeleteRequests).toBe(2);

      // 动画锁定窗口内：批删确认框必须真正卸载
      await waitForAlertDialogUnmount();

      // 动画锁定窗口内：全部行内删除按钮禁用，点击不会打开新确认框或发出额外 DELETE
      const rowDeleteBtnsDuringAnim = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]'));
      expect(rowDeleteBtnsDuringAnim).toHaveLength(3);
      expect(rowDeleteBtnsDuringAnim.every((btn) => btn.disabled)).toBe(true);
      act(() => {
        rowDeleteBtnsDuringAnim.forEach((btn) => btn.click());
      });
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(singleDeleteRequests).toBe(0);

      // 动画锁定窗口内：勾选剩余行调出底部批量条，批量删除按钮同样禁用且点击无副作用
      act(() => {
        container.querySelector<HTMLInputElement>('tbody input[aria-label="gamma@outlook.com"]')!.click();
      });
      const bulkDockDeleteBtn = container.querySelector<HTMLButtonElement>('.bulk-dock button.is-danger');
      expect(bulkDockDeleteBtn).toBeTruthy();
      expect(bulkDockDeleteBtn!.disabled).toBe(true);
      act(() => {
        bulkDockDeleteBtn!.click();
      });
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(bulkDeleteRequests).toBe(2);

      // 结束消散动画后：已删除行消失，剩余行与批量条删除按钮均解锁
      await act(async () => {
        resolveBulkEffect();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await vi.waitFor(async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.querySelectorAll('tbody button[title="删除"]')).toHaveLength(1);
      });
      expect(container.textContent).not.toContain('beta@outlook.com');
      expect(container.textContent).not.toContain('alpha@gmail.com');
      expect(container.textContent).toContain('gamma@outlook.com');
      expect(container.querySelector<HTMLButtonElement>('tbody button[title="删除"]')!.disabled).toBe(false);
      expect(container.querySelector<HTMLButtonElement>('.bulk-dock button.is-danger')!.disabled).toBe(false);
    } finally {
      siblingTableBox.remove();
    }
  });

  it('keeps rows untouched, shows error toast, skips delete animation, and unmounts modal on cancel when single delete returns 500', async () => {
    vi.clearAllMocks();
    const deleteEffectMock = vi.mocked(runDeleteRowsEffect);
    deleteEffectMock.mockReset();

    const outlookList = client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('outlook')) ?? [];
    const gmailList = client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('gmail')) ?? [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === 'string' ? input : String(input);
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'DELETE' && path.includes('/api/remote-connections/2?family=outlook')) {
          return Response.json({ success: false, error: 'delete failed' }, { status: 500 });
        }
        if (path.includes('/remote-connections?family=outlook')) return ok(outlookList);
        if (path.includes('/remote-connections?family=gmail')) return ok(gmailList);
        return ok([]);
      })
    );

    await act(async () => {
      root.render(<QueryClientProvider client={client}><ExternalAccountsPage /></QueryClientProvider>);
    });

    const firstDeleteBtn = container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]')[0]!;
    await act(async () => {
      firstDeleteBtn.click();
    });

    const confirmDialog = document.querySelector('[role="alertdialog"]')!;
    expect(confirmDialog).toBeTruthy();
    await clickLabel('删除连接', confirmDialog);

    // 500 失败：弹出错误提示、不触发消散动效、保留全部列表行
    await vi.waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('delete failed'));
    });
    expect(deleteEffectMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain('beta@outlook.com');
    expect(container.textContent).toContain('alpha@gmail.com');
    expect(container.querySelectorAll('tbody button[title="删除"]')).toHaveLength(2);

    // 点击取消后确认框彻底卸载，且行内删除按钮保持可用
    await clickLabel('取消', document.querySelector('[role="alertdialog"]')!);
    await waitForAlertDialogUnmount();
    const rowDeleteBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]'));
    expect(rowDeleteBtns).toHaveLength(2);
    expect(rowDeleteBtns.every((btn) => !btn.disabled)).toBe(true);
  });
});
