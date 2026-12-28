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
import { fetchAdminQuotaAlerts } from '../services/adminService';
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
    // T06.2：默认页容量统一为 50 且查询键以 admin-quota-alerts 为首项并按账号作用域 u201 与完整条件隔离
    client.setQueryData(
      [...queryKeys.admin.quotaAlertsRoot, 'u201', 1, 50, '', 'all', 'all', 'severity', 'desc'],
      {
        items: [],
        page: 1,
        per_page: 50,
        total: 0,
        total_pages: 1,
      }
    );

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

    // 未提交草稿不阻断严重度下拉筛选；旧 mock 无 summary 时本地兜底过滤生效且分项胶囊显式标「—」
    const severityTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="按严重级别筛选"]'
    )!;
    act(() => severityTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.includes('接近上限'))!
        .click()
    );
    await flush();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelector('tbody')?.textContent).toContain('bot-key');
    expect(container.querySelector('[data-stat-key="critical"] .dwb-stat-value')?.textContent).toBe('—');

    // 结束组词保护窗后按回车提交搜索词 'alpha'（与 warning 交集 -> 无匹配态，分页钳制第 1 页且不可翻页）
    await flush(60);
    act(() => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();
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

    act(() => root.unmount());
    client.clear();
    client.setQueryData(queryKeys.me, { user: adminUser });
    client.setQueryData(
      [...queryKeys.admin.quotaAlertsRoot, 'u201', 1, 50, '', 'all', 'all', 'severity', 'desc'],
      {
        items: [makeAlert(1, { label: 'acct201-secret@example.test', severity: 'critical' })],
        page: 1,
        per_page: 50,
        total: 120,
        total_pages: 3,
      }
    );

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

    root = createRoot(container);
    await renderAlerts();
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('120 项');
    expect(container.querySelector('[data-stat-key="critical"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="user"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="api_key"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('thead th[data-column-key="usage"]')).toBeNull();
    expect(container.querySelector('.data-table-shell')?.getAttribute('data-density')).toBe('default');

    // 切换到账号 302：视图偏好立即切换，且请求未返回期间绝不残留账号 201 的行数据
    act(() => {
      client.setQueryData(queryKeys.me, { user: { ...adminUser, id: 302 } });
    });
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

  it('T06.2: sends severity/kind/q/sort/direction to server without any time params, trusts server order & multi-page summary (no client re-sort or page-match copy), and handles target default asc + header reverse', async () => {
    const requestedUrls: string[] = [];
    let zeroMatch = false;

    // 故意返回与客户端默认 severity/label 排序相反的顺序，验证有 summary 时前端直接呈现服务端顺序
    const serverOrderedAlerts = [
      makeAlert(11, { label: 'zeta@example.test', severity: 'warning', kind: 'api_key', owner: 'ops@example.test' }),
      makeAlert(12, { label: 'alpha@example.test', severity: 'critical', kind: 'user' }),
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        const url = new URL(String(rawUrl), 'http://localhost');
        const page = Number(url.searchParams.get('page') || '1');
        const perPage = Number(url.searchParams.get('per_page') || '50');
        if (zeroMatch) {
          return Response.json({
            success: true,
            data: {
              items: [],
              page: 1,
              per_page: perPage,
              total: 0,
              total_pages: 1,
              summary: { total: 0, critical: 0, warning: 0, user: 0, api_key: 0 },
            },
          });
        }
        return Response.json({
          success: true,
          data: {
            items: serverOrderedAlerts,
            page,
            per_page: perPage,
            total: 135,
            total_pages: Math.max(1, Math.ceil(135 / perPage)),
            summary: { total: 135, critical: 42, warning: 93, user: 80, api_key: 55 },
          },
        });
      })
    );

    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    client.setQueryData(queryKeys.me, { user: adminUser });
    await renderAlerts();

    // 严禁渲染创建时间控件，且请求参数不含时间边界
    expect(container.querySelector('[data-time-range-trigger="true"]')).toBeNull();
    const initialParams = new URL(requestedUrls[0], 'http://localhost').searchParams;
    expect(initialParams.get('sort')).toBe('severity');
    expect(initialParams.get('direction')).toBe('desc');
    expect(initialParams.get('created_from')).toBeNull();
    expect(initialParams.get('created_before')).toBeNull();

    // 多页返回 summary 时精确渲染全集分项（非 —），且严格保留服务端行序不二次重排
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('135 项');
    expect(container.querySelector('[data-stat-key="critical"] .dwb-stat-value')?.textContent).toBe('42 项');
    expect(container.querySelector('[data-stat-key="user"] .dwb-stat-value')?.textContent).toBe('80 人');
    expect(container.querySelector('[data-stat-key="api_key"] .dwb-stat-value')?.textContent).toBe('55 个');
    const rowLabels = Array.from(container.querySelectorAll('tbody tr .admin-domain-cell b')).map(
      (el) => el.textContent
    );
    expect(rowLabels).toEqual(['zeta@example.test', 'alpha@example.test']);

    // 切换 severity=critical、kind=api_key 并提交 q=ops-key：均发往服务端，且不出现旧的「本页匹配」文案
    const severityTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="按严重级别筛选"]')!;
    act(() => severityTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.trim() === '严重超限')!
        .click()
    );
    await flush();

    const kindTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="按对象类型筛选"]')!;
    act(() => kindTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.trim() === 'API 密钥')!
        .click()
    );
    await flush();

    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => setInputValue(searchInput, 'ops-key'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    const filteredParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(filteredParams.get('severity')).toBe('critical');
    expect(filteredParams.get('kind')).toBe('api_key');
    expect(filteredParams.get('q')).toBe('ops-key');
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('ops-key');
    expect(container.textContent).not.toContain('本页匹配');

    // 排序下拉选择「按名称」-> target 默认 asc（URL 省略 direction）；再点表头 target -> 反序为 desc 且 URL 显式保留 direction=desc
    const sortTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="预警排序方式"]')!;
    act(() => sortTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.trim() === '按名称')!
        .click()
    );
    await flush();
    let sortParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(sortParams.get('sort')).toBe('target');
    expect(sortParams.get('direction')).toBe('asc');
    expect(window.location.search).toContain('sort=target');
    expect(window.location.search).not.toContain('direction=');

    const targetSortBtn = container.querySelector<HTMLButtonElement>(
      'thead th[data-column-key="target"] button.data-table-sort'
    )!;
    act(() => targetSortBtn.click());
    await flush();
    sortParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(sortParams.get('sort')).toBe('target');
    expect(sortParams.get('direction')).toBe('desc');
    expect(window.location.search).toContain('sort=target');
    expect(window.location.search).toContain('direction=desc');

    // 点击新列 usage 表头 -> 按字段语义默认 desc -> 再点同列切 asc
    const usageSortBtn = container.querySelector<HTMLButtonElement>(
      'thead th[data-column-key="usage"] button.data-table-sort'
    )!;
    act(() => usageSortBtn.click());
    await flush();
    sortParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(sortParams.get('sort')).toBe('usage');
    expect(sortParams.get('direction')).toBe('desc');

    act(() => usageSortBtn.click());
    await flush();
    sortParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(sortParams.get('sort')).toBe('usage');
    expect(sortParams.get('direction')).toBe('asc');

    // 切换到 last-used（按最近活跃）-> 语义默认 desc，再点窄屏方向切换按钮切 asc
    act(() => sortTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.trim() === '按最近活跃')!
        .click()
    );
    await flush();
    sortParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(sortParams.get('sort')).toBe('last-used');
    expect(sortParams.get('direction')).toBe('desc');

    const dirToggleBtn = container.querySelector<HTMLButtonElement>('[data-sort-direction-toggle="true"]')!;
    act(() => dirToggleBtn.click());
    await flush();
    sortParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(sortParams.get('sort')).toBe('last-used');
    expect(sortParams.get('direction')).toBe('asc');
    expect(dirToggleBtn.getAttribute('data-direction')).toBe('asc');

    // 服务端零匹配时胶囊真实展示 0（含中英文明确单位）且禁用翻页，绝不显示「本页匹配」
    zeroMatch = true;
    act(() => setInputValue(searchInput, 'no-such-alert'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('0 项');
    expect(container.querySelector('[data-stat-key="critical"] .dwb-stat-value')?.textContent).toBe('0 项');
    expect(container.querySelector('[data-stat-key="user"] .dwb-stat-value')?.textContent).toBe('0 人');
    expect(container.querySelector('[data-stat-key="api_key"] .dwb-stat-value')?.textContent).toBe('0 个');
    expect(container.textContent).not.toContain('本页匹配');
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('.pagination-btn')).every((b) => b.disabled)
    ).toBe(true);

    act(() => useAppStore.setState({ language: 'en-US' }));
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('0 alerts');
    expect(container.querySelector('[data-stat-key="user"] .dwb-stat-value')?.textContent).toBe('0 users');
    expect(container.querySelector('[data-stat-key="api_key"] .dwb-stat-value')?.textContent).toBe('0 keys');

    // 所有已发请求均严格禁止携带时间参数
    for (const rawUrl of requestedUrls) {
      expect(rawUrl).not.toContain('created_from');
      expect(rawUrl).not.toContain('created_before');
    }
  });

  it('T06.2: manual refresh preserves all active filters, search, sort, page, and pageSize without submitting unsubmitted draft', async () => {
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
            items: [makeAlert(31, { label: 'alice@example.test', severity: 'warning', kind: 'user' })],
            page,
            per_page: perPage,
            total: 420,
            total_pages: Math.max(1, Math.ceil(420 / perPage)),
            summary: { total: 420, critical: 0, warning: 420, user: 420, api_key: 0 },
          },
        });
      })
    );

    window.history.replaceState(
      null,
      '',
      '/admin/quota-alerts?quotaPage=2&quotaPageSize=200&severity=warning&kind=user&sort=target&direction=asc'
    );
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    client.setQueryData(queryKeys.me, { user: adminUser });
    await renderAlerts();

    // 提交搜索词并翻到第 2 页
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    act(() => setInputValue(searchInput, 'alice'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();

    const nextPageBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')!;
    act(() => nextPageBtn.click());
    await flush();

    const beforeRefreshUrl = requestedUrls.at(-1)!;
    const beforeParams = new URL(beforeRefreshUrl, 'http://localhost').searchParams;
    expect(beforeParams.get('page')).toBe('2');
    expect(beforeParams.get('per_page')).toBe('200');
    expect(beforeParams.get('severity')).toBe('warning');
    expect(beforeParams.get('kind')).toBe('user');
    expect(beforeParams.get('q')).toBe('alice');
    expect(beforeParams.get('sort')).toBe('target');
    expect(beforeParams.get('direction')).toBe('asc');

    // 修改草稿但不提交 -> 点击手动刷新 -> 必须以完全相同的查询串重拉，不提交草稿
    act(() => setInputValue(searchInput, 'draft-not-submitted'));
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!;
    act(() => refreshBtn.click());
    await flush();

    expect(requestedUrls.at(-1)).toBe(beforeRefreshUrl);
    expect(requestedUrls.at(-1)).not.toContain('draft-not-submitted');
    expect(searchInput.value).toBe('draft-not-submitted');

    // 在第 2 页切换筛选条件与方向按钮时均重置回第 1 页
    const kindTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="按对象类型筛选"]')!;
    act(() => kindTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((el) => el.textContent?.trim() === 'API 密钥')!
        .click()
    );
    await flush();
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('page')).toBe('1');
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('kind')).toBe('api_key');

    // 翻回第 2 页后点方向切换按钮 -> 重置回第 1 页且 target 降序显式写入 URL
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')!.click());
    await flush();
    expect(new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams.get('page')).toBe('2');

    act(() => container.querySelector<HTMLButtonElement>('[data-sort-direction-toggle="true"]')!.click());
    await flush();
    const afterToggleParams = new URL(requestedUrls.at(-1)!, 'http://localhost').searchParams;
    expect(afterToggleParams.get('page')).toBe('1');
    expect(afterToggleParams.get('sort')).toBe('target');
    expect(afterToggleParams.get('direction')).toBe('desc');
    expect(window.location.search).toContain('sort=target');
    expect(window.location.search).toContain('direction=desc');
  });

  it('T06.2: resolves direct /admin/quota-alerts?sort=target to direction=asc and falls back to loadFailed copy (never empty copy) on blank error', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        return Response.json({
          success: true,
          data: {
            items: [makeAlert(41, { label: 'a-first@example.test' })],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: { total: 1, critical: 0, warning: 1, user: 1, api_key: 0 },
          },
        });
      })
    );

    window.history.replaceState(null, '', '/admin/quota-alerts?sort=target');
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    client.setQueryData(queryKeys.me, { user: adminUser });
    await renderAlerts();

    const params = new URL(requestedUrls[0], 'http://localhost').searchParams;
    expect(params.get('sort')).toBe('target');
    expect(params.get('direction')).toBe('asc');
    expect(container.querySelector<HTMLInputElement>('.dwb-search-input')?.maxLength).toBe(200);
    expect(container.querySelector<HTMLInputElement>('.dwb-search-input')?.placeholder).toContain('原因码');

    // 模拟无文本消息的错误对象：错误态必须回退展示「加载失败」，绝不显示「暂无额度预警」空态文案
    act(() => root.unmount());
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('');
      })
    );
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    client.setQueryData(queryKeys.me, { user: adminUser });
    root = createRoot(container);
    await renderAlerts();

    expect(container.querySelector('.data-table-query-state')?.textContent).toContain(zhCN.common.loadFailed);
    expect(container.querySelector('.data-table-query-state')?.textContent).not.toContain(
      zhCN.admin.quotaAlerts.empty
    );
  });

  it('keeps fetchAdminQuotaAlerts(page, perPage) backward compatible while forwarding optional T06.2 query options', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        return Response.json({
          success: true,
          data: { items: [], page: 1, per_page: 8, total: 0, total_pages: 1 },
        });
      })
    );

    await fetchAdminQuotaAlerts(1, 8);
    expect(requestedUrls[0]).toBe('/api/admin/quota-alerts?page=1&per_page=8');

    await fetchAdminQuotaAlerts(2, 200, {
      q: '  alice  ',
      severity: 'critical',
      kind: 'api_key',
      sort: 'target',
      direction: 'asc',
    });
    const params = new URL(requestedUrls[1], 'http://localhost').searchParams;
    expect(params.get('page')).toBe('2');
    expect(params.get('per_page')).toBe('200');
    expect(params.get('q')).toBe('alice');
    expect(params.get('severity')).toBe('critical');
    expect(params.get('kind')).toBe('api_key');
    expect(params.get('sort')).toBe('target');
    expect(params.get('direction')).toBe('asc');
    expect(params.get('created_from')).toBeNull();
    expect(params.get('created_before')).toBeNull();
  });
});
