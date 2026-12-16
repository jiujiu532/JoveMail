import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteMailboxKeys } from '../features/remote-mailbox/remoteMailboxApi';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore } from '../store';
import { ExternalAccountsPage } from './ExternalAccountsPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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
      public_enabled: true,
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

  it('hides provider tab when administrator disables bind_enabled', async () => {
    client.setQueryData(queryKeys.mailPlanes, {
      domain_enabled: true,
      advanced_enabled: true,
      public_enabled: true,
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
      public_enabled: true,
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
      public_enabled: true,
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
