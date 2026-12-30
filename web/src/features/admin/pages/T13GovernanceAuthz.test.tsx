import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../../api';
import {
  attachAuthzQueryGuard,
  handleAuthzChangedNotification,
  syncAuthzUser,
} from '../../../lib/authzGeneration';
import { createAppQueryClient } from '../../../lib/queryClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { DashboardOverview } from '../components/DashboardOverview';
import { AnnouncementsPage } from '../../../pages/AnnouncementsPage';
import { UsersPage } from '../../../pages/UsersPage';
import { AdminFeedbackPage } from './AdminFeedbackPage';
import { AdminShareLinksPage } from './AdminShareLinksPage';
import { AdminWebhooksPage } from './AdminWebhooksPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock('../../../hooks/useCountUp', () => ({ useCountUp: (value: number) => value }));

const ok = (data: unknown) => Response.json({ success: true, data });

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 42,
    email: 'ops@example.test',
    nickname: 'Ops',
    role: 'admin',
    is_root: false,
    enabled: true,
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-05-01T00:00:00Z',
    ...overrides,
  };
}

async function settle(ms = 10) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('T13.1 governance authorization, late-response discard, overview gating & Q22 selection reset', () => {
  let client: ReturnType<typeof createAppQueryClient>;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    client = createAppQueryClient();
    attachAuthzQueryGuard(client);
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

  it('T13.1: aborts in-flight AdminFeedbackPage query and discards late response when feedback permission is revoked', async () => {
    const feedbackAdmin = makeUser({
      id: 42,
      role: 'admin',
      admin_permissions: ['feedback'],
      authz_revision: 1,
    });
    syncAuthzUser(client, feedbackAdmin);
    client.setQueryData(queryKeys.me, { installed: true, user: feedbackAdmin });

    let capturedSignal: AbortSignal | undefined;
    let resolveTickets!: (resp: Response) => void;
    const ticketsPromise = new Promise<Response>((resolve) => {
      resolveTickets = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/feedback/tickets')) {
          capturedSignal = init?.signal ?? undefined;
          return ticketsPromise;
        }
        return Promise.resolve(ok({}));
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminFeedbackPage />
        </QueryClientProvider>
      );
    });
    await settle();

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // 权限撤销通知到来并同步降权快照
    await act(async () => {
      await handleAuthzChangedNotification(client);
      syncAuthzUser(client, {
        ...feedbackAdmin,
        role: 'user',
        admin_permissions: [],
        authz_revision: 2,
      });
    });

    // 在途请求必须收到 AbortSignal 取消信号
    expect(capturedSignal?.aborted).toBe(true);

    // 即使旧响应迟到 resolve，也绝不回填缓存或渲染到 UI
    await act(async () => {
      resolveTickets(
        ok({
          items: [
            {
              id: 888,
              subject: 'LEAKED-TICKET-AFTER-REVOKE',
              user_id: 9,
              user_email: 'leak@example.test',
              status: 'open',
              waiting: 'admin',
              last_author_role: 'user',
              created_at: '2026-05-01T00:00:00Z',
            },
          ],
          page: 1,
          per_page: 50,
          total: 1,
          total_pages: 1,
          summary: { total: 1, open: 1, closed: 0, waiting_admin: 1, waiting_user: 0 },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(
      client
        .getQueriesData({ queryKey: queryKeys.admin.feedbackTicketsRoot })
        .every(([, data]) => data === undefined)
    ).toBe(true);
    expect(container.textContent).not.toContain('LEAKED-TICKET-AFTER-REVOKE');
  });

  it('A01 DashboardOverview: gates quick jumps by admin permission and routes Root config risks to /admin/settings/registration', async () => {
    const onOpenPath = vi.fn();
    const overviewOnly = makeUser({
      role: 'admin',
      is_root: false,
      admin_permissions: ['overview'],
    });

    await act(async () => {
      root.render(
        <DashboardOverview
          user={overviewOnly}
          stats={{
            users: 12,
            total_domains: 4,
            active_domains: 3,
            mailboxes: 10,
            messages: 20,
            first_party_messages: 20,
            remote_messages: 3,
            failed_domains: 1,
            api_usage_today: 5,
          }}
          risks={[{ level: 'warning', title: '发信未配置', desc: 'SMTP 未配置' }]}
          statsLoading={false}
          statsError={false}
          onRetryStats={vi.fn()}
          timeseriesLoading={false}
          timeseriesError={false}
          onRetryTimeseries={vi.fn()}
          dateRange={{ start: '2026-05-01', end: '2026-05-07' }}
          quotaAlertsTotal={2}
          hasRunningCheck={false}
          onOpenPath={onOpenPath}
        />
      );
    });

    // 无 domains/users/root 权限时，指标卡与对应风险项仅为只读容器（不可点击跳转触发 403）
    expect(container.querySelectorAll('button.admin-summary-metric-clickable')).toHaveLength(0);
    expect(
      container.querySelector('[data-risk-key="domain-health"]')?.getAttribute('data-readonly')
    ).toBe('true');
    expect(
      container.querySelector('[data-risk-key="config-risks"]')?.getAttribute('data-readonly')
    ).toBe('true');
    expect(
      container.querySelector('[data-risk-key="dns-check"]')?.getAttribute('data-readonly')
    ).toBe('true');

    // 仅有权的「额度告警」可点击并跳转标准路径
    const quotaRiskBtn = container.querySelector<HTMLButtonElement>(
      'button[data-risk-key="quota-alerts"]'
    )!;
    expect(quotaRiskBtn).not.toBeNull();
    await act(async () => quotaRiskBtn.click());
    expect(onOpenPath).toHaveBeenCalledWith('/admin/quota-alerts');

    // Root 渲染：配置风险导向标准路径 /admin/settings/registration（非旧 admin-oauth）
    onOpenPath.mockClear();
    const rootUser = makeUser({ role: 'admin', is_root: true });
    await act(async () => {
      root.render(
        <DashboardOverview
          user={rootUser}
          stats={{
            users: 12,
            total_domains: 4,
            active_domains: 4,
            failed_domains: 0,
            mailboxes: 10,
            messages: 20,
            api_usage_today: 5,
          }}
          risks={[{ level: 'warning', title: '发信未配置', desc: 'SMTP 未配置' }]}
          statsLoading={false}
          statsError={false}
          onRetryStats={vi.fn()}
          timeseriesLoading={false}
          timeseriesError={false}
          onRetryTimeseries={vi.fn()}
          dateRange={{ start: '2026-05-01', end: '2026-05-07' }}
          quotaAlertsTotal={0}
          hasRunningCheck={false}
          onOpenPath={onOpenPath}
        />
      );
    });

    const configRiskBtn = container.querySelector<HTMLButtonElement>(
      'button[data-risk-key="config-risks"]'
    )!;
    await act(async () => configRiskBtn.click());
    expect(onOpenPath).toHaveBeenCalledWith('/admin/settings/registration');
  });

  it('A22 AdminShareLinksPage: uses server cross-page summary and clears selection when current page members change (Q22)', async () => {
    const sharesAdmin = makeUser({
      role: 'admin',
      is_root: false,
      admin_permissions: ['shares'],
    });
    syncAuthzUser(client, sharesAdmin);
    client.setQueryData(queryKeys.me, { installed: true, user: sharesAdmin });

    let pageData = {
      items: [
        {
          id: 101,
          resource_type: 'mailbox',
          mailbox_id: 1,
          mailbox_email: 'a@example.test',
          owner_id: 2,
          owner_email: 'owner@example.test',
          owner_role: 'user',
          token_prefix: 'shr_aaa',
          key_set: false,
          access_count: 1,
          created_at: '2026-05-01T00:00:00Z',
        },
      ],
      page: 1,
      per_page: 50,
      total: 120,
      total_pages: 3,
      summary: { total: 120, active: 80, revoked: 25, expired: 15 },
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/share-links')) {
          return ok(pageData);
        }
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminShareLinksPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 统计胶囊严格来自服务端跨页 summary（80/25/15），绝非本页 1 条 items.filter
    expect(
      container.querySelector('[data-stat-key="active"] .dwb-stat-value')?.textContent
    ).toBe('80');
    expect(
      container.querySelector('[data-stat-key="revoked"] .dwb-stat-value')?.textContent
    ).toBe('25');
    expect(
      container.querySelector('[data-stat-key="expired"] .dwb-stat-value')?.textContent
    ).toBe('15');

    // 勾选本页行
    const rowCheckbox = container.querySelector<HTMLInputElement>(
      'input[aria-label*="a@example.test"]'
    )!;
    await act(async () => rowCheckbox.click());
    await settle();
    expect(rowCheckbox.checked).toBe(true);

    // 模拟翻页/刷新后当前页成员变更：即使 101 仍在但新增 102（或成员变化），Q22 清空已选
    pageData = {
      ...pageData,
      items: [
        ...pageData.items,
        {
          id: 102,
          resource_type: 'mailbox',
          mailbox_id: 2,
          mailbox_email: 'b@example.test',
          owner_id: 2,
          owner_email: 'owner@example.test',
          owner_role: 'user',
          token_prefix: 'shr_bbb',
          key_set: true,
          access_count: 0,
          created_at: '2026-05-02T00:00:00Z',
        },
      ],
    };
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.admin.shareLinksRoot });
    });
    await settle(25);

    const rowCheckboxAfter = container.querySelector<HTMLInputElement>(
      'input[aria-label*="a@example.test"]'
    )!;
    expect(rowCheckboxAfter.checked).toBe(false);
  });

  it('A22/A23: disables selection & bulk dock during isFetching/isError, disables pagination on error, and renders em-dash stats instead of 0', async () => {
    const opsAdmin = makeUser({
      role: 'admin',
      is_root: false,
      admin_permissions: ['shares', 'webhooks'],
    });
    syncAuthzUser(client, opsAdmin);
    client.setQueryData(queryKeys.me, { installed: true, user: opsAdmin });

    // --- A22 AdminShareLinksPage ---
    let shareCallCount = 0;
    let resolveShareRefetch!: (resp: Response) => void;
    let shareErrorMode = false;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/share-links')) {
          shareCallCount += 1;
          if (shareErrorMode) {
            return Promise.resolve(
              Response.json({ success: false, error: 'backend unavailable' }, { status: 500 })
            );
          }
          if (shareCallCount === 2) {
            return new Promise<Response>((resolve) => {
              resolveShareRefetch = resolve;
            });
          }
          return Promise.resolve(
            ok({
              items: [
                {
                  id: 201,
                  resource_type: 'mailbox',
                  mailbox_id: 1,
                  mailbox_email: 'x@example.test',
                  owner_id: 2,
                  owner_email: 'owner@example.test',
                  owner_role: 'user',
                  token_prefix: 'shr_xxx',
                  key_set: false,
                  access_count: 1,
                  created_at: '2026-05-01T00:00:00Z',
                },
              ],
              page: 1,
              per_page: 50,
              total: 1,
              total_pages: 1,
              summary: { total: 1, active: 1, revoked: 0, expired: 0 },
            })
          );
        }
        return Promise.resolve(ok({}));
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminShareLinksPage />
        </QueryClientProvider>
      );
    });
    await settle();

    // 先勾选行，再触发 refetch 进入 isFetching 态：表头/行 checkbox 与批量栏操作按钮必须全部禁用
    const shareRowCb = container.querySelector<HTMLInputElement>('input[aria-label*="x@example.test"]')!;
    await act(async () => shareRowCb.click());
    await settle();
    expect(shareRowCb.checked).toBe(true);

    const refreshShareBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!;
    await act(async () => refreshShareBtn.click());
    await settle();

    const shareHeaderCb = container.querySelector<HTMLInputElement>(
      'input[aria-label*="全选本页分享链接"]'
    )!;
    expect(shareHeaderCb.disabled).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label*="x@example.test"]')!.disabled
    ).toBe(true);
    const bulkBtnsDuringFetch = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn')
    );
    expect(bulkBtnsDuringFetch.length).toBeGreaterThan(0);
    expect(bulkBtnsDuringFetch.every((btn) => btn.disabled)).toBe(true);

    // 结束本次刷新为 500 失败态：统计胶囊必须显示 —（而非 0）、批量栏隐藏（count=0）、分页控件禁用
    shareErrorMode = true;
    await act(async () => {
      resolveShareRefetch(
        Response.json({ success: false, error: 'backend unavailable' }, { status: 500 })
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(
      container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent
    ).toBe('—');
    expect(
      container.querySelector('[data-stat-key="active"] .dwb-stat-value')?.textContent
    ).toBe('—');
    expect(document.querySelectorAll('.bulk-dock-btn')).toHaveLength(0);
    const sharePagerBtns = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.pagination button')
    );
    expect(sharePagerBtns.length).toBeGreaterThan(0);
    expect(sharePagerBtns.every((b) => b.disabled)).toBe(true);

    // --- A23 AdminWebhooksPage ---
    let whCallCount = 0;
    let resolveWhRefetch!: (resp: Response) => void;
    let whErrorMode = false;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/webhooks')) {
          whCallCount += 1;
          if (whErrorMode) {
            return Promise.resolve(
              Response.json({ success: false, error: 'webhooks down' }, { status: 500 })
            );
          }
          if (whCallCount === 2) {
            return new Promise<Response>((resolve) => {
              resolveWhRefetch = resolve;
            });
          }
          return Promise.resolve(
            ok({
              items: [
                {
                  id: 301,
                  owner_id: 2,
                  owner_email: 'owner@example.test',
                  owner_role: 'user',
                  name: 'HookOne',
                  url: 'https://hooks.example.com/...',
                  enabled: true,
                  events: ['message.received'],
                  scope: 'all',
                  failure_count: 0,
                  created_at: '2026-05-01T00:00:00Z',
                },
              ],
              page: 1,
              per_page: 50,
              total: 1,
              total_pages: 1,
              summary: { total: 1, enabled: 1, disabled: 0, failing: 0 },
            })
          );
        }
        return Promise.resolve(ok({}));
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminWebhooksPage />
        </QueryClientProvider>
      );
    });
    await settle();

    const whRowCb = container.querySelector<HTMLInputElement>('input[aria-label*="HookOne"]')!;
    await act(async () => whRowCb.click());
    await settle();
    expect(whRowCb.checked).toBe(true);

    const refreshWhBtn = container.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!;
    await act(async () => refreshWhBtn.click());
    await settle();

    expect(
      container.querySelector<HTMLInputElement>('input[aria-label*="全选本页 Webhook"]')!.disabled
    ).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[aria-label*="HookOne"]')!.disabled).toBe(
      true
    );
    const whBulkBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.bulk-dock-btn'));
    expect(whBulkBtns.length).toBeGreaterThan(0);
    expect(whBulkBtns.every((btn) => btn.disabled)).toBe(true);

    whErrorMode = true;
    await act(async () => {
      resolveWhRefetch(
        Response.json({ success: false, error: 'webhooks down' }, { status: 500 })
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(
      container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent
    ).toBe('—');
    expect(
      container.querySelector('[data-stat-key="enabled"] .dwb-stat-value')?.textContent
    ).toBe('—');
    expect(document.querySelectorAll('.bulk-dock-btn')).toHaveLength(0);
    const whPagerBtns = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.pagination button')
    );
    expect(whPagerBtns.length).toBeGreaterThan(0);
    expect(whPagerBtns.every((b) => b.disabled)).toBe(true);
  });

  it('A21 AnnouncementsPage: keeps strictly one create button across loading, empty, and non-empty states and renders em-dash stats on error', async () => {
    const annAdmin = makeUser({
      role: 'admin',
      is_root: false,
      admin_permissions: ['announcements'],
    });
    syncAuthzUser(client, annAdmin);
    client.setQueryData(queryKeys.me, { installed: true, user: annAdmin });

    let resolveFirst!: (resp: Response) => void;
    let mode: 'pending' | 'empty' | 'filled' | 'error' = 'pending';

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/announcements')) {
          if (mode === 'pending') {
            return new Promise<Response>((resolve) => {
              resolveFirst = resolve;
            });
          }
          if (mode === 'empty') {
            return Promise.resolve(
              ok({
                items: [],
                page: 1,
                per_page: 50,
                total: 0,
                total_pages: 1,
                summary: { total: 0, read_records: 0 },
              })
            );
          }
          if (mode === 'filled') {
            return Promise.resolve(
              ok({
                items: [
                  {
                    id: 1,
                    title: 'System Notice',
                    content: 'Details',
                    admin_id: 1,
                    created_at: '2026-05-01T00:00:00Z',
                    updated_at: '2026-05-01T00:00:00Z',
                    reader_count: 5,
                  },
                ],
                page: 1,
                per_page: 50,
                total: 1,
                total_pages: 1,
                summary: { total: 1, read_records: 5 },
              })
            );
          }
          return Promise.resolve(
            Response.json({ success: false, error: 'announcements unavailable' }, { status: 500 })
          );
        }
        return Promise.resolve(ok({}));
      })
    );

    const countCreateButtons = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter((b) =>
        b.textContent?.includes('发布公告')
      ).length;

    // 1. 加载态：唯一 1 个发布公告入口
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AnnouncementsPage />
        </QueryClientProvider>
      );
    });
    await settle();
    expect(countCreateButtons()).toBe(1);

    // 2. 空态：仍唯一 1 个发布公告入口（空态不重复放第二个主按钮）
    mode = 'empty';
    await act(async () => {
      resolveFirst(
        ok({
          items: [],
          page: 1,
          per_page: 50,
          total: 0,
          total_pages: 1,
          summary: { total: 0, read_records: 0 },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(countCreateButtons()).toBe(1);

    // 3. 有数据态：仍唯一 1 个发布公告入口
    mode = 'filled';
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.admin.announcementsRoot });
    });
    await settle(25);
    expect(countCreateButtons()).toBe(1);

    // 4. 失败态：统计胶囊显示 — 而非 0，分页控件禁用
    mode = 'error';
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.admin.announcementsRoot });
    });
    await settle(25);
    expect(
      container.querySelector('[data-stat-key="total"] .dwb-stat-value')?.textContent
    ).toBe('—');
    expect(
      container.querySelector('[data-stat-key="read_records"] .dwb-stat-value')?.textContent
    ).toBe('—');
    const annPagerBtns = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.pagination button')
    );
    expect(annPagerBtns.length).toBeGreaterThan(0);
    expect(annPagerBtns.every((b) => b.disabled)).toBe(true);
  });

  it('A12 UsersPage (R2-M2): recovers from degraded invalid plan_id URL when selecting a valid numeric plan option', async () => {
    const rootUser = makeUser({ id: 1, role: 'admin', is_root: true });
    syncAuthzUser(client, rootUser);
    client.setQueryData(queryKeys.me, { installed: true, user: rootUser });
    window.history.replaceState(null, '', '/admin/users?plan_id=invalid');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/admin/users')) {
          return ok({
            items: [rootUser],
            page: 1,
            per_page: 50,
            total: 1,
            total_pages: 1,
            summary: { total: 1, enabled: 1, disabled: 0, admin: 1, user: 0 },
            plan_options: [
              { id: 1, code: 'free', name: '免费版' },
              { id: 2, code: 'plus', name: 'Plus 套餐' },
            ],
          });
        }
        return ok({});
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <UsersPage currentUser={rootUser} />
        </QueryClientProvider>
      );
    });
    await settle(25);

    // 初始进入非法 plan_id=invalid：触发范围降级保护
    expect(
      container.querySelector('[data-scope-actions-paused="true"]')
    ).not.toBeNull();

    // 点击套餐筛选下拉并选择有效数字套餐「Plus 套餐」(id=2)
    const planTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="全部套餐"]')!;
    expect(planTrigger).not.toBeNull();
    await act(async () => planTrigger.click());
    await settle();

    const plusOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('Plus 套餐')
    )!;
    expect(plusOption).not.toBeNull();
    await act(async () => plusOption.click());
    await settle(25);

    // URL 已切换为 plan_id=2 且解除降级状态
    expect(window.location.search).toContain('plan_id=2');
    expect(window.location.search).not.toContain('plan_id=invalid');
    expect(container.querySelector('[data-scope-actions-paused="true"]')).toBeNull();
  });
});
