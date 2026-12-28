import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTableUrlState, type UseTableUrlStateResult } from './useTableUrlState';
import {
  clearPrivateSearchSlotsForUser,
  setSearchPrivacyUserId,
} from '../lib/searchPrivacy';

type DemoFilters = {
  status: 'all' | 'active' | 'disabled';
};

describe('useTableUrlState Q7 search privacy & history recovery', () => {
  let root: Root;
  let container: HTMLDivElement;
  let latest: UseTableUrlStateResult<DemoFilters>;

  function Harness({ searchParam = 'search' }: { searchParam?: string }) {
    latest = useTableUrlState<DemoFilters>({
      defaultPageSize: 20,
      defaultFilters: { status: 'all' },
      searchParam,
      filterOptions: { status: ['all', 'active', 'disabled'] as const },
      pageSizeOptions: [10, 20, 50],
    });
    return (
      <div>
        <span data-testid="search">{latest.search}</span>
        <span data-testid="status">{latest.filters.status}</span>
        <span data-testid="page">{latest.page}</span>
        <span data-testid="missing">{String(latest.missingSearchKeyword)}</span>
        <span data-testid="degraded">{String(latest.queryScopeDegraded)}</span>
        <span data-testid="paused">{String(latest.scopeActionsPaused)}</span>
        <button type="button" data-testid="bulk-action" disabled={latest.scopeActionsPaused}>
          Batch
        </button>
      </div>
    );
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(101);
    window.history.replaceState(null, '', '/admin/users');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    sessionStorage.clear();
    setSearchPrivacyUserId(null);
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps free-text search keywords out of URL, writes has_q=1 only, and restores across remount/refresh', () => {
    act(() => root.render(<Harness />));

    act(() => {
      latest.setFilter('status', 'active');
    });
    act(() => {
      latest.setSearch('sensitive@secret.test');
    });

    expect(window.location.pathname).toBe('/admin/users');
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).toContain('status=active');
    expect(window.location.search).not.toContain('sensitive');
    expect(window.location.search).not.toContain('search=');
    expect(window.location.hash).toBe('');
    expect(latest.search).toBe('sensitive@secret.test');
    expect(latest.missingSearchKeyword).toBe(false);
    expect(latest.scopeActionsPaused).toBe(false);

    // 模拟同标签页同历史项刷新重挂载：恢复私密搜索词与筛选条件
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(<Harness />));

    expect(latest.search).toBe('sensitive@secret.test');
    expect(latest.filters.status).toBe('active');
    expect(latest.missingSearchKeyword).toBe(false);
    expect(latest.scopeActionsPaused).toBe(false);
  });

  it('restores distinct search keywords per history entry across Back and Forward traversal', async () => {
    act(() => root.render(<Harness />));

    act(() => latest.setSearch('first-keyword', 'push'));
    expect(latest.search).toBe('first-keyword');
    expect(window.location.search).not.toContain('first-keyword');

    act(() => latest.setSearch('second-keyword', 'push'));
    expect(latest.search).toBe('second-keyword');
    expect(window.location.search).not.toContain('second-keyword');

    await act(async () => {
      await new Promise<void>((resolve) => {
        window.addEventListener('popstate', () => resolve(), { once: true });
        window.history.back();
      });
    });
    expect(latest.search).toBe('first-keyword');
    expect(latest.missingSearchKeyword).toBe(false);

    await act(async () => {
      await new Promise<void>((resolve) => {
        window.addEventListener('popstate', () => resolve(), { once: true });
        window.history.forward();
      });
    });
    expect(latest.search).toBe('second-keyword');
    expect(latest.missingSearchKeyword).toBe(false);
  });

  it('exposes missingSearchKeyword and pauses scope actions when a copied has_q=1 URL opens without local slot or after switching account', () => {
    // 场景 1：复制到新标签页（无对应 sessionStorage 与 history entryKey）
    window.history.replaceState(null, '', '/admin/users?status=disabled&has_q=1');
    act(() => root.render(<Harness />));

    expect(latest.search).toBe('');
    expect(latest.filters.status).toBe('disabled');
    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-testid="bulk-action"]')?.disabled).toBe(true);

    // 用户补全搜索词后立即解除缺失态与暂停
    act(() => latest.setSearch('alice'));
    expect(latest.search).toBe('alice');
    expect(latest.missingSearchKeyword).toBe(false);
    expect(latest.scopeActionsPaused).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('[data-testid="bulk-action"]')?.disabled).toBe(false);

    // 场景 2：换号（101 -> 202），账号 101 的私密搜索词被清理且不可恢复，必须触发缺词提醒并暂停范围动作
    act(() => setSearchPrivacyUserId(202));
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(<Harness />));

    expect(latest.search).toBe('');
    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    // 用户明确确认放宽范围后，移除 URL 中的 has_q=1 并解除范围动作暂停
    act(() => latest.confirmBroadenedScope());
    expect(window.location.search).not.toContain('has_q=1');
    expect(latest.missingSearchKeyword).toBe(false);
    expect(latest.scopeActionsPaused).toBe(false);
  });

  it('absorbs legacy plaintext search params into private storage and immediately strips them from URL', () => {
    window.history.replaceState(null, '', '/admin/domains/health?domainSearch=mail.example.com&status=active');
    act(() => root.render(<Harness searchParam="domainSearch" />));

    expect(latest.search).toBe('mail.example.com');
    expect(latest.filters.status).toBe('active');
    expect(latest.missingSearchKeyword).toBe(false);
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('domainSearch=');
    expect(window.location.search).not.toContain('mail.example.com');
  });

  it('flags queryScopeDegraded and pauses scope actions when URL contains invalid filter or unsupported pageSize', () => {
    window.history.replaceState(null, '', '/admin/users?status=bogus&pageSize=999');
    act(() => root.render(<Harness />));

    expect(latest.filters.status).toBe('all');
    expect(latest.pageSize).toBe(20);
    expect(latest.queryScopeDegraded).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    act(() => latest.confirmBroadenedScope());
    expect(latest.queryScopeDegraded).toBe(false);
    expect(latest.scopeActionsPaused).toBe(false);
    expect(window.location.search).not.toContain('status=bogus');
    expect(window.location.search).not.toContain('pageSize=999');
  });

  it('T02-H1: preserves has_q=1 and scopeActionsPaused across pagination, pageSize, filter changes, and empty setSearch', () => {
    window.history.replaceState(null, '', '/admin/users?has_q=1');
    act(() => root.render(<Harness />));

    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    // 翻页不得抹掉 has_q=1 或解除暂停
    act(() => latest.setPage(2));
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).toContain('page=2');
    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    // 调整每页条数不得抹掉 has_q=1 或解除暂停
    act(() => latest.setPageSize(50));
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).toContain('pageSize=50');
    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    // 切换下拉筛选不得抹掉 has_q=1 或解除暂停
    act(() => latest.setFilter('status', 'active'));
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).toContain('status=active');
    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    // 批量设筛选或空关键词搜索均不得解除缺词暂停
    act(() => latest.setFilters({ status: 'disabled' }));
    expect(window.location.search).toContain('has_q=1');
    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    act(() => latest.setSearch(''));
    expect(window.location.search).toContain('has_q=1');
    expect(latest.missingSearchKeyword).toBe(true);
    expect(latest.scopeActionsPaused).toBe(true);

    // 仅重输非空关键词才解除缺词态
    act(() => latest.setSearch('alice'));
    expect(latest.search).toBe('alice');
    expect(latest.missingSearchKeyword).toBe(false);
    expect(latest.scopeActionsPaused).toBe(false);
  });

  it('T02-H1: preserves invalid filter/pageSize across unrelated pagination and filters until explicitly repaired or confirmed', () => {
    type MultiFilters = { status: 'all' | 'active' | 'disabled'; mode: 'all' | 'public' | 'private' };
    let multiLatest!: UseTableUrlStateResult<MultiFilters>;
    function MultiHarness() {
      multiLatest = useTableUrlState<MultiFilters>({
        defaultPageSize: 20,
        defaultFilters: { status: 'all', mode: 'all' },
        filterOptions: {
          status: ['all', 'active', 'disabled'] as const,
          mode: ['all', 'public', 'private'] as const,
        },
        pageSizeOptions: [10, 20, 50],
      });
      return null;
    }

    window.history.replaceState(null, '', '/admin/users?status=bogus&pageSize=999&has_q=1');
    act(() => root.render(<MultiHarness />));

    expect(multiLatest.missingSearchKeyword).toBe(true);
    expect(multiLatest.queryScopeDegraded).toBe(true);
    expect(multiLatest.scopeActionsPaused).toBe(true);

    // 翻页保留非法 status、非法 pageSize 与 has_q=1
    act(() => multiLatest.setPage(3));
    expect(window.location.search).toContain('page=3');
    expect(window.location.search).toContain('status=bogus');
    expect(window.location.search).toContain('pageSize=999');
    expect(window.location.search).toContain('has_q=1');
    expect(multiLatest.queryScopeDegraded).toBe(true);
    expect(multiLatest.scopeActionsPaused).toBe(true);

    // 修改无关筛选键 mode 仍保留 status=bogus 与 pageSize=999
    act(() => multiLatest.setFilter('mode', 'public'));
    expect(window.location.search).toContain('mode=public');
    expect(window.location.search).toContain('status=bogus');
    expect(window.location.search).toContain('pageSize=999');
    expect(multiLatest.queryScopeDegraded).toBe(true);
    expect(multiLatest.scopeActionsPaused).toBe(true);

    // 仅重输搜索词只解除缺词态，因降级态仍在故 scopeActionsPaused 仍为 true
    act(() => multiLatest.setSearch('alice'));
    expect(multiLatest.missingSearchKeyword).toBe(false);
    expect(multiLatest.queryScopeDegraded).toBe(true);
    expect(multiLatest.scopeActionsPaused).toBe(true);

    // 显式修复 pageSize 后，status=bogus 仍使降级态保持
    act(() => multiLatest.setPageSize(50));
    expect(window.location.search).toContain('pageSize=50');
    expect(window.location.search).not.toContain('pageSize=999');
    expect(window.location.search).toContain('status=bogus');
    expect(multiLatest.queryScopeDegraded).toBe(true);
    expect(multiLatest.scopeActionsPaused).toBe(true);

    // 显式修复 status 后降级态解除且保留刚输入的有效搜索词
    act(() => multiLatest.setFilter('status', 'active'));
    expect(window.location.search).toContain('status=active');
    expect(window.location.search).not.toContain('status=bogus');
    expect(multiLatest.queryScopeDegraded).toBe(false);
    expect(multiLatest.scopeActionsPaused).toBe(false);
    expect(multiLatest.search).toBe('alice');
  });

  it('T05.1/T05.2: supports sort, second-precision timeRange, clampPage, and resetAll keeping pageSize without ever restoring old search keyword', () => {
    let workbench!: UseTableUrlStateResult<DemoFilters>;
    function WorkbenchHarness() {
      workbench = useTableUrlState<DemoFilters>({
        defaultPageSize: 50,
        pageSizeOptions: [50, 200, 500],
        searchParam: 'q',
        defaultFilters: { status: 'all' },
        filterOptions: { status: ['all', 'active', 'disabled'] as const },
        sortParam: 'sort',
        directionParam: 'direction',
        defaultSort: 'created_at',
        defaultDirection: 'desc',
        sortOptions: ['created_at', 'amount'] as const,
        createdFromParam: 'created_from',
        createdBeforeParam: 'created_before',
      });
      return null;
    }

    window.history.replaceState(null, '', '/admin/orders');
    act(() => root.render(<WorkbenchHarness />));

    act(() => workbench.setPageSize(200));
    act(() => workbench.setFilter('status', 'active'));
    act(() => workbench.setSearch('secret-order-47'));
    act(() =>
      workbench.setTimeRange({
        createdFrom: '2026-05-01T00:00:00.000Z',
        createdBefore: '2026-05-02T00:00:00.000Z',
      })
    );
    act(() => workbench.setSort('amount', 'asc'));
    act(() => workbench.setPage(4));

    expect(workbench.page).toBe(4);
    expect(workbench.pageSize).toBe(200);
    expect(workbench.search).toBe('secret-order-47');
    expect(workbench.filters.status).toBe('active');
    expect(workbench.sort).toBe('amount');
    expect(workbench.direction).toBe('asc');
    expect(workbench.timeRange).toEqual({
      createdFrom: '2026-05-01T00:00:00.000Z',
      createdBefore: '2026-05-02T00:00:00.000Z',
    });
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('secret-order-47');

    // 越界纠页：回最后有效页 2，使用 replace 不增历史栈
    const historyLenBefore = window.history.length;
    act(() => workbench.clampPage(2));
    expect(workbench.page).toBe(2);
    expect(window.history.length).toBe(historyLenBefore);

    // 切页容量回第 1 页并保留生效筛选、搜索、排序与时间范围
    act(() => workbench.setPageSize(500));
    expect(workbench.page).toBe(1);
    expect(workbench.pageSize).toBe(500);
    expect(workbench.search).toBe('secret-order-47');
    expect(workbench.filters.status).toBe('active');
    expect(workbench.sort).toBe('amount');
    expect(workbench.timeRange).not.toBeNull();

    // T05.1：resetAll 一键清空搜索词、私密槽、has_q=1、筛选、时间，回第 1 页并保留 pageSize=500
    act(() => workbench.setPage(3));
    act(() => workbench.resetAll({ keepPageSize: true }));

    expect(workbench.page).toBe(1);
    expect(workbench.pageSize).toBe(500);
    expect(workbench.search).toBe('');
    expect(workbench.filters.status).toBe('all');
    expect(workbench.createdFrom).toBe('');
    expect(workbench.createdBefore).toBe('');
    expect(workbench.timeRange).toBeNull();
    expect(window.location.search).not.toContain('has_q=1');
    expect(window.location.search).not.toContain('status=');
    expect(window.location.search).not.toContain('created_from=');
    expect(window.location.search).toContain('pageSize=500');

    // 重置后模拟页面刷新重挂载与翻页：绝不恢复旧搜索词
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(<WorkbenchHarness />));
    expect(workbench.search).toBe('');
    expect(workbench.missingSearchKeyword).toBe(false);
    expect(workbench.pageSize).toBe(500);

    act(() => workbench.setPage(2));
    expect(workbench.search).toBe('');
    expect(window.location.search).not.toContain('has_q=1');
  });

  it('T05.2: flags queryScopeDegraded when URL contains malformed time range or invalid sort key', () => {
    let workbench!: UseTableUrlStateResult<DemoFilters>;
    function WorkbenchHarness() {
      workbench = useTableUrlState<DemoFilters>({
        defaultPageSize: 50,
        pageSizeOptions: [50, 200, 500],
        defaultFilters: { status: 'all' },
        sortParam: 'sort',
        directionParam: 'direction',
        defaultSort: 'created_at',
        defaultDirection: 'desc',
        sortOptions: ['created_at', 'amount'] as const,
        createdFromParam: 'created_from',
        createdBeforeParam: 'created_before',
      });
      return null;
    }

    window.history.replaceState(
      null,
      '',
      '/admin/orders?sort=hacked&created_from=2026-05-05T00:00:00Z&created_before=2026-05-01T00:00:00Z'
    );
    act(() => root.render(<WorkbenchHarness />));

    expect(workbench.sort).toBe('created_at');
    expect(workbench.timeRange).toBeNull();
    expect(workbench.queryScopeDegraded).toBe(true);
    expect(workbench.scopeActionsPaused).toBe(true);

    act(() => workbench.resetAll({ keepPageSize: true }));
    expect(workbench.queryScopeDegraded).toBe(false);
    expect(workbench.scopeActionsPaused).toBe(false);
  });

  it('R1-M3 & R1-H2: preserves invalid direction when setSort omits direction, and degrades on non-RFC3339 URL time params', () => {
    let workbench!: UseTableUrlStateResult<DemoFilters>;
    function WorkbenchHarness() {
      workbench = useTableUrlState<DemoFilters>({
        defaultPageSize: 50,
        pageSizeOptions: [50, 200, 500],
        defaultFilters: { status: 'all' },
        sortParam: 'sort',
        directionParam: 'direction',
        defaultSort: 'created_at',
        defaultDirection: 'desc',
        sortOptions: ['created_at', 'amount'] as const,
        createdFromParam: 'created_from',
        createdBeforeParam: 'created_before',
      });
      return null;
    }

    // URL 含非法 direction=sideways 与非 RFC 3339 时间参数
    window.history.replaceState(
      null,
      '',
      '/admin/orders?direction=sideways&created_from=1&created_before=2'
    );
    act(() => root.render(<WorkbenchHarness />));

    expect(workbench.timeRange).toBeNull();
    expect(workbench.queryScopeDegraded).toBe(true);
    expect(workbench.scopeActionsPaused).toBe(true);

    // 仅调用 setSort('amount') 省略 direction：不得静默清除未确认的 direction=sideways
    act(() => workbench.setSort('amount'));
    expect(window.location.search).toContain('sort=amount');
    expect(window.location.search).toContain('direction=sideways');
    expect(workbench.queryScopeDegraded).toBe(true);

    // 显式修复合法 direction 与合法 RFC3339 时间范围后才解除降级态
    act(() => workbench.setSort('amount', 'asc'));
    expect(window.location.search).toContain('direction=asc');
    expect(workbench.queryScopeDegraded).toBe(true); // 非法时间仍在

    act(() =>
      workbench.setTimeRange({
        createdFrom: '2026-05-01T00:00:00.000Z',
        createdBefore: '2026-05-02T00:00:00.000Z',
      })
    );
    expect(workbench.queryScopeDegraded).toBe(false);
    expect(workbench.scopeActionsPaused).toBe(false);
  });

  it('T06: resolves missing URL direction and omits default direction per sort key via defaultDirectionForSort', () => {
    const defaultDirForSort = (sortKey: string): 'asc' | 'desc' =>
      sortKey === 'target' ? 'asc' : 'desc';

    let workbench!: UseTableUrlStateResult<DemoFilters>;
    function SortHarness() {
      workbench = useTableUrlState<DemoFilters>({
        defaultPageSize: 50,
        pageSizeOptions: [50, 200, 500],
        defaultFilters: { status: 'all' },
        sortParam: 'sort',
        directionParam: 'direction',
        defaultSort: 'severity',
        defaultDirection: 'desc',
        defaultDirectionForSort: defaultDirForSort,
        sortOptions: ['severity', 'usage', 'last-used', 'target'] as const,
      });
      return null;
    }

    // 1. 直达 ?sort=target（省略 direction）-> 解析为 direction=asc
    window.history.replaceState(null, '', '/admin/quota-alerts?sort=target');
    act(() => root.render(<SortHarness />));
    expect(workbench.sort).toBe('target');
    expect(workbench.direction).toBe('asc');

    // 2. 切换 target 为降序 -> 显式保留 ?sort=target&direction=desc（绝不按全局 defaultDirection='desc' 误删）
    act(() => workbench.setSort('target', 'desc'));
    expect(workbench.sort).toBe('target');
    expect(workbench.direction).toBe('desc');
    expect(window.location.search).toContain('sort=target');
    expect(window.location.search).toContain('direction=desc');

    // 3. 切回 target 升序 -> 省略默认方向 direction，仅留 ?sort=target
    act(() => workbench.setSort('target', 'asc'));
    expect(workbench.direction).toBe('asc');
    expect(window.location.search).toContain('sort=target');
    expect(window.location.search).not.toContain('direction=');

    // 4. 切换回默认列 severity 降序 -> sort 与 direction 均省略；切升序则显式保留 direction=asc
    act(() => workbench.setSort('severity', 'desc'));
    expect(window.location.search).not.toContain('sort=');
    expect(window.location.search).not.toContain('direction=');

    act(() => workbench.setSort('severity', 'asc'));
    expect(window.location.search).not.toContain('sort=');
    expect(window.location.search).toContain('direction=asc');

    // 5. 降级态 URL 含 ?sort=target&direction=desc&has_q=1：确认放宽范围后保留 direction=desc
    act(() => root.unmount());
    root = createRoot(container);
    window.history.replaceState(null, '', '/admin/quota-alerts?sort=target&direction=desc&has_q=1');
    act(() => root.render(<SortHarness />));
    expect(workbench.missingSearchKeyword).toBe(true);
    expect(workbench.direction).toBe('desc');

    act(() => workbench.confirmBroadenedScope());
    expect(window.location.search).toContain('sort=target');
    expect(window.location.search).toContain('direction=desc');
    expect(window.location.search).not.toContain('has_q=');

    // 6. resetAll({ resetSort: true }) 恢复默认列及其默认方向
    act(() => workbench.resetAll({ keepPageSize: true, resetSort: true }));
    expect(workbench.sort).toBe('severity');
    expect(workbench.direction).toBe('desc');
    expect(window.location.search).not.toContain('sort=');
    expect(window.location.search).not.toContain('direction=');
  });
});
