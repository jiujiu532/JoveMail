import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store';
import { toast } from 'sonner';
import { ApiKeysFeature } from '../index';
import { apiKeyMailboxStatsQueryKey, apiKeysQueryKey } from '../queries';
import type { APIKey, User } from '../types';
import { ApiKeysTable, formatScopeSummary } from './ApiKeysTable';

const SAMPLE_KEY: APIKey = {
  id: 42,
  name: 'ci-runner',
  key_prefix: 'key-jovemail-ab123456',
  enabled: true,
  daily_limit: 100,
  total_limit: 1000,
  used_today: 5,
  total_used: 20,
  created_at: '2026-01-01T00:00:00Z'
};

const user: User = {
  id: 1, email: 'operator@example.test', nickname: 'operator', role: 'user', enabled: true,
  daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0, public_mailbox_created: 0,
  public_mailbox_today: 0, private_mailbox_created: 0, created_at: SAMPLE_KEY.created_at
};

vi.mock('../../../lib/feedback', () => ({ runDeleteEffect: vi.fn(), notifySuccess: vi.fn() }));

function response(data: unknown, status = 200) {
  return Response.json({ success: status === 200, data, error: status === 200 ? undefined : 'Request failed' }, { status });
}

describe('ApiKeysTable', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState(null, '', '/app/api-keys');
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const records = Array.from({ length: 52 }, (_, i) => ({
    ...SAMPLE_KEY, id: i + 1, name: i === 51 ? 'other' : `job-${i + 1}`, enabled: i !== 51
  }));

  async function renderFeature(fetcher: typeof fetch, mailboxStats: Record<string, unknown> = {}) {
    vi.stubGlobal('fetch', fetcher);
    client.setQueryData(apiKeysQueryKey, records);
    client.setQueryData(apiKeyMailboxStatsQueryKey, mailboxStats);
    await act(async () => root.render(
      <QueryClientProvider client={client}><ApiKeysFeature user={user} /></QueryClientProvider>
    ));
  }

  function get<T extends HTMLElement = HTMLElement>(selector: string) {
    const element = document.querySelector<T>(selector);
    if (!element) throw new Error(`Missing ${selector}`);
    return element;
  }

  async function click(selector: string) {
    await act(async () => get(selector).click());
  }

  const selectPage = 'thead input[type="checkbox"]';
  const bulkDelete = '.bulk-dock-btn.is-danger';
  const bulkClear = '.bulk-dock-close';
  const nextPage = 'button.pagination-btn:last-child';
  const selected = () => Array.from(container.querySelectorAll('tbody input:checked'), node => node.closest('tr')?.querySelector('[data-key-id]')?.getAttribute('data-key-id'));

  it('clears selection on page change and deletes only confirmed current-page selection', async () => {
    const deleted: string[] = [];
    await renderFeature(async (url, init) => {
      if (init?.method === 'DELETE') deleted.push(String(url));
      return response(records);
    });
    await click(selectPage);
    expect(get(bulkDelete).textContent).toContain('(50)');
    expect(get(bulkClear).getAttribute('aria-label')).toBe('取消选择');
    // 确认底部批量操作浮条在「停用」和「删除」之间渲染分隔线
    const dockActions = get('.bulk-dock-actions');
    const actionChildren = Array.from(dockActions.children);
    expect(actionChildren.map((el) => el.className)).toEqual([
      'bulk-dock-btn',
      'bulk-dock-btn',
      'bulk-dock-sep',
      'bulk-dock-btn is-danger'
    ]);

    // 翻到第 2 页时自动清空勾选
    await click(nextPage);
    expect(document.querySelector('.bulk-dock')).toBeNull();
    expect(get<HTMLInputElement>(selectPage).checked).toBe(false);
    expect(get<HTMLInputElement>(selectPage).indeterminate).toBe(false);

    await click(selectPage);
    expect(get(bulkDelete).textContent).toContain('(2)');
    await click(bulkDelete);
    expect(get('#confirm-modal-desc').textContent).toContain('2 个');
    expect(Array.from(document.querySelectorAll('[role="alertdialog"] li'), node => node.textContent))
      .toEqual(['job-51 (#51)', 'other (#52)']);
    await click('[role="alertdialog"] button[aria-label]');
    expect(deleted).toEqual([]);
    await click(bulkDelete);
    await click('[role="alertdialog"] button:last-of-type:not([aria-label])');
    expect(deleted).toEqual([51, 52].map(id => `/api/api-keys/${id}`));
  });

  it('clears selection when changing page size and keeps sorted filtered results', async () => {
    await renderFeature(async () => response(records));
    const search = get<HTMLInputElement>('.console-list-shell input[placeholder]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'job-');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      search.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(get('.external-toolbar-match-meta').textContent).toContain('已匹配 51 / 52');
    await click('thead .data-table-sort');
    await click('thead .data-table-sort');
    await click(nextPage);
    await click(selectPage);
    expect(get(bulkDelete).textContent).toContain('(1)');
    expect(selected()).toEqual(['1']);
    await click('.pagination-page-size button');
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(node => node.textContent === '200');
    expect(option).toBeDefined();
    await act(async () => option?.click());
    // 切换每页条数自动清空勾选
    expect(document.querySelector('.bulk-dock')).toBeNull();
    expect(get<HTMLInputElement>(selectPage).checked).toBe(false);
    expect(get<HTMLInputElement>(selectPage).indeterminate).toBe(false);
    await click(selectPage);
    expect(get(bulkDelete).textContent).toContain('(51)');
    expect(selected()).toEqual(Array.from({ length: 51 }, (_, i) => String(51 - i)));
    await click(selectPage);
    expect(document.querySelector('.bulk-dock')).toBeNull();
  }, 15_000);

  it('clears selection when status filter, search, or reset changes', async () => {
    const selectStatus = async (labelPrefix: string) => {
      await click('.console-toolbar-select button[role="combobox"]');
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (node) => node.textContent?.startsWith(labelPrefix)
      );
      expect(option, labelPrefix).toBeDefined();
      await act(async () => option?.click());
    };
    await renderFeature(async () => response(records));
    await click('tbody tr:first-child input[type="checkbox"]');
    expect(document.querySelector('.bulk-dock')).not.toBeNull();

    // 切换状态筛选清空勾选
    await selectStatus('启用');
    expect(document.querySelector('.console-toolbar-reset')).not.toBeNull();
    expect(document.querySelector('.bulk-dock')).toBeNull();
    expect(selected()).toEqual([]);

    // 手动提交搜索词清空勾选（Q7）
    await click('tbody tr:first-child input[type="checkbox"]');
    expect(document.querySelector('.bulk-dock')).not.toBeNull();
    const search = get<HTMLInputElement>('.console-list-shell input[placeholder]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'job-1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      search.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('.bulk-dock')).toBeNull();

    // 重置筛选清空勾选并收起重置按钮
    await click('tbody tr:first-child input[type="checkbox"]');
    expect(document.querySelector('.bulk-dock')).not.toBeNull();
    await click('.console-toolbar-reset');
    expect(document.querySelector('.bulk-dock')).toBeNull();
    expect(document.querySelector('.console-toolbar-reset')).toBeNull();
  });

  it('renders 2-row quadrant toolbar stat pills, keeps all columns visible by default, and formats empty/scoped summaries', async () => {
    await renderFeature(
      async () => response(records),
      { domain_mailbox_today: 8, domain_mailbox_daily_limit: 10, domain_mailbox_remaining: 2 }
    );

    // 顶部不再渲染 4 张大卡片
    expect(container.querySelector('.table-summary-strip')).toBeNull();
    // 渲染 2 行四象限工具栏与 Row 2 统计胶囊 + 右侧维护区
    const toolbar = get('.console-list-toolbar.is-quadrant');
    const row2 = toolbar.querySelector('.external-toolbar-row-secondary');
    expect(row2).not.toBeNull();
    const pills = Array.from(row2!.querySelectorAll<HTMLElement>('.external-stat-pill'));
    expect(pills).toHaveLength(4);
    expect(pills[0].textContent).toContain('全部');
    expect(pills[0].textContent).toContain('52');
    expect(pills[0].getAttribute('title')).toContain('已停用 1');
    expect(pills[1].textContent).toContain('启用');
    expect(pills[1].textContent).toContain('51');
    expect(pills[2].textContent).toContain('今日调用');
    expect(pills[2].textContent).toContain('260');
    expect(pills[2].getAttribute('title')).toContain('1040');
    expect(pills[3].textContent).toContain('今日建箱');
    expect(pills[3].textContent).toContain('8 / 10');
    expect(pills[3].querySelector('.external-stat-bar')?.className).toContain('is-warn');
    expect(pills[3].getAttribute('title')).toContain('公共与私有域名共用');

    const maint = row2!.querySelector('.external-toolbar-maint');
    const viewTrigger = maint?.querySelector('.data-table-view-trigger');
    expect(viewTrigger).not.toBeNull();
    expect(viewTrigger?.getAttribute('data-active')).toBeNull();
    expect(viewTrigger?.querySelector('.data-table-view-trigger-badge')).toBeNull();
    expect(maint?.querySelector('.icon-btn')).not.toBeNull();

    // 表头使用「密钥标识」，且与全站一致默认展示全部列（含「创建时间」）
    const headers = Array.from(container.querySelectorAll('thead th'), (th) => th.textContent?.trim());
    expect(headers).toContain('密钥标识');
    expect(headers).not.toContain('Key');
    expect(headers).toContain('创建时间');

    // 空过期时间展示「永不过期」，未配置 scope 不再显示「0 项操作」
    const bodyText = container.querySelector('tbody')?.textContent ?? '';
    expect(bodyText).toContain('永不过期');
    expect(bodyText).toContain('未配置权限范围');
    expect(bodyText).not.toContain('0 项操作');

    // 校验各种 scope 摘要格式（中英文）
    expect(formatScopeSummary(undefined, true)).toBe('未配置权限范围');
    expect(formatScopeSummary({ operations: [], all_resources: false }, true)).toBe('未配置权限范围');
    expect(formatScopeSummary({ operations: [], all_resources: false }, false)).toBe('No permissions configured');
    expect(formatScopeSummary({ operations: ['listMailboxes', 'listEmails', 'getEmail'], all_resources: true }, true))
      .toBe('只读 · 3 项 · 全部资源');
    expect(formatScopeSummary({ operations: ['listMailboxes', 'listEmails', 'getEmail'], all_resources: true }, false))
      .toBe('Read-only · 3 ops · All resources');
    expect(formatScopeSummary({ operations: ['listEmails', 'generateEmail'], all_resources: false, domain_ids: [1], assignment_ids: [9, 10] }, true))
      .toBe('读写 · 2 项 · 指定资源 · 2 份租约');
    expect(formatScopeSummary({ operations: ['listEmails', 'generateEmail'], all_resources: false, domain_ids: [1], assignment_ids: [9, 10] }, false))
      .toBe('Read/Write · 2 ops · Selected resources · 2 leases');
  });

  it('clears selection with Q22 notice when page members change after partial deletion', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => 'partial');
    const info = vi.spyOn(toast, 'info').mockImplementation(() => 'cleared');
    await renderFeature(async (url, init) => {
      if (init?.method !== 'DELETE') return response(records.slice(0, 51));
      return response(null, String(url).endsWith('/51') ? 409 : 200);
    });
    await click(nextPage);
    await click(selectPage);
    await click(bulkDelete);
    await click('[role="alertdialog"] button:last-of-type:not([aria-label])');
    await act(async () => { await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce()); });
    // Q22：当前页成员集合因 #52 删除而改变，清空原勾选并轻提示，且剩余 #51 仍可重新操作
    expect(selected()).toEqual([]);
    expect(info).toHaveBeenCalled();
    expect(get<HTMLInputElement>('tbody input[type="checkbox"]').disabled).toBe(false);
  });

  it('serializes writes for one key while a different key can finish independently', async () => {
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const writes: string[] = [];
    const server = records.map(key => ({ ...key }));
    await renderFeature(async (url, init) => {
      if (init?.method !== 'PATCH') return response(server);
      const id = Number(String(url).split('/').pop());
      const { enabled } = JSON.parse(String(init.body));
      writes.push(`${id}:${enabled}`);
      if (writes.length === 1) await first;
      server[id - 1].enabled = enabled;
      return response(server[id - 1]);
    });
    const firstSwitch = 'tbody tr:first-child [role="switch"]';
    await click(firstSwitch);
    await act(async () => { await vi.waitFor(() => expect(writes).toContain('1:false')); });
    await click(firstSwitch);
    await click('tbody tr:nth-child(2) [role="switch"]');
    const beforeRelease = [...writes];
    await act(async () => {
      release();
      await vi.waitFor(() => expect(writes).toHaveLength(3));
    });
    expect(beforeRelease).toEqual(['1:false', '2:false']);
    expect(writes.at(-1)).toBe('1:true');
    expect(server[0].enabled).toBe(true);
    expect(server[1].enabled).toBe(false);
    expect(get(firstSwitch).getAttribute('aria-checked')).toBe('true');
  });

  it('reads back the server value after a lost response without retrying the write', async () => {
    const failed = vi.spyOn(toast, 'error').mockImplementation(() => 'failed');
    const requests: string[] = [];
    await renderFeature(async (_url, init) => {
      requests.push(init?.method ?? 'GET');
      if (init?.method === 'PATCH') return response(null, 503);
      return response([{ ...records[0], enabled: false }, ...records.slice(1)]);
    });
    await click('tbody tr:first-child [role="switch"]');
    await act(async () => {
      await vi.waitFor(() => expect(client.getQueryData<APIKey[]>(apiKeysQueryKey)?.[0].enabled).toBe(false));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(failed).toHaveBeenCalledOnce();
    expect(requests).toEqual(['PATCH', 'GET']);
    expect(get('tbody tr:first-child [role="switch"]').getAttribute('aria-checked')).toBe('false');
  });

  it('renders masked key as non-interactive code without calling /reveal', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ApiKeysTable
            keys={[SAMPLE_KEY]}
            isLoading={false}
            selectedKeyIds={[]}
            onSelectedKeyIdsChange={vi.fn()}
            deletePending={false}
            onRequestDelete={vi.fn()}
            onRequestBulkDelete={vi.fn()}
          />
        </QueryClientProvider>
      );
    });

    const maskCode = container.querySelector('code.key-copy-mask');
    expect(maskCode).not.toBeNull();
    expect(maskCode?.textContent).toContain('key-jovemail-');
    expect(container.querySelector('button.key-copy')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders Enable and Disable actions in BulkActionDock and toggles only eligible selected keys', async () => {
    const patches: Array<{ url: string; enabled: boolean }> = [];
    await renderFeature(async (url, init) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { enabled: boolean };
        patches.push({ url: String(url), enabled: body.enabled });
        const id = Number(String(url).split('/').pop());
        return response({ ...records[id - 1], enabled: body.enabled });
      }
      return response(records);
    });

    // 第 2 页包含 #51（已启用）与 #52（已停用）
    await click(nextPage);
    await click(selectPage);

    const dockButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.bulk-dock .bulk-dock-btn'));
    expect(dockButtons.map((btn) => btn.textContent?.trim())).toEqual(['启用', '停用', '删除选中 (2)']);
    const [enableBtn, disableBtn] = dockButtons;
    expect(enableBtn.disabled).toBe(false);
    expect(disableBtn.disabled).toBe(false);

    await act(async () => {
      enableBtn.click();
    });
    await act(async () => {
      await vi.waitFor(() => expect(patches).toEqual([{ url: '/api/api-keys/52', enabled: true }]));
    });

    patches.length = 0;
    await act(async () => {
      disableBtn.click();
    });
    await act(async () => {
      await vi.waitFor(() => expect(patches).toEqual([{ url: '/api/api-keys/51', enabled: false }]));
    });
  });

  it('invokes bulk enable and disable callbacks directly on ApiKeysTable', async () => {
    const onEnable = vi.fn();
    const onDisable = vi.fn();
    const enabledKey: APIKey = { ...SAMPLE_KEY, id: 101, name: 'active-key', enabled: true };
    const disabledKey: APIKey = { ...SAMPLE_KEY, id: 102, name: 'paused-key', enabled: false };

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ApiKeysTable
            keys={[enabledKey, disabledKey]}
            isLoading={false}
            selectedKeyIds={[101, 102]}
            onSelectedKeyIdsChange={vi.fn()}
            deletePending={false}
            onRequestDelete={vi.fn()}
            onRequestBulkDelete={vi.fn()}
            onRequestBulkEnable={onEnable}
            onRequestBulkDisable={onDisable}
          />
        </QueryClientProvider>
      );
    });

    const dockButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.bulk-dock .bulk-dock-btn'));
    const enableBtn = dockButtons.find((btn) => btn.textContent?.trim() === '启用')!;
    const disableBtn = dockButtons.find((btn) => btn.textContent?.trim() === '停用')!;
    await act(async () => {
      enableBtn.click();
      disableBtn.click();
    });
    expect(onEnable).toHaveBeenCalledWith([disabledKey]);
    expect(onDisable).toHaveBeenCalledWith([enabledKey]);
  });
});
