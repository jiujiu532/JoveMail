import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { useAppStore } from '../../../store';
import { AdminPlansPage } from './AdminPlansPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }
}));

const ok = (data: unknown) => Response.json({ success: true, data });

function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const PLAN_PRO_V3 = {
  id: 11,
  version: 3,
  code: 'pro',
  name: 'Pro Live',
  tagline: 'Live tagline',
  sort_order: 2,
  is_active: true,
  featured: true,
  listed: true,
  price_monthly_cents: 1990,
  price_quarterly_cents: 5400,
  price_yearly_cents: 19900,
  duration_days: 30,
  tier: 2,
  domain_free_monthly: 5,
  rental_discount_bps: 1500,
  quota_json: '{"mailboxes_total":100,"api_call_daily":500}',
  created_at: '2026-04-10T08:00:00Z'
};

const PLAN_FREE_V1 = {
  id: 1,
  version: 1,
  code: 'free',
  name: 'Free Starter',
  tagline: 'Try it out',
  sort_order: 0,
  is_active: false,
  featured: false,
  listed: false,
  price_monthly_cents: 0,
  price_quarterly_cents: 0,
  price_yearly_cents: 0,
  duration_days: 0,
  tier: 0,
  domain_free_monthly: 0,
  rental_discount_bps: 0,
  quota_json: '{"mailboxes_total":5}',
  created_at: '2026-01-05T08:00:00Z'
};

const PLAN_HISTORY_ITEMS = [
  {
    version: 3,
    schema_version: 1,
    actor_id: 1,
    actor_email: 'root@example.test',
    saved_at: '2026-05-02T10:00:00Z',
    change_count: 1,
    changes: [{ field: 'price_monthly_cents', before: 1200, after: 1990 }]
  },
  {
    version: 1,
    schema_version: 1,
    actor_id: 1,
    actor_email: 'root@example.test',
    saved_at: '2026-04-10T08:00:00Z',
    change_count: 0,
    changes: []
  }
];

const PLAN_HISTORY_V1_DETAIL = {
  version: 1,
  schema_version: 1,
  actor_id: 1,
  actor_email: 'root@example.test',
  saved_at: '2026-04-10T08:00:00Z',
  previous_version: null,
  snapshot: {
    code: 'pro',
    name: 'Pro Vintage',
    tagline: 'Original v1 tagline',
    sort_order: 1,
    is_active: true,
    featured: false,
    listed: true,
    price_monthly_cents: 1200,
    price_quarterly_cents: 3200,
    price_yearly_cents: 12000,
    duration_days: 30,
    tier: 2,
    domain_free_monthly: 2,
    rental_discount_bps: 1000,
    quota_json: '{"mailboxes_total":50,"api_call_daily":200}'
  },
  changes: []
};

describe('AdminPlansPage (T10 A14)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState(null, '', '/admin/billing/plans');
    sessionStorage.clear();
    localStorage.clear();
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    });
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

  it('renders T05 workbench toolbar with manual search, time range picker, stats pills, and 50/200/500 pagination', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/api/admin/plans') return ok({ plans: [PLAN_PRO_V3, PLAN_FREE_V1] });
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminPlansPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // T05 工具栏与时间筛选器
    expect(container.querySelector('[data-workbench-toolbar="true"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="按套餐创建时间筛选"]')).toBeTruthy();

    // 统计胶囊
    expect(container.querySelector('[data-stat-key="total"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-stat-key="active"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-stat-key="listed"]')?.textContent).toContain('1');

    // 标准分页档位默认 50，展开包含 50 / 200 / 500
    const pageSizeSelect = container.querySelector<HTMLButtonElement>(
      '.pagination-page-size-select [role="combobox"]'
    )!;
    expect(pageSizeSelect.textContent?.trim()).toBe('50');
    await act(async () => pageSizeSelect.click());
    await settle();
    const options = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
      el.textContent?.trim()
    );
    expect(options).toEqual(['50', '200', '500']);
    // 关闭下拉菜单
    await act(async () => pageSizeSelect.click());

    // 手动提交搜索：输入时不立即过滤，点击搜索按钮后生效
    const searchInput = container.querySelector<HTMLInputElement>('input.dwb-search-input')!;
    setInput(searchInput, 'VintageKeywordMissing');
    expect(container.textContent).toContain('Pro Live');
    expect(container.textContent).toContain('Free Starter');

    setInput(searchInput, 'Pro Live');
    const searchSubmit = container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!;
    await act(async () => searchSubmit.click());
    await settle();
    expect(container.textContent).toContain('Pro Live');
    expect(container.textContent).not.toContain('Free Starter');

    // 点击动态重置恢复全部行
    const resetBtn = container.querySelector<HTMLButtonElement>('[data-workbench-reset="true"]')!;
    await act(async () => resetBtn.click());
    await settle();
    expect(container.textContent).toContain('Pro Live');
    expect(container.textContent).toContain('Free Starter');
  });

  it('opens per-plan history drawer, loads historical snapshot into draft without publishing, and saves with expected_version + restored_from_version', async () => {
    const patches: Array<Record<string, unknown>> = [];
    let historyFetchCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/plans' && (!init.method || init.method === 'GET')) {
          return ok({ plans: [PLAN_PRO_V3] });
        }
        if (path === '/api/admin/plans/11/history') {
          historyFetchCount += 1;
          return ok({ items: PLAN_HISTORY_ITEMS });
        }
        if (path === '/api/admin/plans/11/history/3') {
          return ok({
            ...PLAN_HISTORY_V1_DETAIL,
            version: 3,
            previous_version: 1,
            snapshot: { ...PLAN_HISTORY_V1_DETAIL.snapshot, name: PLAN_PRO_V3.name, price_monthly_cents: 1990 },
            changes: [{ field: 'price_monthly_cents', before: 1200, after: 1990 }]
          });
        }
        if (path === '/api/admin/plans/11/history/1') {
          return ok(PLAN_HISTORY_V1_DETAIL);
        }
        if (path === '/api/admin/plans/11' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          return ok({
            ...PLAN_PRO_V3,
            name: String(body.name),
            price_monthly_cents: Number(body.price_monthly_cents),
            version: 4
          });
        }
        return ok({});
      })
    );

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminPlansPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 验证历史 queryKey 以 'admin-plans' 开头（匹配 plans 管理员权限）
    expect(queryKeys.admin.planHistoryRoot(11)[0]).toBe('admin-plans');

    // 从行操作打开版本历史抽屉
    const historyBtn = container.querySelector<HTMLButtonElement>('[aria-label="版本历史 Pro Live"]')!;
    await act(async () => historyBtn.click());
    await settle();

    expect(historyFetchCount).toBe(1);
    const drawerHeader = document.querySelector('[data-history-scope="plan"]');
    expect(drawerHeader).toBeTruthy();

    // 切换到历史版本 v1
    const v1Option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (btn) => btn.textContent?.includes('v1')
    )!;
    await act(async () => v1Option.click());
    await settle();

    // 点击「载入到草稿」-> 不得直接发 PATCH，自动打开编辑弹窗并呈现恢复来源提示条
    const loadDraftBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('载入到草稿')
    )!;
    await act(async () => loadDraftBtn.click());
    await settle();

    expect(patches).toHaveLength(0);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('[data-restored-from-version="1"]')).toBeTruthy();
    expect(dialog.querySelector('[data-testid="plan-edit-version"]')?.textContent).toBe('v3');
    const nameInput = dialog.querySelectorAll<HTMLInputElement>('input.input')[1]!;
    expect(nameInput.value).toBe('Pro Vintage');

    // 手动提交保存 -> 携带 expected_version=3 与 restored_from_version=1
    const submitBtn = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submitBtn.click());
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      expected_version: 3,
      restored_from_version: 1,
      name: 'Pro Vintage',
      price_monthly_cents: 1200
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(queryKeys.admin.plansRoot);
    expect(invalidatedKeys).toContainEqual(queryKeys.plans);
    expect(invalidatedKeys).toContainEqual(queryKeys.admin.planHistoryRoot(11));
  });

  it('requires ConfirmModal before overwriting a dirty edit draft with history and before discarding on close', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (path === '/api/admin/plans') return ok({ plans: [PLAN_PRO_V3] });
        if (path === '/api/admin/plans/11/history') return ok({ items: PLAN_HISTORY_ITEMS });
        if (path === '/api/admin/plans/11/history/3') {
          return ok({ ...PLAN_HISTORY_V1_DETAIL, version: 3, snapshot: { ...PLAN_HISTORY_V1_DETAIL.snapshot, name: PLAN_PRO_V3.name } });
        }
        if (path === '/api/admin/plans/11/history/1') return ok(PLAN_HISTORY_V1_DETAIL);
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminPlansPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 打开编辑弹窗并修改名称制造脏草稿
    const editBtn = container.querySelector<HTMLButtonElement>('[aria-label="编辑 Pro Live"]')!;
    await act(async () => editBtn.click());
    await settle();

    const editDialog = document.querySelector('[role="dialog"]')!;
    const nameInput = editDialog.querySelectorAll<HTMLInputElement>('input.input')[1]!;
    setInput(nameInput, 'Unsaved Local Title');

    // 点击编辑弹窗内的「版本历史」按钮
    const innerHistoryBtn = Array.from(editDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('版本历史')
    )!;
    await act(async () => innerHistoryBtn.click());
    await settle();

    const v1Option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (btn) => btn.textContent?.includes('v1')
    )!;
    await act(async () => v1Option.click());
    await settle();

    // 点击载入到草稿 -> 因为表单已脏，必须先弹 ConfirmModal
    const loadDraftBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('载入到草稿')
    )!;
    await act(async () => loadDraftBtn.click());
    await settle();

    expect(document.body.textContent).toContain('覆盖当前未保存草稿');
    const confirmLoadBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '确认载入草稿'
    )!;
    await act(async () => confirmLoadBtn.click());
    await settle();
    expect(nameInput.value).toBe('Pro Vintage');

    // 点击关闭/取消 -> 因为草稿仍为脏态，触发关闭确认弹窗
    const cancelBtn = Array.from(editDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '取消'
    )!;
    await act(async () => cancelBtn.click());
    await settle();
    expect(document.body.textContent).toContain('当前套餐草稿有未保存的更改');
  });

  it('shows inline 409 VERSION_CONFLICT diff banner supporting both rebase and reload latest', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const serverLatestV4 = {
      ...PLAN_PRO_V3,
      version: 4,
      name: 'Pro Server v4',
      price_monthly_cents: 2500
    };
    let conflictOnce = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/plans' && (!init.method || init.method === 'GET')) {
          return ok({ plans: [PLAN_PRO_V3] });
        }
        if (path === '/api/admin/plans/11' && init.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          if (conflictOnce) {
            conflictOnce = false;
            return Response.json(
              {
                success: false,
                code: VERSION_CONFLICT_CODE,
                error: 'plan changed, reload before saving',
                data: { current_version: 4, latest: serverLatestV4 }
              },
              { status: 409 }
            );
          }
          return ok({ ...serverLatestV4, name: String(body.name), version: 5 });
        }
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminPlansPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 场景 1：触发 409 后点击「基于最新基线继续编辑」保留草稿并用 expected_version=4 重试成功
    const editBtn = container.querySelector<HTMLButtonElement>('[aria-label="编辑 Pro Live"]')!;
    await act(async () => editBtn.click());
    await settle();

    const dialog = document.querySelector('[role="dialog"]')!;
    const nameInput = dialog.querySelectorAll<HTMLInputElement>('input.input')[1]!;
    setInput(nameInput, 'Pro Local Draft');

    const submitBtn = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submitBtn.click());
    await settle();

    const conflictBanner = dialog.querySelector('[data-settings-conflict="true"]');
    expect(conflictBanner).toBeTruthy();
    expect(conflictBanner?.textContent).toContain('v4');
    expect(conflictBanner?.textContent).toContain('Pro Server v4');
    expect(conflictBanner?.textContent).toContain('Pro Local Draft');
    expect(nameInput.value).toBe('Pro Local Draft');

    const rebaseBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('基于最新基线继续编辑')
    )!;
    await act(async () => rebaseBtn.click());
    await settle();

    expect(dialog.querySelector('[data-settings-conflict="true"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="plan-edit-version"]')?.textContent).toBe('v4');
    expect(nameInput.value).toBe('Pro Local Draft');

    await act(async () => submitBtn.click());
    await settle();

    expect(patches.map((p) => p.expected_version)).toEqual([3, 4]);
    expect(patches[1].name).toBe('Pro Local Draft');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 场景 2：再次触发 409 后点击「重载最新配置」直接采用服务端最新基线并清空冲突条
    conflictOnce = true;
    const serverLatestV6 = { ...PLAN_PRO_V3, version: 6, name: 'Pro Server v6', price_monthly_cents: 2990 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        if (path === '/api/admin/plans/11' && init.method === 'PATCH') {
          return Response.json(
            {
              success: false,
              code: VERSION_CONFLICT_CODE,
              error: 'plan changed, reload before saving',
              data: { current_version: 6, latest: serverLatestV6 }
            },
            { status: 409 }
          );
        }
        return ok({ plans: [serverLatestV4] });
      })
    );

    const editBtn2 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('编辑')
    )!;
    await act(async () => editBtn2.click());
    await settle();

    const dialog2 = document.querySelector('[role="dialog"]')!;
    const nameInput2 = dialog2.querySelectorAll<HTMLInputElement>('input.input')[1]!;
    setInput(nameInput2, 'Draft Before Reload');
    await act(async () => dialog2.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();

    const reloadBtn = Array.from(dialog2.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('重载最新配置')
    )!;
    await act(async () => reloadBtn.click());
    await settle();

    expect(dialog2.querySelector('[data-settings-conflict="true"]')).toBeNull();
    expect(nameInput2.value).toBe('Pro Server v6');
    expect(dialog2.querySelector('[data-testid="plan-edit-version"]')?.textContent).toBe('v6');
  });
});
