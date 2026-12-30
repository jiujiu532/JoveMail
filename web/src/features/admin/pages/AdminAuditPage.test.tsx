import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../../../lib/queryKeys';
import zhCN from '../../../locales/zh-CN';
import enUS from '../../../locales/en-US';
import { useAppStore } from '../../../store';
import { AdminAuditPage, auditActionLabel, auditMetadataLabel } from './AdminAuditPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

describe('auditActionLabel', () => {
  it('labels live billing, governance, settings, and cdk actions instead of snake.case', () => {
    useAppStore.setState({ language: 'zh-CN' });
    expect(auditActionLabel('billing.checkout')).toBe(zhCN.admin.auditLogs.actions['billing.checkout']);
    expect(auditActionLabel('cdk.redeem')).toBe(zhCN.admin.auditLogs.actions['cdk.redeem']);
    expect(auditActionLabel('user.authorization')).toBe(zhCN.admin.auditLogs.actions['user.authorization']);
    expect(auditActionLabel('registration_settings.patch')).toBe(zhCN.admin.auditLogs.actions['registration_settings.patch']);
    expect(auditActionLabel('login_security.patch')).toBe(zhCN.admin.auditLogs.actions['login_security.patch']);
    expect(auditActionLabel('billing_rules.patch')).toBe(zhCN.admin.auditLogs.actions['billing_rules.patch']);
    expect(auditActionLabel('payment_settings.patch')).toBe(zhCN.admin.auditLogs.actions['payment_settings.patch']);
    expect(auditActionLabel('quota_settings.patch')).toBe(zhCN.admin.auditLogs.actions['quota_settings.patch']);
    for (const liveAction of [
      'user.entitlement_grant',
      'user.entitlement_revoke',
      'billing.order_reject',
      'billing.order_compensate',
      'billing.delivery_settle',
      'site_calendar.confirm',
      'donate.settings',
      'donate.unblock',
      'remote_inventory.recover_read',
      'batch.key.create',
    ]) {
      expect(auditActionLabel(liveAction)).toBe(zhCN.admin.auditLogs.actions[liveAction]);
      expect(auditActionLabel(liveAction)).not.toBe(zhCN.admin.auditLogs.unknownAction);
    }
    expect(auditActionLabel('not.a.real.action')).toBe(zhCN.admin.auditLogs.unknownAction);
  });

  it('follows the current language', () => {
    useAppStore.setState({ language: 'en-US' });
    expect(auditActionLabel('feedback.reply')).toBe(enUS.admin.auditLogs.actions['feedback.reply']);
    for (const liveAction of [
      'user.entitlement_grant',
      'user.entitlement_revoke',
      'billing.order_reject',
      'billing.order_compensate',
      'billing.delivery_settle',
      'site_calendar.confirm',
      'donate.settings',
      'donate.unblock',
      'remote_inventory.recover_read',
      'batch.key.create',
    ]) {
      expect(auditActionLabel(liveAction)).toBe(enUS.admin.auditLogs.actions[liveAction]);
      expect(auditActionLabel(liveAction)).not.toBe(enUS.admin.auditLogs.unknownAction);
    }
    expect(auditActionLabel('ghost.action')).toBe(enUS.admin.auditLogs.unknownAction);
  });
});

describe('auditMetadataLabel', () => {
  it('does not dump internal drafts onto the table', () => {
    useAppStore.setState({ language: 'zh-CN' });
    expect(auditMetadataLabel('billing.checkout', 'plan=pro duration=monthly amount_cents=9900')).toBe(
      zhCN.admin.auditLogs.metadataHidden
    );
    expect(auditMetadataLabel('api_key.reveal', 'admin user key view')).toBe('');
    expect(auditMetadataLabel('mailbox.create', '')).toBe('');
  });
});

const sampleAuditLogs = [
  {
    id: 501,
    actor: 'root@example.test',
    action: 'billing.checkout',
    category: 'security',
    severity: 'warning',
    target_type: 'user',
    target: 'alice@example.test',
    metadata: 'plan=pro secret_payload=should_never_export',
    created_at: '2026-12-20T09:00:00Z',
  },
  {
    id: 502,
    actor: 'ops@example.test',
    action: 'user.authorization',
    category: 'security',
    severity: 'critical',
    target_type: 'user',
    target: 'bob@example.test',
    metadata: 'added=exports',
    created_at: '2026-12-20T10:00:00Z',
  },
];

async function settleAuditUi() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('AdminAuditPage T16 unified snapshot export (A24 admin_audit_logs)', () => {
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
      if (path.startsWith('/api/admin/audit-logs')) {
        return Response.json({
          success: true,
          data: {
            items: sampleAuditLogs,
            page: 1,
            per_page: 50,
            total: 64,
            total_pages: 2,
            summary: { total: 64, critical: 10, warning: 24, info: 30 },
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

  async function renderAuditPage(perms: string[], isRoot = false) {
    await act(async () => {
      client.setQueryData(queryKeys.me, {
        installed: true,
        user: {
          id: 30,
          role: 'admin',
          is_root: isRoot,
          enabled: true,
          admin_permissions: perms,
        },
      });
      root.render(
        <QueryClientProvider client={client}>
          <AdminAuditPage />
        </QueryClientProvider>
      );
    });
    await settleAuditUi();
  }

  it('enforces audit + exports permission gate and hides button when revoked', async () => {
    // 仅有 audit 缺少 exports 时不显示导出按钮
    await renderAuditPage(['audit']);
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // 缺少 audit 仅有 exports 时不显示导出按钮
    await renderAuditPage(['orders', 'exports']);
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // 同时持有 audit + exports 时显示按钮
    await renderAuditPage(['audit', 'exports']);
    expect(container.querySelector('[data-export-split="toolbar"]')).not.toBeNull();

    // 撤权后立即隐藏
    act(() => {
      client.setQueryData(queryKeys.me, {
        installed: true,
        user: { id: 30, role: 'admin', is_root: false, enabled: true, admin_permissions: ['audit'] },
      });
    });
    await settleAuditUi();
    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();

    // Root 默认可见
    await renderAuditPage([], true);
    expect(container.querySelector('[data-export-split="toolbar"]')).not.toBeNull();
  });

  it('exports matching xlsx and csv with visible column order, excludes hidden columns, uncommitted draft, and strictly excludes metadata', async () => {
    const exportBodies: Record<string, unknown>[] = [];
    const exportListUrls: string[] = [];

    fetchSpy.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/admin/audit-logs')) {
        return Response.json({
          success: true,
          data: {
            items: sampleAuditLogs,
            page: 1,
            per_page: 50,
            total: 64,
            total_pages: 2,
            summary: { total: 64, critical: 10, warning: 24, info: 30 },
          },
        });
      }
      if (path === '/api/admin/exports' && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'admin_export_a1',
              export_id: 'exp-a-1',
              accepted_at: '2026-12-30T08:00:00Z',
              row_count: 64,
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

    await renderAuditPage(['audit', 'exports']);

    // 在视图菜单隐藏「目标」列，并将「操作者」列上移一位验证可见列顺序同步
    const viewTrigger = container.querySelector<HTMLButtonElement>('.data-table-view-trigger')!;
    await act(async () => {
      viewTrigger.click();
    });
    const targetCheckbox = Array.from(
      document.querySelectorAll<HTMLInputElement>('.data-table-view-menu input[type="checkbox"]')
    ).find((input) => input.closest('label')?.textContent?.includes(zhCN.admin.auditLogs.colTarget));
    expect(targetCheckbox).toBeTruthy();
    await act(async () => {
      targetCheckbox!.click();
    });
    const moveActorUpBtn = document.querySelector<HTMLButtonElement>(
      `button[aria-label="上移列：${zhCN.admin.auditLogs.colActor}"]`
    );
    expect(moveActorUpBtn).toBeTruthy();
    await act(async () => {
      moveActorUpBtn!.click();
    });
    await act(async () => {
      viewTrigger.click();
    });

    // 输入未提交草稿词，不得出现在导出 filters 中
    const searchInput = container.querySelector<HTMLInputElement>('.dwb-search-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'draft-audit-keyword'
      );
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 主按钮导出 .xlsx
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-export-split="toolbar"] [data-export-primary="true"]')!
        .click();
    });
    await settleAuditUi();

    expect(exportBodies).toHaveLength(1);
    expect(exportBodies[0]).toMatchObject({
      resource: 'admin_audit_logs',
      scope_mode: 'matching',
      format: 'xlsx',
      filters: { category: 'security' },
      page: 1,
      per_page: 50,
      sort: 'created_at',
      direction: 'desc',
      columns: ['created_at', 'action', 'actor', 'severity'],
    });
    expect(exportBodies[0].columns).not.toContain('metadata');
    expect(exportBodies[0].columns).not.toContain('target');
    expect(exportBodies[0].columns).not.toContain('select');
    expect('selected_ids' in exportBodies[0]).toBe(false);

    // 下拉导出 .csv
    const menuTrigger = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-menu-trigger="true"]'
    )!;
    await act(async () => {
      menuTrigger.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!.click();
    });
    await settleAuditUi();

    expect(exportBodies).toHaveLength(2);
    expect(exportBodies[1]).toMatchObject({
      resource: 'admin_audit_logs',
      scope_mode: 'matching',
      format: 'csv',
      columns: ['created_at', 'action', 'actor', 'severity'],
    });
    expect(exportBodies[1].columns).not.toContain('metadata');

    // 打开导出记录抽屉
    await act(async () => {
      menuTrigger.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!.click();
    });
    await settleAuditUi();
    expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();
    expect(exportListUrls.some((u) => u.includes('resource=admin_audit_logs'))).toBe(true);
  });

  it('exports current-page selected audit log IDs via BulkActionDock without metadata', async () => {
    const exportBodies: Record<string, unknown>[] = [];
    fetchSpy.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/admin/audit-logs')) {
        return Response.json({
          success: true,
          data: {
            items: sampleAuditLogs,
            page: 1,
            per_page: 50,
            total: 64,
            total_pages: 2,
            summary: { total: 64, critical: 10, warning: 24, info: 30 },
          },
        });
      }
      if (path === '/api/admin/exports' && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json(
          {
            success: true,
            data: {
              task_ref: 'admin_export_a2',
              export_id: 'exp-a-2',
              accepted_at: '2026-12-30T08:05:00Z',
              row_count: 1,
              status: 'queued',
            },
          },
          { status: 202 }
        );
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    await renderAuditPage(['audit', 'exports']);

    const rowCheckbox = container.querySelector<HTMLInputElement>(
      'tbody input[type="checkbox"][aria-label*="501"]'
    )!;
    expect(rowCheckbox).toBeTruthy();
    await act(async () => {
      rowCheckbox.click();
    });
    await settleAuditUi();

    expect(container.querySelector('.bulk-dock-count-num')?.textContent).toBe('1');

    // 从底部 Dock 下拉选择 .csv 导出所选
    const dockTrigger = container.querySelector<HTMLButtonElement>(
      '[data-export-split="dock"] [data-export-menu-trigger="true"]'
    )!;
    await act(async () => {
      dockTrigger.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!.click();
    });
    await settleAuditUi();

    expect(exportBodies).toHaveLength(1);
    expect(exportBodies[0]).toMatchObject({
      resource: 'admin_audit_logs',
      scope_mode: 'selected',
      selected_ids: ['501'],
      format: 'csv',
      columns: ['created_at', 'action', 'severity', 'actor', 'target'],
    });
    expect(exportBodies[0].columns).not.toContain('metadata');
  });

  it('disables toolbar export button when zero audit logs match', async () => {
    fetchSpy.mockImplementationOnce(async () =>
      Response.json({
        success: true,
        data: {
          items: [],
          page: 1,
          per_page: 50,
          total: 0,
          total_pages: 1,
          summary: { total: 0, critical: 0, warning: 0, info: 0 },
        },
      })
    );

    await renderAuditPage(['audit', 'exports']);

    const primaryBtn = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(primaryBtn).toBeTruthy();
    expect(primaryBtn.disabled).toBe(true);
  });
});
