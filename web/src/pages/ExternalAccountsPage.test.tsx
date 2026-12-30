import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { toast } from 'sonner';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IDEMPOTENCY_CONFLICT_CODE,
  PREVIEW_EXPIRED_CODE,
  TARGET_SCOPE_CHANGED_CODE,
  remoteMailboxKeys
} from '../features/remote-mailbox/remoteMailboxApi';
import type { ExternalRefreshPreviewRequest, RemoteConnection } from '../features/remote-mailbox/types';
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
    window.history.replaceState(null, '', '/external-accounts');
    window.sessionStorage.clear();
    window.localStorage.clear();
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
    window.history.replaceState(null, '', '/external-accounts');
    window.sessionStorage.clear();
    window.localStorage.clear();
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

  async function submitSearch(value: string) {
    typeInput('input[type="search"]', value);
    const submitBtn = container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!;
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function scopeRefreshButton() {
    return container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')!;
  }

  // 将原有的一对 Outlook / Gmail 账号推到第二页（默认每页 50 条），第一页的 50 个账号也能命中 primary 搜索。
  function prependOutlookPage(count = 50) {
    const firstPage = Array.from({ length: count }, (_, idx) => ({
      id: 100 + idx,
      access_mode: 'self_bound',
      provider_kind: 'microsoft_graph',
      address: `user${idx + 1}@outlook.com`,
      status: 'healthy',
      note: 'primary'
    }));
    client.setQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('outlook'), (rows) => [
      ...firstPage,
      ...(rows ?? [])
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
    expect(container.querySelectorAll('tbody input:checked')).toHaveLength(50);
    await clickLabel('2', container.querySelector('nav.pagination')!);
    expectSelectionCleared();
    togglePageSelection();
    expect(Array.from(container.querySelectorAll('tbody input:checked'), (box) => box.getAttribute('aria-label'))).toEqual([
      'beta@outlook.com',
      'alpha@gmail.com'
    ]);
  }

  function buildLocalPreviewResponse(
    body: ExternalRefreshPreviewRequest,
    options?: { crossPageSupported?: boolean; omitToken?: boolean; omitLargeIds?: boolean }
  ) {
    const VALID_PREVIEW_STATUSES = new Set(['healthy', 'reauth', 'error', 'ok', 'paused', 'syncing']);
    const outlookList = (client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('outlook')) ?? []).filter(
      (row) => !row.access_mode || row.access_mode === 'self_bound'
    );
    const gmailList = (client.getQueryData<RemoteConnection[]>(remoteMailboxKeys.connections('gmail')) ?? []).filter(
      (row) => !row.access_mode || row.access_mode === 'self_bound'
    );
    let pool: Array<{ family: 'outlook' | 'gmail'; row: RemoteConnection }> = [
      ...outlookList.map((row) => ({ family: 'outlook' as const, row })),
      ...gmailList.map((row) => ({ family: 'gmail' as const, row }))
    ];
    if (body.scope_mode === 'selected') {
      const idSet = new Set(body.connection_ids ?? []);
      pool = pool.filter(({ row }) => idSet.has(row.id));
    } else {
      expect(
        Boolean(body.ungrouped && body.group_id != null),
        'ungrouped and group_id must be mutually exclusive'
      ).toBe(false);
      if (body.family === 'outlook' || body.family === 'gmail') {
        pool = pool.filter(({ family }) => family === body.family);
      }
      if (body.ungrouped) {
        pool = pool.filter(({ row }) => row.group_id == null);
      } else if (body.group_id != null) {
        pool = pool.filter(({ row }) => row.group_id === body.group_id);
      }
      if (body.status) {
        expect(
          VALID_PREVIEW_STATUSES.has(body.status),
          `unexpected preview status enum: ${body.status}`
        ).toBe(true);
        pool = pool.filter(({ row }) => {
          if (body.status === 'healthy' || body.status === 'ok') {
            return ['healthy', 'ok', 'ready', 'synced'].includes(row.status);
          }
          if (body.status === 'reauth') {
            return ['reauthorization_required', 'reauth_required'].includes(row.status);
          }
          if (body.status === 'paused' || body.status === 'syncing') {
            return row.status === body.status;
          }
          return !['healthy', 'ok', 'ready', 'synced', 'reauthorization_required', 'reauth_required'].includes(row.status);
        });
      }
      if (body.q) {
        const q = body.q.toLowerCase();
        pool = pool.filter(({ row }) =>
          [row.address, row.display_name || '', row.note || ''].join(' ').toLowerCase().includes(q)
        );
      }
    }
    const outlookIds = pool.filter((item) => item.family === 'outlook').map((item) => item.row.id);
    const gmailIds = pool.filter((item) => item.family === 'gmail').map((item) => item.row.id);
    const groups = [];
    if (outlookIds.length > 0) {
      groups.push({
        family: 'outlook' as const,
        eligible_count: outlookIds.length,
        connection_ids: options?.omitLargeIds && outlookIds.length > 50 ? [] : outlookIds,
        exceeds_single_batch: outlookIds.length > 50,
        target_hash: `hash-outlook-${outlookIds.join(',')}`
      });
    }
    if (gmailIds.length > 0) {
      groups.push({
        family: 'gmail' as const,
        eligible_count: gmailIds.length,
        connection_ids: options?.omitLargeIds && gmailIds.length > 50 ? [] : gmailIds,
        exceeds_single_batch: gmailIds.length > 50,
        target_hash: `hash-gmail-${gmailIds.join(',')}`
      });
    }
    const tokenPayload =
      !options?.omitToken && pool.length > 0
        ? `ptok:${body.scope_mode}:o=${outlookIds.join(',')}:g=${gmailIds.join(',')}`
        : undefined;
    return {
      scope_mode: body.scope_mode,
      total_matched: pool.length,
      eligible_count: pool.length,
      rejected_count: 0,
      cross_page_execution_supported: options?.crossPageSupported ?? true,
      max_batch_size: 50,
      preview_token: tokenPayload,
      groups
    };
  }

  function decodePreviewTokenIds(token: string, family: 'outlook' | 'gmail'): number[] {
    const marker = family === 'outlook' ? ':o=' : ':g=';
    const start = token.indexOf(marker);
    if (start < 0) return [];
    const rest = token.slice(start + marker.length);
    const end = rest.indexOf(':');
    const raw = (end >= 0 ? rest.slice(0, end) : rest).trim();
    if (!raw) return [];
    return raw.split(',').map((item) => Number(item)).filter((n) => Number.isFinite(n));
  }

  function stubBulkRequests(options?: { crossPageSupported?: boolean; omitToken?: boolean; omitLargeIds?: boolean }) {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const previewCalls: ExternalRefreshPreviewRequest[] = [];
    const outlookList = client.getQueryData(remoteMailboxKeys.connections('outlook'));
    const gmailList = client.getQueryData(remoteMailboxKeys.connections('gmail'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'POST') {
          const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
          if (path === '/api/app/external-accounts/refresh-preview') {
            previewCalls.push(parsedBody as ExternalRefreshPreviewRequest);
            return ok(buildLocalPreviewResponse(parsedBody as ExternalRefreshPreviewRequest, options));
          }
          calls.push([path, parsedBody]);
          if (path === '/api/remote-connections/refresh-jobs') {
            const fam = parsedBody.family as 'outlook' | 'gmail';
            // 后端互斥契约：preview_token 与 connection_ids 严禁同时传递
            if (parsedBody.preview_token && parsedBody.connection_ids !== undefined) {
              return Response.json(
                { success: false, error: 'preview_token and connection_ids cannot be combined' },
                { status: 400 }
              );
            }
            const resolvedIds = parsedBody.preview_token
              ? decodePreviewTokenIds(String(parsedBody.preview_token), fam)
              : Array.isArray(parsedBody.connection_ids)
                ? parsedBody.connection_ids
                : [];
            return ok({
              job: {
                id: fam === 'outlook' ? 101 : 102,
                family: fam,
                request_id: parsedBody.request_id,
                status: 'queued',
                total: resolvedIds.length,
                succeeded: 0,
                failed: 0,
                skipped: 0,
                unknown: 0,
                has_persisted_items: true,
                revision: 1,
                concurrency: 20
              },
              idempotent: false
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
      })
    );

    return { calls, previewCalls };
  }

  it.each([
    { partial: false },
    { partial: true }
  ])('shows inline single-row refresh import progress without reporting success (partial=$partial)', async ({ partial }) => {
    vi.clearAllMocks();
    const connections = client.getQueryData(remoteMailboxKeys.connections('outlook'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (partial && path.includes('/2/sync?')) {
          return Response.json(
            { success: false, error: 'Sync interrupted', data: { complete: false, stopped_reason: 'incomplete', imported: 7 } },
            { status: 400 }
          );
        }
        if (path.includes('/2/sync?')) {
          return ok({ status: 'healthy', complete: false, stopped_reason: 'storage_exhausted', imported: 7 });
        }
        if (path.includes('/remote-connections?')) return ok(connections);
        return ok([]);
      })
    );
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });
    const buttons = container.querySelectorAll<HTMLButtonElement>('tbody button');
    const refreshBtn = Array.from(buttons).find((button) => button.textContent?.trim() === '刷新');
    expect(refreshBtn).toBeTruthy();
    await act(async () => {
      refreshBtn!.click();
    });
    if (!partial) expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('空间'));
    expect(partial ? toast.error : toast.warning).toHaveBeenCalledWith(expect.stringContaining('7'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('defaults to all providers, keeps toolbar matching refresh AND dock selected refresh simultaneously visible, and keeps search q out of URL', async () => {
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

    // 工具栏按所有自绑账号计数；号池不参与刷新。
    const row1Buttons = Array.from(container.querySelectorAll('.dwb-toolbar-right button')).map((btn) =>
      btn.textContent?.trim()
    );
    expect(row1Buttons).toEqual(['刷新全部匹配 2 条', '分组与标签', '批量导入', '导入账号']);

    // CRITICAL UX Q4 & T11.2：勾选后工具栏匹配刷新按钮与底部所选刷新按钮同时可见，各标真数！
    expect(container.querySelector('.bulk-dock')).toBeNull();
    const rowCheckbox = container.querySelector<HTMLInputElement>('tbody input[type="checkbox"]')!;
    act(() => {
      rowCheckbox.click();
    });
    const bulkDock = container.querySelector('.bulk-dock');
    expect(bulkDock?.textContent).toContain('1');
    expect(bulkDock?.textContent).toContain('项已选');
    expect(rowCheckbox.checked).toBe(true);
    // 工具栏按条件刷新按钮绝对不被隐藏，仍展示匹配 2 条
    expect(scopeRefreshButton()).toBeTruthy();
    expect(scopeRefreshButton().textContent?.trim()).toBe('刷新全部匹配 2 条');
    // 底部浮动栏同时展示刷新所选 (1)
    expect(bulkDock?.textContent).toContain('刷新所选 (1)');
    expect(bulkDock?.textContent).toContain('分组 / 标签');
    expect(bulkDock?.textContent).toContain('导出凭据');
    expect(bulkDock?.textContent).toContain('删除');

    // 清除选择仅隐藏底部浮动栏，工具栏按条件按钮保持不变
    act(() => container.querySelector<HTMLButtonElement>('.bulk-dock-close')!.click());
    expectSelectionCleared();
    expect(scopeRefreshButton()).toBeTruthy();

    // 统一分页器默认 50/200/500 档位，展示「总计：2」
    const pagination = container.querySelector('nav.pagination')!;
    expect(pagination.textContent).toContain('总计：2');
    const pageSizeTrigger = pagination.querySelector<HTMLButtonElement>('button[role="combobox"]')!;
    expect(pageSizeTrigger.textContent?.trim()).toBe('50');
    await act(async () => {
      pageSizeTrigger.click();
    });
    const pageSizeOptions = Array.from(document.querySelectorAll('[role="listbox"] [role="option"]')).map((el) =>
      el.textContent?.trim()
    );
    expect(pageSizeOptions).toEqual(['50', '200', '500']);
    await act(async () => {
      pageSizeTrigger.click();
    });

    // 切换到 Gmail 后只展示 Gmail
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
    expectSelectionCleared();
    expect(scopeRefreshButton().textContent?.trim()).toBe('刷新 Gmail匹配 1 条');

    // T05 手动提交搜索：仅输入不触发查询，点击搜索提交后生效，且明文 q 绝不写入 URL（Q7）
    typeInput('input[type="search"]', 'nomatch');
    expect(container.textContent).toContain('alpha@gmail.com');
    await submitSearch('alpha');
    expect(window.location.href).not.toContain('alpha');
    expect(scopeRefreshButton().textContent?.trim()).toBe('刷新筛选结果匹配 1 条');
    await submitSearch('nomatch');
    expect(container.textContent).not.toContain('alpha@gmail.com');
    expect(scopeRefreshButton().textContent?.trim()).toBe('刷新筛选结果匹配 0 条');
    expect(scopeRefreshButton().disabled).toBe(true);
  });

  it('enables T15 cross-page 150 matching refresh via preview_token (without connection_ids) while selected 5 submits only those 5 accounts', async () => {
    // 准备 150 个自绑账号（100 Outlook + 50 Gmail），模拟大组返回空 connection_ids 仅凭 preview_token 提交
    const outlook100: RemoteConnection[] = Array.from({ length: 100 }, (_, i) => ({
      id: 1000 + i,
      access_mode: 'self_bound',
      provider_kind: 'microsoft_graph',
      address: `out${i + 1}@outlook.com`,
      status: 'healthy'
    }));
    const gmail50: RemoteConnection[] = Array.from({ length: 50 }, (_, i) => ({
      id: 2000 + i,
      access_mode: 'self_bound',
      provider_kind: 'gmail_imap',
      address: `gm${i + 1}@gmail.com`,
      status: 'healthy'
    }));
    client.setQueryData(remoteMailboxKeys.connections('outlook'), outlook100);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), gmail50);

    const { calls, previewCalls } = stubBulkRequests({ crossPageSupported: true, omitLargeIds: true });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    // 当前页显示 50 条，勾选其中 5 条
    const checkboxes = container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]');
    expect(checkboxes).toHaveLength(50);
    act(() => {
      for (let i = 0; i < 5; i += 1) checkboxes[i].click();
    });

    // 双入口同时可见：工具栏显示匹配 150 条，底部栏显示刷新所选 (5)
    expect(scopeRefreshButton().textContent?.trim()).toBe('刷新全部匹配 150 条');
    expect(container.querySelector('.bulk-dock')?.textContent).toContain('刷新所选 (5)');

    // 1. 点击工具栏「刷新全部」-> 调用 refresh-preview(matching) -> cross_page_execution_supported=true 解除拦截并成功提交 150（100 Outlook + 50 Gmail）
    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(previewCalls[0]).toMatchObject({ scope_mode: 'matching' });
    const matchingConfirm = document.querySelector('[role="alertdialog"]')!;
    expect(matchingConfirm.textContent).toContain('匹配 150 个');
    expect(matchingConfirm.textContent).toContain('Outlook: 100');
    expect(matchingConfirm.textContent).toContain('Gmail: 50');
    expect(matchingConfirm.querySelector('[data-cross-page-gate="true"]')).toBeNull();
    const matchingConfirmBtn = Array.from(matchingConfirm.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '确认刷新'
    )!;
    expect(matchingConfirmBtn.disabled).toBe(false);
    await clickLabel('确认刷新', matchingConfirm);

    expect(calls).toHaveLength(2);
    const outlookCall = calls.find(([, body]) => body.family === 'outlook')!;
    const gmailCall = calls.find(([, body]) => body.family === 'gmail')!;
    expect(outlookCall[0]).toBe('/api/remote-connections/refresh-jobs');
    expect(gmailCall[0]).toBe('/api/remote-connections/refresh-jobs');
    expect(outlookCall[1]).not.toHaveProperty('connection_ids');
    expect(gmailCall[1]).not.toHaveProperty('connection_ids');
    expect(String(outlookCall[1].preview_token)).toMatch(/^ptok:matching:/);
    expect(gmailCall[1].preview_token).toBe(outlookCall[1].preview_token);
    expect(outlookCall[1].request_id).toBe(gmailCall[1].request_id);
    expect(
      (client.getQueryData(remoteMailboxKeys.refreshJobs('outlook')) as Array<{ total: number }>)[0].total
    ).toBe(100);
    expect(
      (client.getQueryData(remoteMailboxKeys.refreshJobs('gmail')) as Array<{ total: number }>)[0].total
    ).toBe(50);

    // 2. 点击底部「刷新所选 (5)」-> 调用 refresh-preview(selected) -> 仅提交 Outlook 这 5 个账号且携带 preview_token 不带 connection_ids
    await clickLabel('刷新所选 (5)', container.querySelector('.bulk-dock')!);
    expect(previewCalls[1]).toEqual({
      scope_mode: 'selected',
      connection_ids: [1000, 1001, 1002, 1003, 1004]
    });
    const selectedConfirm = document.querySelector('[role="alertdialog"]')!;
    expect(selectedConfirm.querySelector('[data-cross-page-gate="true"]')).toBeNull();
    expect(selectedConfirm.textContent).toContain('可执行 5 个');
    await clickLabel('确认刷新', selectedConfirm);

    expect(calls).toHaveLength(3);
    expect(calls[2][0]).toBe('/api/remote-connections/refresh-jobs');
    expect(calls[2][1]).toMatchObject({
      family: 'outlook',
      only_failed: false
    });
    expect(calls[2][1]).not.toHaveProperty('connection_ids');
    expect(String(calls[2][1].preview_token)).toBe('ptok:selected:o=1000,1001,1002,1003,1004:g=');
    expect(String(calls[2][1].request_id)).toMatch(/^ext-refresh-/);
    expect(
      (client.getQueryData(remoteMailboxKeys.refreshJobs('outlook')) as Array<{ total: number }>)[0].total
    ).toBe(5);
  });

  it('keeps clean fallback gate without stale T15 copy when server sets cross_page_execution_supported=false', async () => {
    const outlook60: RemoteConnection[] = Array.from({ length: 60 }, (_, i) => ({
      id: 3000 + i,
      access_mode: 'self_bound',
      provider_kind: 'microsoft_graph',
      address: `fallback${i + 1}@outlook.com`,
      status: 'healthy'
    }));
    client.setQueryData(remoteMailboxKeys.connections('outlook'), outlook60);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), []);

    const { calls } = stubBulkRequests({ crossPageSupported: false });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const confirm = document.querySelector('[role="alertdialog"]')!;
    const gate = confirm.querySelector('[data-cross-page-gate="true"]')!;
    expect(gate).toBeTruthy();
    expect(gate.textContent).not.toContain('T15');
    const confirmBtn = Array.from(confirm.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '确认刷新'
    )!;
    expect(confirmBtn.disabled).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('handles server 409 TARGET_SCOPE_CHANGED and PREVIEW_EXPIRED inside confirm dialog, disables confirm, and re-previews to submit new token', async () => {
    let previewSeq = 0;
    const postTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'POST' && path === '/api/app/external-accounts/refresh-preview') {
          previewSeq += 1;
          const base = buildLocalPreviewResponse(JSON.parse(String(init.body)));
          return ok({ ...base, preview_token: `ptok-seq-${previewSeq}` });
        }
        if (init?.method === 'POST' && path === '/api/remote-connections/refresh-jobs') {
          const body = JSON.parse(String(init.body));
          postTokens.push(`${body.family}:${body.preview_token}`);
          if (body.preview_token === 'ptok-seq-1') {
            return Response.json(
              { success: false, error: 'refresh target scope changed', code: TARGET_SCOPE_CHANGED_CODE },
              { status: 409 }
            );
          }
          if (body.preview_token === 'ptok-seq-2') {
            return Response.json(
              { success: false, error: 'refresh preview expired', code: PREVIEW_EXPIRED_CODE },
              { status: 409 }
            );
          }
          return ok({
            id: body.family === 'outlook' ? 201 : 202,
            family: body.family,
            request_id: body.request_id,
            status: 'queued',
            total: 1,
            succeeded: 0,
            failed: 0,
            concurrency: 20
          });
        }
        return ok([]);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const confirm = document.querySelector('[role="alertdialog"]')!;
    await clickLabel('确认刷新', confirm);

    // 服务端返回 409 TARGET_SCOPE_CHANGED：弹窗不关闭，确认按钮被禁用，清晰提示并展示「重新预览」按钮
    const staleConfirm1 = document.querySelector('[role="alertdialog"]')!;
    expect(staleConfirm1).toBeTruthy();
    expect(staleConfirm1.querySelector('[data-refresh-stale="true"]')?.textContent).toContain(
      '目标名单已变化或预览已过期，请重新预览确认'
    );
    const confirmBtn1 = Array.from(staleConfirm1.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '确认刷新'
    )!;
    expect(confirmBtn1.disabled).toBe(true);

    // 点击「重新预览」获取新 token (ptok-seq-2)，再次模拟 409 PREVIEW_EXPIRED
    await clickLabel('重新预览', staleConfirm1);
    expect(previewSeq).toBe(2);
    await clickLabel('确认刷新', document.querySelector('[role="alertdialog"]')!);
    const staleConfirm2 = document.querySelector('[role="alertdialog"]')!;
    expect(staleConfirm2.querySelector('[data-refresh-stale="true"]')?.textContent).toContain(
      '目标名单已变化或预览已过期'
    );

    // 再次「重新预览」获取 ptok-seq-3 后成功提交
    await clickLabel('重新预览', staleConfirm2);
    expect(previewSeq).toBe(3);
    await clickLabel('确认刷新', document.querySelector('[role="alertdialog"]')!);
    await waitForAlertDialogUnmount();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(postTokens).toContain('outlook:ptok-seq-3');
    expect(postTokens).toContain('gmail:ptok-seq-3');
  });

  it('rejects zero eligible accounts in server preview without issuing any refresh-jobs POST', async () => {
    const jobPosts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'POST' && path === '/api/app/external-accounts/refresh-preview') {
          return ok({
            scope_mode: 'matching',
            total_matched: 0,
            eligible_count: 0,
            rejected_count: 0,
            cross_page_execution_supported: true,
            max_batch_size: 50,
            groups: []
          });
        }
        if (init?.method === 'POST' && path === '/api/remote-connections/refresh-jobs') {
          jobPosts.push(JSON.parse(String(init.body)));
        }
        return ok([]);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('没有可刷新的账号');
    const confirmBtn = Array.from(confirm.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '确认刷新'
    )!;
    expect(confirmBtn.disabled).toBe(true);
    await clickLabel('确认刷新', confirm);
    expect(jobPosts).toHaveLength(0);
  });

  it('Step 5 simulation: reconciles dropped Gmail receipt via family+request_id without duplicating, shows Outlook rejection, retries with same request_id, and surfaces 409 IDEMPOTENCY_CONFLICT', async () => {
    vi.clearAllMocks();
    const previewHistory: ExternalRefreshPreviewRequest[] = [];
    const postHistory: Array<{ family: string; request_id: string; preview_token?: string; connection_ids?: number[] }> = [];
    const reconcileQueries: string[] = [];
    let outlookAttempts = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'POST' && url === '/api/app/external-accounts/refresh-preview') {
          const body = JSON.parse(String(init.body)) as ExternalRefreshPreviewRequest;
          previewHistory.push(body);
          return ok(buildLocalPreviewResponse(body));
        }
        if (init?.method === 'POST' && url === '/api/remote-connections/refresh-jobs') {
          const body = JSON.parse(String(init.body));
          postHistory.push({
            family: body.family,
            request_id: body.request_id,
            preview_token: body.preview_token,
            connection_ids: body.connection_ids
          });
          if (body.family === 'gmail') {
            // 模拟 Gmail 首次服务端已建任务但网络回执丢失
            throw new TypeError('network unavailable');
          }
          outlookAttempts += 1;
          if (outlookAttempts === 1) {
            return Response.json({ success: false, error: 'outlook temporarily rejected' }, { status: 400 });
          }
          // 同意图号二次提交但服务端判定参数不一致 -> 409 IDEMPOTENCY_CONFLICT
          return Response.json(
            {
              success: false,
              error: 'idempotency conflict: parameters differ',
              code: IDEMPOTENCY_CONFLICT_CODE
            },
            { status: 409 }
          );
        }
        if (url.startsWith('/api/remote-connections/refresh-jobs?')) {
          reconcileQueries.push(url);
          if (url.includes('family=gmail') && url.includes('request_id=')) {
            return ok([
              {
                id: 152,
                family: 'gmail',
                status: 'running',
                total: 1,
                succeeded: 0,
                failed: 0,
                concurrency: 20
              }
            ]);
          }
          return ok([]);
        }
        return ok([]);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    // 勾选本页 2 个账号（Outlook id=2 + Gmail id=1）并确认刷新
    togglePageSelection();
    await clickLabel('刷新所选 (2)', container.querySelector('.bulk-dock')!);
    await clickLabel('确认刷新', document.querySelector('[role="alertdialog"]')!);

    // 1. 两个厂商共用同一个稳定 request_id；Gmail 只发了 1 次 POST
    expect(postHistory).toHaveLength(2);
    const intentId = postHistory[0].request_id;
    expect(intentId).toMatch(/^ext-refresh-/);
    expect(postHistory[1].request_id).toBe(intentId);

    // 2. Gmail 丢回执后自动用 family=gmail&request_id=... 复核，成功关联 #152 且绝不重发第二个 Gmail POST
    expect(reconcileQueries).toEqual([
      `/api/remote-connections/refresh-jobs?family=gmail&limit=10&request_id=${encodeURIComponent(intentId)}`
    ]);
    const gmailJobs = client.getQueryData(remoteMailboxKeys.refreshJobs('gmail')) as Array<{ id: number }>;
    expect(gmailJobs.map((job) => job.id)).toEqual([152]);

    // 3. 页面意图状态栏同时展示 Gmail 已关联 #152，Outlook 独立被拒绝
    const intentPanel = container.querySelector('[data-refresh-intent-panel="true"]')!;
    expect(intentPanel).toBeTruthy();
    expect(intentPanel.getAttribute('data-intent-request-id')).toBe(intentId);
    const gmailRow = intentPanel.querySelector('[data-intent-family="gmail"]')!;
    const outlookRow = intentPanel.querySelector('[data-intent-family="outlook"]')!;
    expect(gmailRow.getAttribute('data-intent-status')).toBe('reconciled');
    expect(gmailRow.textContent).toContain('#152');
    expect(outlookRow.getAttribute('data-intent-status')).toBe('rejected');
    expect(outlookRow.textContent).toContain('outlook temporarily rejected');

    // 4. 点击 Outlook「以同一意图号重试」：仅重发 Outlook（携带相同 request_id + preview_token），绝不重发 Gmail
    await clickLabel('以同一意图号重试', outlookRow);
    expect(postHistory).toHaveLength(3);
    expect(postHistory[2]).toEqual({
      family: 'outlook',
      request_id: intentId,
      preview_token: 'ptok:selected:o=2:g=1',
      connection_ids: undefined
    });

    // 5. 服务端返回 409 IDEMPOTENCY_CONFLICT：清晰展示冲突并要求重新预览（不再提供同意图重试）
    const conflictRow = intentPanel.querySelector('[data-intent-family="outlook"]')!;
    expect(conflictRow.getAttribute('data-intent-status')).toBe('conflict');
    expect(conflictRow.textContent).toContain('409 IDEMPOTENCY_CONFLICT');
    expect(conflictRow.textContent).toContain('重新预览');
    expect(conflictRow.textContent).not.toContain('以同一意图号重试');

    // 6. 点击「重新预览」保留原始 scopeMode（selected），而不是错误降级为 matching
    expect(previewHistory).toHaveLength(1);
    await clickLabel('重新预览', conflictRow);
    expect(previewHistory).toHaveLength(2);
    expect(previewHistory[1]).toEqual({
      scope_mode: 'selected',
      connection_ids: [2, 1]
    });
  });

  it('closing refresh drawer never calls stop and batch import persists zero credentials to storage', async () => {
    const runningJob = {
      id: 88,
      family: 'outlook',
      status: 'running',
      total: 10,
      succeeded: 3,
      failed: 0,
      concurrency: 20
    };
    client.setQueryData(remoteMailboxKeys.refreshJobs('outlook'), [runningJob]);
    const stopCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path.includes('/stop')) stopCalls.push(path);
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (path.includes('/refresh-jobs/88/stream')) {
          return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (path.includes('/refresh-jobs?family=outlook')) return ok([runningJob]);
        return ok([]);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    // 打开刷新任务抽屉并关闭 -> 绝不调用 /stop
    await clickLabel('正在刷新 3 / 10', container.querySelector('.dwb-toolbar-maint')!);
    const drawer = document.querySelector('[role="dialog"]')!;
    expect(drawer).toBeTruthy();
    await clickLabel('关闭', drawer);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(stopCalls).toEqual([]);

    // 打开批量导入并粘贴凭据 -> localStorage 与 sessionStorage 绝不落盘任何待处理凭据
    await clickLabel('批量导入', container.querySelector('.dwb-toolbar-right')!);
    const importDialog = document.querySelector('[role="dialog"]')!;
    const textarea = importDialog.querySelector<HTMLTextAreaElement>('textarea.remote-alias-textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'secret-user@outlook.com----cid-secret-1----rt-super-secret-token'
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(JSON.stringify(window.localStorage)).not.toContain('rt-super-secret-token');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('rt-super-secret-token');
  });

  it('creates a first provider group and shared tag, switches group families inside dialog, edits self-bound labels, searches locally and confirms unlinking', async () => {
    const key = remoteMailboxKeys.connections('outlook');
    const account = {
      id: 4,
      access_mode: 'self_bound',
      provider_kind: 'microsoft_graph',
      address: 'box@example.test',
      status: 'healthy'
    };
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
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        const verb = init.method ?? 'GET';
        if (verb !== 'GET') writes.push([path, init.body ? JSON.parse(String(init.body)) : null]);
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (path === '/api/remote-connection-groups?family=outlook') {
          return ok(grouped ? [group, { ...group, id: 22, family: 'gmail', name: 'Other family' }] : []);
        }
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
        if (path === '/api/remote-connection-tags' && verb === 'POST') {
          tagged = true;
          return ok(tag);
        }
        if (path === '/api/remote-connections/4?family=outlook' && verb === 'PATCH') {
          assigned = true;
          return ok(connections()[0]);
        }
        if (path === '/api/remote-connection-groups/21' && verb === 'DELETE') {
          grouped = false;
          return ok({ ok: true });
        }
        if (path === '/api/remote-connection-tags/7' && verb === 'DELETE') {
          tagged = false;
          return ok({ ok: true });
        }
        if (path === '/api/remote-connections?family=outlook') return ok(connections());
        if (path === '/api/remote-connections?family=gmail') return ok([]);
        throw new Error(`Unexpected request: ${path}`);
      })
    );

    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
    await clickLabel('分组与标签');
    typeInput('[aria-label="新建分组"]', ' Orders ');
    await clickLabel('添加分组');
    expect(document.body.textContent).not.toContain('Other family');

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
    await act(async () => {
      client.setQueryData(key, connections());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await clickLabel('备注与标签', container.querySelector('tbody')!);
    await clickLabel('选择分组');
    expect(document.body.textContent).not.toContain('Other family');
    await clickLabel('Orders');
    act(() => document.querySelector<HTMLInputElement>('.remote-tag-checklist input')!.click());
    await clickLabel('保存', document.querySelector('.remote-meta-panel')!);
    expect(writes[3]).toEqual(['/api/remote-connections/4?family=outlook', expect.objectContaining({ group_id: 21, tag_ids: [7] })]);
    for (const name of ['orders', 'returns']) {
      await submitSearch(name);
      expect(container.textContent).toContain(account.address);
    }
    await submitSearch('');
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
    expect(writes.slice(4)).toEqual([
      ['/api/remote-connection-groups/21', null],
      ['/api/remote-connection-tags/7', null]
    ]);
    expect(container.textContent).toContain(account.address);
    expect(container.textContent).not.toMatch(/Orders|Returns/);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes('q='))).toBe(false);
  });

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
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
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
      })
    );

    prependOutlookPage();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
    await selectMixedSecondPage();
    await clickLabel('分组 / 标签', container.querySelector('.bulk-dock')!);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Outlook 1 · Gmail 1');

    await clickLabel('Outlook 分组', dialog);
    await clickLabel('OutGroup');
    await clickLabel('Gmail 分组', dialog);
    await clickLabel('清除分组');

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
    for (const [, body] of bulkCalls) {
      expect(body).not.toHaveProperty('display_name');
      expect(body).not.toHaveProperty('note');
      expect(body).not.toHaveProperty('proxy_url');
    }
    expect(toast.success).toHaveBeenCalled();
  });

  it('previews and refreshes only checked accounts on the current page, split by family', async () => {
    prependOutlookPage();
    const { calls, previewCalls } = stubBulkRequests();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
    await selectMixedSecondPage();
    // 双入口同时可见
    expect(scopeRefreshButton()).toBeTruthy();
    expect(calls).toHaveLength(0);
    await clickLabel('刷新所选 (2)', container.querySelector('.bulk-dock')!);
    expect(previewCalls).toEqual([{ scope_mode: 'selected', connection_ids: [2, 1] }]);
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm).toBeTruthy();
    await clickLabel('确认刷新', confirm);
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual([
      '/api/remote-connections/refresh-jobs',
      expect.objectContaining({ family: 'outlook', only_failed: false, preview_token: 'ptok:selected:o=2:g=1' })
    ]);
    expect(calls).toContainEqual([
      '/api/remote-connections/refresh-jobs',
      expect.objectContaining({ family: 'gmail', only_failed: false, preview_token: 'ptok:selected:o=2:g=1' })
    ]);
    for (const [, body] of calls) {
      expect(body).not.toHaveProperty('connection_ids');
    }
  });

  it('bulk deletes only the current page after confirmation, split by family', async () => {
    prependOutlookPage();
    const { calls } = stubBulkRequests();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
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
    const { calls } = stubBulkRequests();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
    await selectMixedSecondPage();
    await clickLabel('导出凭据', container.querySelector('.bulk-dock')!);
    const summary = document.querySelector('[role="dialog"] p')?.textContent;
    expect(summary).toContain('已选 2 个');
    expect(summary).toMatch(/Outlook.*\(1\).*Gmail.*\(1\)/);
    expect(calls).toHaveLength(0);
  });

  it('intersects provider group and status in both preview request and submitted IDs', async () => {
    client.setQueryData(remoteMailboxKeys.groups('outlook'), [
      { id: 21, owner_id: 1, family: 'outlook', name: 'Orders', sort_order: 0 }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { id: 2, provider_kind: 'microsoft_graph', address: 'a@example.test', status: 'error', group_id: 21 },
      { id: 3, provider_kind: 'microsoft_graph', address: 'b@example.test', status: 'healthy', group_id: 21 },
      { id: 4, provider_kind: 'microsoft_graph', address: 'c@example.test', status: 'error', group_id: null }
    ]);
    const { calls, previewCalls } = stubBulkRequests();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
    await clickLabel('按分组筛选');
    await clickLabel('Outlook · Orders', document.querySelector('[role="listbox"]')!);
    await clickLabel('状态', container.querySelector('.dwb-toolbar-left')!);
    await clickLabel('异常', document.querySelector('[role="listbox"]')!);
    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(previewCalls).toEqual([
      {
        scope_mode: 'matching',
        family: 'outlook',
        group_id: 21,
        status: 'error'
      }
    ]);
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('Outlook · Orders · 异常');
    expect(calls).toHaveLength(0);
    await clickLabel('确认刷新', confirm);
    expect(calls).toEqual([
      [
        '/api/remote-connections/refresh-jobs',
        expect.objectContaining({ family: 'outlook', only_failed: false, preview_token: 'ptok:matching:o=2:g=' })
      ]
    ]);
    expect(calls[0][1]).not.toHaveProperty('connection_ids');
  });

  it('forwards ungrouped: true without group_id in matching refresh-preview and previews only ungrouped accounts', async () => {
    client.setQueryData(remoteMailboxKeys.groups('outlook'), [
      { id: 21, owner_id: 1, family: 'outlook', name: 'Orders', sort_order: 0 }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('outlook'), [
      { id: 2, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'grouped@example.test', status: 'healthy', group_id: 21 },
      { id: 4, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'ungrouped-out@example.test', status: 'healthy', group_id: null }
    ]);
    client.setQueryData(remoteMailboxKeys.connections('gmail'), [
      { id: 1, access_mode: 'self_bound', provider_kind: 'gmail_imap', address: 'ungrouped-gm@example.test', status: 'healthy', group_id: null }
    ]);
    const { calls, previewCalls } = stubBulkRequests();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );

    await clickLabel('按分组筛选');
    await clickLabel('未分组', document.querySelector('[role="listbox"]')!);
    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(previewCalls).toEqual([
      {
        scope_mode: 'matching',
        ungrouped: true
      }
    ]);
    expect(previewCalls[0]).not.toHaveProperty('group_id');
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('匹配 2 个 · 可执行 2 个');
    await clickLabel('确认刷新', confirm);
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual([
      '/api/remote-connections/refresh-jobs',
      expect.objectContaining({ family: 'outlook', preview_token: 'ptok:matching:o=4:g=1' })
    ]);
    expect(calls).toContainEqual([
      '/api/remote-connections/refresh-jobs',
      expect.objectContaining({ family: 'gmail', preview_token: 'ptok:matching:o=4:g=1' })
    ]);
    for (const [, body] of calls) {
      expect(body).not.toHaveProperty('connection_ids');
    }
  });

  it('does not submit a replaced account even if the confirmation count is unchanged', async () => {
    const { calls } = stubBulkRequests();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain('包含所有分页');
    await act(async () => {
      client.setQueryData(remoteMailboxKeys.connections('gmail'), [
        { id: 444, access_mode: 'self_bound', address: 'new@example.test', provider_kind: 'gmail_imap', status: 'healthy' }
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(confirm.textContent).toContain('已变化');
    await clickLabel('确认刷新', confirm);
    expect(calls).toHaveLength(0);
  });

  it('never treats a partial provider list as all accounts and disables refresh when a provider query fails or is paused', async () => {
    client.removeQueries({ queryKey: remoteMailboxKeys.connections('gmail') });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: false }, { status: 503 })));
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(client.getQueryState(remoteMailboxKeys.connections('gmail'))?.status).toBe('error');
    const trigger = scopeRefreshButton();
    expect(trigger.disabled).toBe(true);
    expect(trigger.textContent).toContain('—');
    act(() => trigger.click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    // Paused offline case
    client.removeQueries({ queryKey: remoteMailboxKeys.connections('gmail') });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: [] })));
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <ExternalAccountsPage />
          </QueryClientProvider>
        );
      });
      expect(scopeRefreshButton().disabled).toBe(true);
    } finally {
      await act(async () => {
        onlineManager.setOnline(true);
      });
    }
  });

  it('uses SelectDropdown (not SegmentedTabs) to switch target provider in Create, BatchImport, and Labels dialogs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: [] })));
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );

    await clickLabel('导入账号', container.querySelector('.dwb-toolbar-right')!);
    const createDialog = document.querySelector('[role="dialog"]')!;
    expect(createDialog.textContent).toContain('目标服务商');
    expect(createDialog.textContent).toContain('接入方式');
    expect(createDialog.querySelector('[role="tab"]')).toBeNull();
    const createProviderBtn = createDialog.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="选择目标服务商"]')!;
    expect(createProviderBtn).toBeTruthy();
    await act(async () => {
      createProviderBtn.click();
    });
    await clickLabel('Gmail');
    expect(createProviderBtn.textContent?.trim()).toBe('Gmail');
    await clickLabel('关闭', createDialog);

    await clickLabel('批量导入', container.querySelector('.dwb-toolbar-right')!);
    const importDialog = document.querySelector('[role="dialog"]')!;
    expect(importDialog.textContent).toContain('目标服务商');
    expect(importDialog.querySelector('[role="tab"]')).toBeNull();
    const importProviderBtn = importDialog.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="选择导入目标服务商"]')!;
    expect(importProviderBtn).toBeTruthy();
    await act(async () => {
      importProviderBtn.click();
    });
    await clickLabel('Gmail');
    expect(importProviderBtn.textContent?.trim()).toBe('Gmail');
    await clickLabel('关闭', importDialog);

    await clickLabel('分组与标签', container.querySelector('.dwb-toolbar-right')!);
    const labelsDialog = document.querySelector('[role="dialog"]')!;
    expect(labelsDialog.querySelector('[role="tab"]')).toBeNull();
    const labelsProviderBtn = labelsDialog.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="切换分组所属服务商"]')!;
    expect(labelsProviderBtn).toBeTruthy();
    await act(async () => {
      labelsProviderBtn.click();
    });
    await clickLabel('Gmail');
    expect(labelsProviderBtn.textContent?.trim()).toBe('Gmail');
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
    const optionLabels = Array.from(document.querySelectorAll('[role="listbox"] [role="option"]')).map(
      (el) => el.textContent || ''
    );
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
      { id: 2, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'one@outlook.com', status: 'healthy' },
      { id: 5, access_mode: 'self_bound', provider_kind: 'microsoft_graph', address: 'two@outlook.com', status: 'healthy' }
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

    act(() => {
      rowCheckboxes[0].click();
    });
    expect(headerCheckbox.checked).toBe(false);
    expect(headerCheckbox.indeterminate).toBe(true);

    act(() => {
      rowCheckboxes[1].click();
    });
    expect(headerCheckbox.checked).toBe(true);
    expect(headerCheckbox.indeterminate).toBe(false);
  });

  it('splits toolbar into two T05 rows with DateTimeRangePicker, read-only stat pills, dynamic reset, and maintenance cluster', async () => {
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

    const toolbar = container.querySelector('[data-workbench-toolbar="true"]')!;
    const row1 = toolbar.querySelector('[data-toolbar-row="primary"]')!;
    const row2 = toolbar.querySelector('[data-toolbar-row="secondary"]')!;
    expect(row1).toBeTruthy();
    expect(row2).toBeTruthy();
    expect(row1.querySelector('[data-time-range-trigger="true"]')).toBeTruthy();

    const pills = Array.from(row2.querySelectorAll('.dwb-stat-pill')).map((el) => el.textContent?.trim());
    expect(pills).toEqual(['全部3', '正常1', '需重授权1', '异常1']);

    const maint = row2.querySelector('.dwb-toolbar-maint')!;
    expect(maint.textContent).toContain('视图');
    expect(maint.querySelector('button.icon-btn[aria-label="重新加载列表"]')).toBeTruthy();

    expect(row1.querySelector('[data-workbench-reset="true"]')).toBeNull();
    togglePageSelection();
    await submitSearch('err@');
    expect(container.textContent).toContain('err@outlook.com');
    expect(container.textContent).not.toContain('ok@outlook.com');
    expectSelectionCleared();
    expect(scopeRefreshButton().textContent?.trim()).toBe('刷新筛选结果匹配 1 条');

    const resetBtn = row1.querySelector<HTMLButtonElement>('[data-workbench-reset="true"]')!;
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn.click();
    });
    expect(row1.querySelector('[data-workbench-reset="true"]')).toBeNull();
    expect(container.textContent).toContain('ok@outlook.com');
    expect(scopeRefreshButton().textContent?.trim()).toBe('刷新全部匹配 3 条');
  });

  it('clears the selection on page and page-size changes (50/200/500) without restoring it on return', async () => {
    prependOutlookPage(50);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    expect(container.querySelectorAll('tbody tr').length).toBe(50);
    await selectMixedSecondPage();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(container.querySelector('.bulk-dock')?.textContent).toContain('刷新所选 (2)');

    await clickLabel('1', container.querySelector('nav.pagination')!);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(50);
    expectSelectionCleared();

    for (const [size, visible] of [['200', 52], ['50', 50]] as const) {
      const pageSizeTrigger = container.querySelector<HTMLButtonElement>('nav.pagination button[role="combobox"]')!;
      await act(async () => {
        pageSizeTrigger.click();
      });
      await clickLabel(size, document.querySelector('[role="listbox"]')!);
      expect(container.querySelectorAll('tbody tr')).toHaveLength(visible);
      expectSelectionCleared();
    }
  });

  it('opens batch share dialog prefilled with selected self-bound accounts from BulkActionDock', async () => {
    vi.clearAllMocks();
    const bulkShareBodies: unknown[] = [];
    const ok = (data: unknown) => Response.json({ success: true, data });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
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
      })
    );

    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );

    const selectAll = container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!;
    await act(async () => {
      selectAll.click();
    });

    const dock = document.querySelector('.external-selection-dock')!;
    await clickLabel('批量分享', dock);

    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('已选 2 个');
    const noteInput = dialog.querySelector<HTMLInputElement>('#share-create-note')!;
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
        if (path.includes('/remote-connections?family=outlook')) return ok(outlookList);
        if (path.includes('/remote-connections?family=gmail')) return ok(gmailList);
        return ok([]);
      })
    );

    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      )
    );
    const tableBox = container.querySelector<HTMLDivElement>('.external-table-box')!;
    const firstDeleteBtn = container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]')[0]!;
    await act(async () => {
      firstDeleteBtn.click();
    });

    const confirmDialog = document.querySelector('[role="alertdialog"]')!;
    await clickLabel('删除连接', confirmDialog);

    await vi.waitFor(() => expect(deleteEffectMock).toHaveBeenCalledTimes(1));
    expect(deleteEffectMock).toHaveBeenLastCalledWith([2], { scope: tableBox });
    const rowDeleteBtnsDuringAnim = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]'));
    expect(rowDeleteBtnsDuringAnim).toHaveLength(2);
    expect(rowDeleteBtnsDuringAnim.every((btn) => btn.disabled)).toBe(true);

    await waitForAlertDialogUnmount();
    await act(async () => {
      resolveSingleEffect();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const remainingDeleteBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button[title="删除"]'));
    expect(remainingDeleteBtns).toHaveLength(1);
    expect(remainingDeleteBtns[0].disabled).toBe(false);
  });

  it('R2-M3: disables retry preview and explains clearly when targets drop to zero while confirm dialog is open', async () => {
    const { previewCalls } = stubBulkRequests({ crossPageSupported: true });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    await act(async () => {
      scopeRefreshButton().click();
    });
    for (let i = 0; i < 10; i += 1) {
      if (document.querySelector('[role="alertdialog"] [data-preview-summary="true"]')) break;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(document.querySelector('[role="alertdialog"] [data-preview-summary="true"]')).toBeTruthy();
    expect(previewCalls).toHaveLength(1);

    // 确认弹窗打开期间，所有匹配目标归零（如外部列表清空）
    await act(async () => {
      client.setQueryData(remoteMailboxKeys.connections('outlook'), []);
      client.setQueryData(remoteMailboxKeys.connections('gmail'), []);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const confirm = document.querySelector('[role="alertdialog"]')!;
    const staleAlert = confirm.querySelector('[data-refresh-stale="true"]')!;
    expect(staleAlert).toBeTruthy();
    expect(staleAlert.textContent).toContain('当前已无可刷新目标');

    const retryBtn = Array.from(confirm.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '重新预览'
    )!;
    expect(retryBtn).toBeTruthy();
    expect(retryBtn.disabled).toBe(true);

    const confirmBtn = Array.from(confirm.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '确认刷新'
    )!;
    expect(confirmBtn.disabled).toBe(true);

    // 即使尝试点击被禁用的「重新预览」，也不会静默或额外发起预览请求
    await act(async () => {
      retryBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(previewCalls).toHaveLength(1);
  });

  it('R2-M3: closes confirm dialog on dual-provider partial 409 so user handles failed provider in lastIntent without resubmitting succeeded provider', async () => {
    const postCalls: Array<{ family: string; preview_token?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        const ok = (data: unknown) => Response.json({ success: true, data });
        if (init?.method === 'POST' && path === '/api/app/external-accounts/refresh-preview') {
          const base = buildLocalPreviewResponse(JSON.parse(String(init.body)));
          return ok({ ...base, preview_token: 'ptok-dual-partial' });
        }
        if (init?.method === 'POST' && path === '/api/remote-connections/refresh-jobs') {
          const body = JSON.parse(String(init.body));
          postCalls.push({ family: body.family, preview_token: body.preview_token });
          if (body.family === 'outlook') {
            return ok({
              job: {
                id: 301,
                family: 'outlook',
                request_id: body.request_id,
                status: 'queued',
                total: 1,
                succeeded: 0,
                failed: 0,
                concurrency: 20
              },
              idempotent: false
            });
          }
          // Gmail 侧返回 409 TARGET_SCOPE_CHANGED
          return Response.json(
            { success: false, error: 'refresh target scope changed', code: TARGET_SCOPE_CHANGED_CODE },
            { status: 409 }
          );
        }
        return ok([]);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ExternalAccountsPage />
        </QueryClientProvider>
      );
    });

    await act(async () => {
      scopeRefreshButton().click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const confirm = document.querySelector('[role="alertdialog"]')!;
    await clickLabel('确认刷新', confirm);
    await waitForAlertDialogUnmount();

    // 因 Outlook 已成功建单，确认弹窗必须关闭，避免诱导重复提交 Outlook
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(postCalls).toHaveLength(2);

    // 页面 lastIntent 面板分别展示 Outlook 已建单与 Gmail 409 失败侧
    const intentPanel = container.querySelector('[data-refresh-intent-panel="true"]')!;
    expect(intentPanel).toBeTruthy();
    const outlookRow = intentPanel.querySelector('[data-intent-family="outlook"]')!;
    const gmailRow = intentPanel.querySelector('[data-intent-family="gmail"]')!;
    expect(outlookRow.getAttribute('data-intent-status')).toBe('created');
    expect(outlookRow.textContent).toContain('#301');
    expect(gmailRow.getAttribute('data-intent-status')).toBe('scope_changed');
    expect(gmailRow.textContent).toContain('409 TARGET_SCOPE_CHANGED');
  });
});
