import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import { clearPrivateSearchSlotsForUser, setSearchPrivacyUserId } from '../../../lib/searchPrivacy';
import { useAppStore } from '../../../store';
import { AdminCdkPage } from './AdminCdkPage';

const ok = (data: unknown) => Response.json({ success: true, data });

async function flush(ms = 10) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(label: string, parent: ParentNode = document): HTMLButtonElement {
  const target = Array.from(parent.querySelectorAll('button')).find(
    (node) => node.textContent?.trim() === label
  );
  if (!target) throw new Error(`Missing button "${label}"`);
  return target;
}

describe('AdminCdkPage (A17 T10 upgrade: plan-options isolation, prefix/batch search & full summary)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  const codesOnlyAdmin = {
    id: 55,
    role: 'admin' as const,
    is_root: false,
    enabled: true,
    nickname: 'CodesOps',
    email: 'codes@example.test',
    admin_permissions: ['codes'],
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
    setSearchPrivacyUserId(codesOnlyAdmin.id);
    window.history.replaceState(null, '', '/admin/billing/cdks');
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    client.setQueryData(queryKeys.me, { user: codesOnlyAdmin });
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

  it('T10.1: codes-only admin loads /api/admin/cdks/plan-options (never /api/admin/plans), locks submit on 409 refresh, invalidates only cdkPlanOptions, and issues plan CDK', async () => {
    let benefitId = 21;
    let versionNo = 2;
    let planOptionsFetchCount = 0;
    let resolveDeferredPlans: ((res: Response) => void) | null = null;
    const requestedUrls: string[] = [];
    const submitted: Record<string, unknown>[] = [];

    const buildPlanOptionsResponse = () =>
      ok({
        plans: [
          {
            id: 1,
            code: 'free',
            name: 'Free',
            current_benefit_id: 1,
            current_benefit_version_no: 1,
          },
          {
            id: 3,
            code: 'pro',
            name: 'Pro',
            current_benefit_id: benefitId,
            current_benefit_version_no: versionNo,
          },
        ],
      });

    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      requestedUrls.push(String(url));
      if (url.startsWith('/api/admin/cdks?')) {
        return ok({
          items: [],
          page: 1,
          per_page: 50,
          total: 0,
          total_pages: 1,
          summary: { total: 0, active: 0, void: 0, exhausted: 0, expired: 0 },
        });
      }
      if (url === '/api/admin/cdks/plan-options') {
        planOptionsFetchCount += 1;
        if (planOptionsFetchCount === 2) {
          return new Promise<Response>((resolve) => {
            resolveDeferredPlans = resolve;
          });
        }
        return buildPlanOptionsResponse();
      }
      if (url === '/api/admin/cdks' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}'));
        submitted.push(body);
        if (body.expected_benefit_id === 21) {
          benefitId = 22;
          versionNo = 3;
          return Response.json(
            { success: false, error: 'benefit version conflict', code: 'VERSION_CONFLICT' },
            { status: 409 }
          );
        }
        return ok({
          items: [
            {
              id: 9,
              prefix: 'cdk-jovemail-abc',
              code: 'cdk-jovemail-abc-FULL-SECRET-ONCE',
              type: 'plan',
              status: 'active',
              redeem_count: 0,
              max_uses: 100,
              created_at: '2026-12-20T00:00:00Z',
            },
          ],
        });
      }
      throw new Error(`Unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetcher);

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminCdkPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 打开签发弹窗，切换为「套餐」类型
    await act(async () => findButton('发放兑换码').click());
    await flush();

    // 严禁调用 /api/admin/plans（仅调用受限 /api/admin/cdks/plan-options）
    expect(requestedUrls.some((u) => u.includes('/api/admin/plans'))).toBe(false);
    expect(requestedUrls).toContain('/api/admin/cdks/plan-options');

    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => findButton('套餐', dialog).click());
    act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="套餐"]')!.click());

    // 套餐下拉必须排除 code === 'free'
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.map((node) => node.textContent)).not.toContain('Free · V1');
    act(() => options.find((node) => node.textContent?.includes('Pro · V2'))!.click());

    expect(dialog.textContent).toContain('待锁定权益版本：V2 · #21');

    // 第一次提交遇 409 -> 仅失效 cdkPlanOptions（绝不依赖 admin-plans），刷新期间锁定提交按钮
    const submitBtn = () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submitBtn().click());
    await flush();

    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toEqual({
      type: 'plan',
      payload: { plan_id: 3, duration_days: 30 },
      expected_benefit_id: 21,
      max_uses: 100,
      count: 1,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.admin.cdkPlanOptions });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: queryKeys.admin.plansRoot });
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('套餐权益版本已更新');
    expect(submitBtn().disabled).toBe(true);

    // 挂起期间重复点击不发旧请求
    await act(async () => submitBtn().click());
    await flush();
    expect(submitted).toHaveLength(1);

    // 完成刷新后解锁并显示 V3 · #22
    expect(resolveDeferredPlans).not.toBeNull();
    await act(async () => {
      resolveDeferredPlans!(buildPlanOptionsResponse());
    });
    await flush();

    expect(submitBtn().disabled).toBe(false);
    expect(dialog.textContent).toContain('待锁定权益版本：V3 · #22');

    await act(async () => submitBtn().click());
    await flush();

    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toMatchObject({
      type: 'plan',
      payload: { plan_id: 3, duration_days: 30 },
      expected_benefit_id: 22,
    });
    expect(dialog.querySelector<HTMLInputElement>('.created-key-value')?.value).toBe(
      'cdk-jovemail-abc-FULL-SECRET-ONCE'
    );
  });

  it('T10.2 & T05: supports prefix/batch search, time range, 50/200/500 pagination, server full-set summary (never page-slice faking), and safe locked spec metadata without plaintext codes', async () => {
    const requestedUrls: string[] = [];
    let omitSummary = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        const url = new URL(String(rawUrl), 'http://localhost');
        const page = Number(url.searchParams.get('page') || '1');
        const perPage = Number(url.searchParams.get('per_page') || '50');
        return ok({
          items: [
            {
              id: 101,
              prefix: 'cdk-jovemail-PROMO001',
              type: 'plan',
              status: 'active',
              redeem_count: 12,
              max_uses: 100,
              batch: 'SPRING-2026',
              plan_id: 3,
              plan_name: 'Pro',
              benefit_version_no: 4,
              duration_days: 30,
              term_kind: 'finite',
              created_at: '2026-05-01T08:00:00Z',
            },
            {
              id: 102,
              prefix: 'cdk-jovemail-VIP99999',
              type: 'plan',
              status: 'void',
              redeem_count: 0,
              max_uses: 1,
              batch: 'VIP-BATCH',
              plan_id: 4,
              plan_name: 'Max',
              benefit_version_no: 2,
              duration_days: 0,
              term_kind: 'permanent',
              created_at: '2026-05-01T09:00:00Z',
            },
          ],
          page,
          per_page: perPage,
          total: 240,
          total_pages: Math.max(1, Math.ceil(240 / perPage)),
          ...(omitSummary
            ? {}
            : {
                summary: {
                  total: 240,
                  active: 180,
                  void: 30,
                  exhausted: 20,
                  expired: 10,
                },
              }),
        });
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminCdkPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 1. 默认 per_page=50，服务端全集 summary 展示（240/180/30/20/10，而非当前页 2 条的切片计数）
    expect(requestedUrls[0]).toContain('per_page=50');
    expect(container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent).toBe('240');
    expect(container.querySelector('[data-stat-key="active"] .dwb-stat-value')?.textContent).toBe('180');
    expect(container.querySelector('[data-stat-key="void"] .dwb-stat-value')?.textContent).toBe('30');
    expect(container.querySelector('[data-stat-key="exhausted"] .dwb-stat-value')?.textContent).toBe('20');
    expect(container.querySelector('[data-stat-key="expired"] .dwb-stat-value')?.textContent).toBe('10');

    // 2. 表格展示锁定规格（Pro V4 30 天 / Max V2 永久）与前缀，绝不出现明文码
    const tbodyText = container.querySelector('tbody')?.textContent || '';
    expect(tbodyText).toContain('cdk-jovemail-PROMO001');
    expect(tbodyText).toContain('Pro');
    expect(tbodyText).toContain('V4');
    expect(tbodyText).toContain('30 天');
    expect(tbodyText).toContain('SPRING-2026');
    expect(tbodyText).toContain('Max');
    expect(tbodyText).toContain('永久');

    // 3. 搜索框提示仅搜前缀或批次，提交后发送 q 参数且 URL 不泄露明文
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    expect(searchInput.placeholder).toContain('前缀');
    expect(searchInput.placeholder).toContain('批次');
    expect(searchInput.placeholder).not.toContain('明文');
    act(() => setInputValue(searchInput, 'SPRING-2026'));
    act(() => container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click());
    await flush();
    expect(requestedUrls.at(-1)).toContain('q=SPRING-2026');
    expect(window.location.search).toContain('has_q=1');
    expect(window.location.search).not.toContain('SPRING-2026');

    // 4. 创建时间筛选发送 created_from / created_before
    act(() => container.querySelector<HTMLButtonElement>('[data-time-range-trigger="true"]')!.click());
    const startInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-start-input"]')!;
    const endInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-end-input"]')!;
    act(() => {
      setInputValue(startInput, '2026-05-01 00:00:00');
      setInputValue(endInput, '2026-05-01 23:59:59');
    });
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="dtr-confirm-btn"]')!.click());
    await flush();
    expect(requestedUrls.at(-1)).toContain('created_from=');
    expect(requestedUrls.at(-1)).toContain('created_before=');

    // 5. 分页容量提供 50 / 200 / 500
    const pageSizeTrigger = container.querySelector<HTMLButtonElement>(
      '.pagination-page-size-select .select-dropdown-trigger'
    )!;
    act(() => pageSizeTrigger.click());
    const sizeOptions = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option')
    ).map((b) => b.textContent?.trim());
    expect(sizeOptions).toEqual(['50', '200', '500']);
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.trim() === '500')!
        .click()
    );
    await flush();
    expect(requestedUrls.at(-1)).toContain('per_page=500');

    // 6. 缺少 summary 时分项诚实显示「—」（绝不用当前页 2 行冒充全集）
    omitSummary = true;
    act(() => container.querySelector<HTMLButtonElement>('.dwb-toolbar-maint .icon-btn')!.click());
    await flush();
    expect(container.querySelector('[data-stat-key="active"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="void"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="exhausted"] .dwb-stat-value')?.textContent).toBe('—');
    expect(container.querySelector('[data-stat-key="expired"] .dwb-stat-value')?.textContent).toBe('—');
  });

  it('does not include expected_benefit_id when issuing balance CDKs', async () => {
    const submitted: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/admin/cdks?')) {
          return ok({
            items: [],
            page: 1,
            per_page: 50,
            total: 0,
            total_pages: 1,
            summary: { total: 0, active: 0, void: 0, exhausted: 0, expired: 0 },
          });
        }
        if (url === '/api/admin/cdks/plan-options') {
          return ok({ plans: [] });
        }
        if (url === '/api/admin/cdks' && init?.method === 'POST') {
          submitted.push(JSON.parse(String(init.body || '{}')));
          return ok({
            items: [
              {
                id: 10,
                prefix: 'cdk-jovemail-BAL',
                code: 'cdk-jovemail-BAL-FULL-CODE',
                type: 'balance',
                status: 'active',
                redeem_count: 0,
                max_uses: 100,
                created_at: '2026-12-20T00:00:00Z',
              },
            ],
          });
        }
        throw new Error(`Unexpected ${url}`);
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminCdkPage />
        </QueryClientProvider>
      );
    });
    await flush();

    await act(async () => findButton('发放兑换码').click());
    await flush();

    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flush();

    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toEqual({
      type: 'balance',
      payload: { cents: 100 },
      max_uses: 100,
      count: 1,
    });
    expect(submitted[0]).not.toHaveProperty('expected_benefit_id');
  });

  it('T10 (H2): renders 4-state effective_status badges & filters (exhausted/expired never green active) and shows balance amount_cents in locked spec', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        requestedUrls.push(String(rawUrl));
        return ok({
          items: [
            {
              id: 201,
              prefix: 'cdk-jovemail-ACT001',
              type: 'balance',
              status: 'active',
              effective_status: 'active',
              amount_cents: 500,
              redeem_count: 1,
              max_uses: 10,
              created_at: '2026-05-01T08:00:00Z',
            },
            {
              id: 202,
              prefix: 'cdk-jovemail-EXH002',
              type: 'balance',
              status: 'active',
              effective_status: 'exhausted',
              amount_cents: 1250,
              redeem_count: 5,
              max_uses: 5,
              created_at: '2026-05-01T08:01:00Z',
            },
            {
              id: 203,
              prefix: 'cdk-jovemail-EXP003',
              type: 'plan',
              status: 'active',
              effective_status: 'expired',
              redeem_count: 0,
              max_uses: 5,
              plan_id: 3,
              plan_name: 'Pro',
              benefit_version_no: 2,
              duration_days: 30,
              term_kind: 'finite',
              expires_at: '2026-01-01T00:00:00Z',
              created_at: '2026-05-01T08:02:00Z',
            },
            {
              id: 204,
              prefix: 'cdk-jovemail-VOD004',
              type: 'balance',
              status: 'void',
              effective_status: 'void',
              amount_cents: 100,
              redeem_count: 0,
              max_uses: 5,
              created_at: '2026-05-01T08:03:00Z',
            },
          ],
          page: 1,
          per_page: 50,
          total: 4,
          total_pages: 1,
          summary: { total: 4, active: 1, void: 1, exhausted: 1, expired: 1 },
        });
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminCdkPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 余额码锁定规格显示格式化金额（¥5.00 / ¥12.50）
    expect(container.querySelector('[data-cdk-spec="201"]')?.textContent).toBe('¥5.00');
    expect(container.querySelector('[data-cdk-spec="202"]')?.textContent).toBe('¥12.50');

    // 四态 effective_status 徽标互不混淆：exhausted 与 expired 绝不渲染为绿色 status-ok「有效」
    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows[0].querySelector('[data-cdk-status="active"]')?.classList.contains('status-ok')).toBe(true);
    const exhaustedPill = rows[1].querySelector('[data-cdk-status="exhausted"]')!;
    expect(exhaustedPill.textContent).toBe('已用完');
    expect(exhaustedPill.classList.contains('status-ok')).toBe(false);
    const expiredPill = rows[2].querySelector('[data-cdk-status="expired"]')!;
    expect(expiredPill.textContent).toBe('已过期');
    expect(expiredPill.classList.contains('status-ok')).toBe(false);
    expect(rows[3].querySelector('[data-cdk-status="void"]')?.classList.contains('status-bad')).toBe(true);

    // 状态筛选下拉支持「已用完」与「已过期」并透传 status=exhausted / status=expired
    const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="状态"]')!;
    act(() => statusTrigger.click());
    const statusOptions = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option')
    );
    expect(statusOptions.map((o) => o.textContent?.trim())).toEqual([
      '状态：全部',
      '有效',
      '已作废',
      '已用完',
      '已过期',
    ]);

    act(() => statusOptions.find((o) => o.textContent?.trim() === '已用完')!.click());
    await flush();
    expect(requestedUrls.at(-1)).toContain('status=exhausted');

    act(() => statusTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((o) => o.textContent?.trim() === '已过期')!
        .click()
    );
    await flush();
    expect(requestedUrls.at(-1)).toContain('status=expired');
  });

  it('T10 (M4): updates cdkPlanOptions cache immediately from 409 VERSION_CONFLICT data.latest, distinguishes non-version 409 errors, and disables submit when selected plan is deactivated', async () => {
    let planFetchCount = 0;
    let resolveDeferredRefetch: ((res: Response) => void) | null = null;
    let mode: 'version-with-latest' | 'non-version-409' | 'deactivated-plan' = 'version-with-latest';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/admin/cdks?')) {
          return ok({
            items: [],
            page: 1,
            per_page: 50,
            total: 0,
            total_pages: 1,
            summary: { total: 0, active: 0, void: 0, exhausted: 0, expired: 0 },
          });
        }
        if (url === '/api/admin/cdks/plan-options') {
          planFetchCount += 1;
          if (planFetchCount === 1) {
            return ok({
              plans: [
                {
                  id: 3,
                  code: 'pro',
                  name: 'Pro',
                  current_benefit_id: 21,
                  current_benefit_version_no: 2,
                },
                {
                  id: 4,
                  code: 'max',
                  name: 'Max',
                  current_benefit_id: 41,
                  current_benefit_version_no: 1,
                },
              ],
            });
          }
          if (planFetchCount === 2) {
            return new Promise<Response>((resolve) => {
              resolveDeferredRefetch = resolve;
            });
          }
          // 第三次刷新：Pro 已停用下架，仅剩 Max
          return ok({
            plans: [
              {
                id: 4,
                code: 'max',
                name: 'Max',
                current_benefit_id: 41,
                current_benefit_version_no: 1,
              },
            ],
          });
        }
        if (url === '/api/admin/cdks' && init?.method === 'POST') {
          if (mode === 'version-with-latest') {
            return Response.json(
              {
                success: false,
                error: 'benefit version conflict',
                code: 'VERSION_CONFLICT',
                data: {
                  latest: {
                    id: 3,
                    code: 'pro',
                    name: 'Pro',
                    current_benefit_id: 25,
                    current_benefit_version_no: 5,
                  },
                },
              },
              { status: 409 }
            );
          }
          if (mode === 'non-version-409') {
            return Response.json(
              {
                success: false,
                error: 'issue_id already used for another batch',
              },
              { status: 409 }
            );
          }
          return Response.json(
            {
              success: false,
              error: 'plan benefit changed or inactive',
              code: 'VERSION_CONFLICT',
            },
            { status: 409 }
          );
        }
        throw new Error(`Unexpected ${url}`);
      })
    );

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminCdkPage />
        </QueryClientProvider>
      );
    });
    await flush();

    await act(async () => findButton('发放兑换码').click());
    await flush();

    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => findButton('套餐', dialog).click());
    act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="套餐"]')!.click());
    act(() =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .find((node) => node.textContent?.includes('Pro · V2'))!
        .click()
    );

    const submitBtn = () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    // 1. 409 VERSION_CONFLICT 附带 data.latest：即使 invalidateQueries 重拉尚未返回，缓存与界面也立即更新到 V5 · #25
    await act(async () => submitBtn().click());
    await flush();

    expect(dialog.textContent).toContain('待锁定权益版本：V5 · #25');
    expect(client.getQueryData(queryKeys.admin.cdkPlanOptions)).toEqual({
      plans: [
        {
          id: 3,
          code: 'pro',
          name: 'Pro',
          current_benefit_id: 25,
          current_benefit_version_no: 5,
        },
        {
          id: 4,
          code: 'max',
          name: 'Max',
          current_benefit_id: 41,
          current_benefit_version_no: 1,
        },
      ],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.admin.cdkPlanOptions });

    // 完成挂起刷新，解锁提交
    await act(async () => {
      resolveDeferredRefetch!(
        ok({
          plans: [
            {
              id: 3,
              code: 'pro',
              name: 'Pro',
              current_benefit_id: 25,
              current_benefit_version_no: 5,
            },
            {
              id: 4,
              code: 'max',
              name: 'Max',
              current_benefit_id: 41,
              current_benefit_version_no: 1,
            },
          ],
        })
      );
    });
    await flush();
    expect(submitBtn().disabled).toBe(false);

    // 2. 非 VERSION_CONFLICT 的 409（如 issue_id 冲突）：如实展示错误，绝不误报「套餐权益版本已更新」，也不触发 plan-options 失效
    invalidateSpy.mockClear();
    mode = 'non-version-409';
    await act(async () => submitBtn().click());
    await flush();

    expect(dialog.querySelector('[data-testid="cdk-issue-error-alert"]')?.textContent).toContain(
      'issue_id already used for another batch'
    );
    expect(dialog.querySelector('[data-testid="cdk-version-conflict-alert"]')).toBeNull();
    expect(dialog.textContent).not.toContain('套餐权益版本已更新');
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: queryKeys.admin.cdkPlanOptions });

    // 3. 套餐被停用后收到 409 VERSION_CONFLICT（无 latest），刷新后所选套餐消失 -> 提示不可签发并禁用提交
    mode = 'deactivated-plan';
    await act(async () => submitBtn().click());
    await flush(30);

    expect(dialog.querySelector('[data-testid="cdk-stale-plan-error"]')?.textContent).toContain(
      '当前所选套餐已不可签发，请重新选择'
    );
    expect(submitBtn().disabled).toBe(true);
  });
});
