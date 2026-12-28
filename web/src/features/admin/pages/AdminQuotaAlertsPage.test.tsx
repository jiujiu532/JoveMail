import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import zhCN from '../../../locales/zh-CN';
import enUS from '../../../locales/en-US';
import { queryKeys } from '../../../lib/queryKeys';
import { clearPrivateSearchSlotsForUser, setSearchPrivacyUserId } from '../../../lib/searchPrivacy';
import { buildTableViewStorageKey } from '../../../hooks/useTableViewPreferences';
import { useAppStore } from '../../../store';
import type { AdminQuotaAlert } from '../../../types';
import { AdminQuotaAlertsPage, quotaAlertKindLabel } from './AdminQuotaAlertsPage';

function makeAlert(id: number, overrides: Partial<AdminQuotaAlert> = {}): AdminQuotaAlert {
  return {
    id,
    kind: 'user',
    label: `user-${id}@example.test`,
    enabled: true,
    severity: 'warning',
    reason: 'daily_quota_near_limit',
    daily_limit: 100,
    used_today: 85,
    total_limit: 1000,
    total_used: 400,
    last_used_at: '2026-05-01T12:00:00.000Z',
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flush(ms = 10) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('quotaAlertKindLabel', () => {
  it('labels users in the current language', () => {
    expect(quotaAlertKindLabel('user', undefined, zhCN)).toBe(zhCN.admin.quotaAlerts.kindUser);
    expect(quotaAlertKindLabel('user', 'ignored', enUS)).toBe(enUS.admin.quotaAlerts.kindUser);
  });

  it('labels API keys and includes the owner when present', () => {
    expect(quotaAlertKindLabel('api_key', undefined, zhCN)).toBe(zhCN.admin.quotaAlerts.kindAPIKey);
    expect(quotaAlertKindLabel('api_key', 'ops@example.com', enUS)).toBe(
      enUS.admin.quotaAlerts.kindAPIKeyWithOwner.replace('{owner}', 'ops@example.com')
    );
  });
});

describe('AdminQuotaAlertsPage (A13 pilot: T05.1 & T05.2 workbench)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  const adminUser = {
    id: 201,
    role: 'admin' as const,
    is_root: false,
    enabled: true,
    nickname: 'Ops',
    email: 'ops@example.test',
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(adminUser.id);
    window.history.replaceState(null, '', '/admin/quota-alerts');
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(queryKeys.me, { user: adminUser });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    localStorage.clear();
    sessionStorage.clear();
    setSearchPrivacyUserId(null);
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderAlerts() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminQuotaAlertsPage />
        </QueryClientProvider>
      );
    });
    await flush();
  }

  it('omits redundant go-to-users button and never renders a synthetic creation-time picker on A13', async () => {
    // T05.2：默认页容量统一为 50 且查询键按账号作用域 u201 隔离
    client.setQueryData([...queryKeys.admin.quotaAlerts(1, 50), 'u201'], {
      items: [],
      page: 1,
      per_page: 50,
      total: 0,
      total_pages: 1,
    });

    await renderAlerts();

    const buttons = Array.from(container.querySelectorAll('button')).map((b) => b.textContent || '');
    expect(buttons.some((label) => label.includes(zhCN.admin.quotaAlerts.goToUsers))).toBe(false);
    // A13 无告警创建时间，严禁渲染时间范围选择器
    expect(container.querySelector('[data-time-range-trigger="true"]')).toBeNull();
    expect(container.textContent).toContain('当前所有用户与密钥均在安全配额内');
  });

  it('T05.1 & T05.2 & R2-L3: integrates Q7 private search, IME safety, non-blocking draft, 50/200/500 pagination, bilingual stat units, and clean reset preserving pageSize', async () => {
    const sampleAlerts = [
      makeAlert(1, { label: 'alpha@example.test', severity: 'critical', kind: 'user' }),
      makeAlert(2, { label: 'bot-key', owner: 'beta@example.test', severity: 'warning', kind: 'api_key' }),
    ];
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        const url = new URL(String(rawUrl), 'http://localhost');
        const page = Number(url.searchParams.get('page') || '1');
        const perPage = Number(url.searchParams.get('per_page') || '50');
        return Response.json({
          success: true,
          data: {
            items: sampleAlerts,
            page,
            per_page: perPage,
            total: 2,
            total_pages: 1,
          },
        });
      })
    );

    await renderAlerts();

    expect(requestedUrls[0]).toContain('per_page=50');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    // R2-L3：单页完整全集显式展示中英文明确单位（项/人/个）
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('2 项');
    expect(container.querySelector('[data-stat-key="critical"] .dwb-stat-value')?.textContent).toBe('1 项');
    expect(container.querySelector('[data-stat-key="user"] .dwb-stat-value')?.textContent).toBe('1 人');
    expect(container.querySelector('[data-stat-key="api_key"] .dwb-stat-value')?.textContent).toBe('1 个');

    // 切英文验证英文胶囊单位（alerts/users/keys）
    act(() => useAppStore.setState({ language: 'en-US' }));
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('2 alerts');
    expect(container.querySelector('[data-stat-key="user"] .dwb-stat-value')?.textContent).toBe('1 users');
    expect(container.querySelector('[data-stat-key="api_key"] .dwb-stat-value')?.textContent).toBe('1 keys');
    act(() => useAppStore.setState({ language: 'zh-CN' }));

    // 切页容量到 200（验证 50 / 200 / 500 档位）
    const pageSizeTrigger = container.querySelector<HTMLButtonElement>(
      '.pagination-page-size-select .select-dropdown-trigger'
    )!;
    act(() => pageSizeTrigger.click());
    const options = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
      .map((el) => el.textContent?.trim());
    expect(options).toEqual(['50', '200', '500']);
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.trim() === '200')!
        .click()
    );
    await flush();
    expect(requestedUrls.at(-1)).toContain('per_page=200');

    // 输入搜索草稿 + IME 回车 + Safari compositionend 同周期回车：不提交、不改变表格行数
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => {
      setInputValue(searchInput, 'alpha');
      searchInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      searchInput.dispatchEvent(new Event('compositionend', { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(window.location.search).not.toContain('has_q=1');

    // 未提交草稿不阻断严重度下拉筛选；客户端二次过滤激活时分项胶囊显式标「—」
    const severityTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="按严重级别筛选"]'
    )!;
    act(() => severityTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.includes('接近上限'))!
        .click()
    );
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelector('tbody')?.textContent).toContain('bot-key');
    expect(container.querySelector('[data-stat-key="critical"] .dwb-stat-value')?.textContent).toBe('—');

    // 结束组词保护窗后按回车提交搜索词 'alpha'（与 warning 交集 -> 无匹配态，分页钳制第 1 页且不可翻页）
    await flush(60);
    act(() => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('alpha');
    expect(container.textContent).toContain('没有符合筛选条件的额度预警');
    const navButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn'));
    expect(navButtons.every((b) => b.disabled)).toBe(true);

    // 点击重置：清空草稿、生效搜索词、私密槽与 has_q=1，保留页容量 200
    act(() => container.querySelector<HTMLButtonElement>('[data-workbench-reset="true"]')!.click());
    await flush();
    expect(searchInput.value).toBe('');
    expect(window.location.search).not.toContain('has_q=1');
    expect(window.location.search).toContain('quotaPageSize=200');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);

    // 重挂载后绝不恢复旧搜索词
    act(() => root.unmount());
    root = createRoot(container);
    await renderAlerts();
    expect(container.querySelector<HTMLInputElement>('.dwb-search-input')?.value).toBe('');
    expect(window.location.search).not.toContain('has_q=1');
  });

  it('R2-C2 & R2-H2 & T05.2: shows — for multi-page breakdown without summary, shows unavailable dash & disables pagination on error, and isolates cross-account query caches & view preferences', async () => {
    // 1. 失败态：统计胶囊全标「—」+ 禁用分页
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: false, error: 'Quota backend down' }, { status: 503 }))
    );

    await renderAlerts();
    const statValues = Array.from(container.querySelectorAll('.dwb-stat-value')).map((el) => el.textContent);
    expect(statValues).toEqual(['—', '—', '—', '—']);
    expect(container.querySelector('[data-stats-unavailable="true"]')?.textContent).toContain('预警统计不可用');
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn')).every((b) => b.disabled)
    ).toBe(true);

    // 2. 多页且无服务端 summary：总数显示 120 项，但严重超限/用户/密钥分项显式标「—」，绝不用当前页切片冒充全集
    const key201 = buildTableViewStorageKey({
      userId: 201,
      mode: 'admin',
      tableId: 'admin-quota-alerts',
    });
    localStorage.setItem(
      key201,
      JSON.stringify({ hiddenColumnKeys: ['usage'], columnOrder: [], columnWidths: {}, density: 'default' })
    );

    client.clear();
    client.setQueryData(queryKeys.me, { user: adminUser });
    client.setQueryData([...queryKeys.admin.quotaAlerts(1, 50), 'u201'], {
      items: [makeAlert(1, { label: 'acct201-secret@example.test', severity: 'critical' })],
      page: 1,
      per_page: 50,
      total: 120,
      total_pages: 3,
    });

    // 账号 302 切换时重新请求独立缓存（挂起中绝不显示账号 201 的旧数据）
    let resolveAccount302: (() => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await new Promise<void>((resolve) => {
          resolveAccount302 = resolve;
        });
        return Response.json({
          success: true,
          data: {
            items: [makeAlert(2, { label: 'acct302-only@example.test' })],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
          },
        });
      })
    );

    act(() => root.unmount());
    root = createRoot(container);
    await renderAlerts();
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('120 项');
    expect(container.querySelector('[data-stat-key="critical"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="user"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="api_key"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('thead th[data-column-key="usage"]')).toBeNull();
    expect(container.querySelector('.data-table-shell')?.getAttribute('data-density')).toBe('default');

    // 切换到账号 302：视图偏好立即切换，且请求未返回期间绝不残留账号 201 的行数据
    client.setQueryData(queryKeys.me, { user: { ...adminUser, id: 302 } });
    await flush();
    expect(container.querySelector('thead th[data-column-key="usage"]')).not.toBeNull();
    expect(container.querySelector('.data-table-shell')?.getAttribute('data-density')).toBe('compact');
    expect(container.textContent).not.toContain('acct201-secret@example.test');

    act(() => resolveAccount302?.());
    await flush();
    expect(container.textContent).toContain('acct302-only@example.test');
  });

  it('T05.2: clamps out-of-range page via replace and retains rows with refreshing badge during manual refetch', async () => {
    window.history.replaceState(null, '', '/admin/quota-alerts?quotaPage=7');
    let releaseRefetch: (() => void) | null = null;
    let fetchCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        fetchCount += 1;
        const url = new URL(String(rawUrl), 'http://localhost');
        const reqPage = Number(url.searchParams.get('page') || '1');
        if (fetchCount === 3) {
          await new Promise<void>((resolve) => {
            releaseRefetch = resolve;
          });
        }
        return Response.json({
          success: true,
          data: {
            items: [makeAlert(9, { label: 'sticky-alert@example.test', severity: 'critical' })],
            page: Math.min(reqPage, 2),
            per_page: 50,
            total: 60,
            total_pages: 2,
          },
        });
      })
    );

    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    client.setQueryData(queryKeys.me, { user: adminUser });
    await renderAlerts();
    await flush();

    // 越界页码自动纠回第 2 页
    expect(window.location.search).toContain('quotaPage=2');
    expect(container.querySelector('tbody')?.textContent).toContain('sticky-alert@example.test');

    // 手动刷新中：保留旧行并展示「刷新中」胶囊
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!;
    act(() => refreshBtn.click());
    await flush();
    expect(container.querySelector('[data-refreshing-badge="true"]')?.textContent).toContain('刷新中');
    expect(container.querySelector('tbody')?.textContent).toContain('sticky-alert@example.test');

    act(() => releaseRefetch?.());
    await flush();
  });
});
