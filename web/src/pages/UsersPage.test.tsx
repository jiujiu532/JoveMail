import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../api';
import { queryKeys } from '../lib/queryKeys';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { useAppStore } from '../store';
import { UsersPage, parseNonNegativeInteger, validateQuotaForm } from './UsersPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

describe('validateQuotaForm', () => {
  it('accepts whole numbers including 0', () => {
    expect(
      validateQuotaForm(
        { public_domain_mailbox_limit: '0' },
        zhCN.admin.quotaSettings.invalid
      )
    ).toBe('');
  });

  it('returns the locale message for empty or negative input', () => {
    expect(
      validateQuotaForm(
        { public_domain_mailbox_limit: '' },
        zhCN.admin.quotaSettings.invalid
      )
    ).toBe(zhCN.admin.quotaSettings.invalid);
    expect(
      validateQuotaForm(
        { public_domain_mailbox_limit: '-1' },
        enUS.admin.quotaSettings.invalid
      )
    ).toBe(enUS.admin.quotaSettings.invalid);
  });
});

describe('parseNonNegativeInteger', () => {
  it('parses valid values', () => {
    expect(parseNonNegativeInteger('0', zhCN.admin.quotaSettings.invalid)).toBe(0);
    expect(parseNonNegativeInteger('42', enUS.admin.quotaSettings.invalid)).toBe(42);
  });

  it('throws the locale message for invalid values', () => {
    expect(() => parseNonNegativeInteger('abc', zhCN.admin.quotaSettings.invalid)).toThrow(
      zhCN.admin.quotaSettings.invalid
    );
    expect(() => parseNonNegativeInteger('', enUS.admin.quotaSettings.invalid)).toThrow(
      enUS.admin.quotaSettings.invalid
    );
  });
});

function makeTestUser(overrides: Partial<User> = {}): User {
  return {
    id: 10,
    email: 'users-admin@example.test',
    nickname: 'UsersAdmin',
    role: 'admin',
    is_root: false,
    enabled: true,
    authz_revision: 1,
    admin_permissions: ['users', 'exports'],
    daily_limit: 100,
    total_limit: 1000,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

const sampleUsers: User[] = [
  makeTestUser({
    id: 21,
    email: 'alice@example.test',
    nickname: 'Alice',
    role: 'user',
    admin_permissions: [],
    effective_plan_name: 'Pro',
    created_at: '2026-12-10T08:00:00Z',
  }),
  makeTestUser({
    id: 22,
    email: 'bob@example.test',
    nickname: 'Bob',
    role: 'user',
    enabled: false,
    admin_permissions: [],
    effective_plan_name: 'Free',
    created_at: '2026-12-11T08:00:00Z',
  }),
];

async function settleUsersUi() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('UsersPage T16 unified snapshot export (A12 admin_users)', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const fetchSpy = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    window.history.replaceState({}, '', '/');
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    fetchSpy.mockReset().mockImplementation(async (input: string) => {
      const path = String(input);
      if (path.startsWith('/api/admin/users')) {
        return Response.json({
          success: true,
          data: {
            items: sampleUsers,
            page: 1,
            per_page: 50,
            total: 42,
            total_pages: 1,
            plan_options: [{ id: 1, code: 'pro', name: 'Pro' }],
            summary: { total: 42, enabled: 30, disabled: 12, admin: 0, user: 42 },
          },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function renderUsersPage(actor: User) {
    await act(async () => {
      client.setQueryData(queryKeys.me, { installed: true, user: actor });
      root.render(
        <QueryClientProvider client={client}>
          <UsersPage currentUser={actor} />
        </QueryClientProvider>
      );
    });
    await settleUsersUi();
  }

  it('enforces users + exports permission gate and reacts to live revocation', async () => {
    // 仅有 users 权限缺少 exports 时不显示导出按钮
    const usersOnly = makeTestUser({ admin_permissions: ['users'] });
    await renderUsersPage(usersOnly);
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // 缺少 users 权限仅有 exports 时不显示导出按钮
    const exportsOnly = makeTestUser({ admin_permissions: ['orders', 'exports'] });
    await renderUsersPage(exportsOnly);
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // 同时具备 users + exports 时显示导出按钮
    const canExportAdmin = makeTestUser({ admin_permissions: ['users', 'exports'] });
    await renderUsersPage(canExportAdmin);
    expect(container.querySelector('[data-export-split="toolbar"]')).not.toBeNull();

    // 实时撤权 exports 后立即隐藏
    act(() => {
      client.setQueryData(queryKeys.me, { installed: true, user: usersOnly });
    });
    await settleUsersUi();
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // Root 默认具备导出权限
    const rootUser = makeTestUser({ is_root: true, admin_permissions: [] });
    await renderUsersPage(rootUser);
    expect(container.querySelector('[data-export-split="toolbar"]')).not.toBeNull();
  });

  it('exports matching xlsx and csv respecting visible columns whitelist and excluding hidden, sensitive, and uncommitted draft fields', async () => {
    const actor = makeTestUser({ admin_permissions: ['users', 'exports'] });
    const exportBodies: Record<string, unknown>[] = [];
    const exportListUrls: string[] = [];

    fetchSpy.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/admin/users')) {
        return Response.json({
          success: true,
          data: {
            items: sampleUsers,
            page: 1,
            per_page: 50,
            total: 42,
            total_pages: 1,
            plan_options: [{ id: 1, code: 'pro', name: 'Pro' }],
            summary: { total: 42, enabled: 30, disabled: 12, admin: 0, user: 42 },
          },
        });
      }
      if (path === '/api/admin/exports' && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'admin_export_u1',
              export_id: 'exp-u-1',
              accepted_at: '2026-12-30T08:00:00Z',
              row_count: 42,
              status: 'queued',
            },
          },
          { status: 202 }
        );
      }
      if (path.startsWith('/api/admin/exports?')) {
        exportListUrls.push(path);
        return Response.json({
          success: true,
          data: { items: [], page: 1, per_page: 20, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    await renderUsersPage(actor);

    // 隐藏「角色」列
    const viewTrigger = container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!;
    await act(async () => {
      viewTrigger.click();
    });
    const roleCheckbox = Array.from(
      document.querySelectorAll<HTMLInputElement>('.data-table-view-menu input[type="checkbox"]')
    ).find((input) => input.closest('label')?.textContent?.includes(zhCN.users.role));
    expect(roleCheckbox).toBeTruthy();
    await act(async () => {
      roleCheckbox!.click();
    });
    await act(async () => {
      viewTrigger.click();
    });

    // 选择「已启用」筛选（已生效），并输入未提交搜索草稿（不得提交）
    const statusTrigger = container.querySelector<HTMLButtonElement>(
      `button[role="combobox"][aria-label="${zhCN.users.allStatuses}"]`
    )!;
    await act(async () => {
      statusTrigger.click();
    });
    const enabledOpt = Array.from(
      document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')
    ).find((el) => el.textContent?.trim() === zhCN.common.enabled)!;
    await act(async () => {
      enabledOpt.click();
    });
    await settleUsersUi();

    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'draft-never-submit'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 工具栏主按钮导出 .xlsx
    const primaryBtn = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    await act(async () => {
      primaryBtn.click();
    });
    await settleUsersUi();

    expect(exportBodies).toHaveLength(1);
    expect(exportBodies[0]).toMatchObject({
      resource: 'admin_users',
      scope_mode: 'matching',
      format: 'xlsx',
      filters: { status: 'enabled' },
      page: 1,
      per_page: 50,
      sort: 'created_at',
      direction: 'desc',
      columns: ['email', 'effective_plan_name', 'enabled', 'created_at'],
    });
    expect(exportBodies[0].columns).not.toContain('role');
    expect(exportBodies[0].columns).not.toContain('today-usage');
    expect(exportBodies[0].columns).not.toContain('total-usage');
    expect(exportBodies[0].columns).not.toContain('last-used');
    expect(exportBodies[0].columns).not.toContain('expand');
    expect(exportBodies[0].columns).not.toContain('actions');
    expect('selected_ids' in exportBodies[0]).toBe(false);

    // 下拉选择 .csv
    const menuTrigger = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-menu-trigger="true"]'
    )!;
    await act(async () => {
      menuTrigger.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!.click();
    });
    await settleUsersUi();

    expect(exportBodies).toHaveLength(2);
    expect(exportBodies[1]).toMatchObject({
      resource: 'admin_users',
      scope_mode: 'matching',
      format: 'csv',
      columns: ['email', 'effective_plan_name', 'enabled', 'created_at'],
    });

    // 查看导出记录抽屉
    await act(async () => {
      menuTrigger.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!.click();
    });
    await settleUsersUi();
    expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();
    expect(exportListUrls.some((u) => u.includes('resource=admin_users'))).toBe(true);
  });

  it('exports current-page selected user IDs via BulkActionDock', async () => {
    const actor = makeTestUser({ admin_permissions: ['users', 'exports'] });
    const exportBodies: Record<string, unknown>[] = [];

    fetchSpy.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/admin/users')) {
        return Response.json({
          success: true,
          data: {
            items: sampleUsers,
            page: 1,
            per_page: 50,
            total: 42,
            total_pages: 1,
            plan_options: [],
            summary: { total: 42, enabled: 30, disabled: 12, admin: 0, user: 42 },
          },
        });
      }
      if (path === '/api/admin/exports' && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'admin_export_u2',
              export_id: 'exp-u-2',
              accepted_at: '2026-12-30T08:05:00Z',
              row_count: 2,
              status: 'queued',
            },
          },
          { status: 202 }
        );
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    await renderUsersPage(actor);

    const aliceCheck = container.querySelector<HTMLInputElement>(
      'tbody input[type="checkbox"][aria-label*="alice@example.test"]'
    )!;
    const bobCheck = container.querySelector<HTMLInputElement>(
      'tbody input[type="checkbox"][aria-label*="bob@example.test"]'
    )!;
    await act(async () => {
      aliceCheck.click();
      bobCheck.click();
    });
    await settleUsersUi();

    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('2');

    const dockPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="dock"] [data-export-primary="true"]'
    )!;
    await act(async () => {
      dockPrimary.click();
    });
    await settleUsersUi();

    expect(exportBodies).toHaveLength(1);
    expect(exportBodies[0]).toMatchObject({
      resource: 'admin_users',
      scope_mode: 'selected',
      selected_ids: ['21', '22'],
      format: 'xlsx',
      columns: ['email', 'role', 'effective_plan_name', 'enabled', 'created_at'],
    });
  });

  it('disables toolbar export button when matching user total is zero or request fails', async () => {
    const actor = makeTestUser({ admin_permissions: ['users', 'exports'] });

    fetchSpy.mockImplementationOnce(async () =>
      Response.json({
        success: true,
        data: {
          items: [],
          page: 1,
          per_page: 50,
          total: 0,
          total_pages: 1,
          plan_options: [],
          summary: { total: 0, enabled: 0, disabled: 0, admin: 0, user: 0 },
        },
      })
    );
    await renderUsersPage(actor);
    const primaryZero = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(primaryZero.disabled).toBe(true);

    fetchSpy.mockImplementation(async (input: string) => {
      const path = String(input);
      if (path.startsWith('/api/admin/users')) {
        return Response.json({ success: false, error: 'backend unavailable' }, { status: 503 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    await act(async () => {
      client.clear();
    });
    await renderUsersPage(actor);
    const primaryError = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(primaryError.disabled).toBe(true);
  });
});
