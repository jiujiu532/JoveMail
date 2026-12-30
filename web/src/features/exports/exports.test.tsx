import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  CONTRACT_MISMATCH_EVENT,
  isConsoleContractMismatched,
  resetConsoleContractMismatch,
  type User,
} from '../../api';
import { syncAuthzUser } from '../../lib/authzGeneration';
import { createAppQueryClient } from '../../lib/queryClient';
import { queryKeys } from '../../lib/queryKeys';
import { useAppStore } from '../../store';
import type { MeResponse } from '../../types';
import {
  ExportHistoryDrawer,
  ExportSplitButton,
  downloadConsoleExport,
  getExportCopy,
  parseContentDispositionFilename,
  resolveExportColumns,
  submitConsoleExport,
  useTableExport,
  type ConsoleExportPage,
  type ConsoleExportRecord,
} from './index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 101,
    email: 'admin-ops@example.test',
    nickname: 'OpsAdmin',
    role: 'admin',
    is_root: false,
    enabled: true,
    authz_revision: 5,
    admin_permissions: ['orders', 'exports'],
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

function makeExportRecord(overrides: Partial<ConsoleExportRecord> = {}): ConsoleExportRecord {
  return {
    export_id: 'exp-1001',
    task_ref: 'admin_export_1001',
    resource: 'admin_orders',
    format: 'xlsx',
    status: 'completed',
    file_status: 'ready',
    row_count: 150,
    artifact_filename: 'admin_orders_20261230.xlsx',
    artifact_size_bytes: 24576,
    downloadable: true,
    created_at: '2026-12-30T08:00:00Z',
    completed_at: '2026-12-30T08:01:00Z',
    expires_at: '2026-12-31T08:01:00Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function flushUi(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

describe('T16 exports frontend infrastructure', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let originalFetch: typeof globalThis.fetch;
  let originalCreateObjectURL: typeof URL.createObjectURL;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(() => {
    resetConsoleContractMismatch();
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    originalFetch = globalThis.fetch;
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    resetConsoleContractMismatch();
    vi.restoreAllMocks();
  });

  describe('resolveExportColumns', () => {
    const keyMap = {
      orderNo: 'order_no',
      amount: 'amount_cents',
      status: 'status',
      createdAt: 'created_at',
      // 即便误传 UI 列名，也必须被强制剔除
      select: 'should_never_export_select',
      expand: 'should_never_export_expand',
      actions: 'should_never_export_actions',
    };

    it('preserves visible columnOrder, excludes hidden and UI control columns, and deduplicates', () => {
      const cols = resolveExportColumns(
        ['select', 'status', 'orderNo', 'expand', 'amount', 'unregistered', 'orderNo', 'actions', 'createdAt'],
        ['amount'],
        keyMap
      );
      expect(cols).toEqual(['status', 'order_no', 'created_at']);
    });

    it('supports ReadonlySet hiddenColumnKeys and skips prototype keys', () => {
      const cols = resolveExportColumns(
        ['toString', 'constructor', 'createdAt', 'orderNo'],
        new Set(['orderNo']),
        keyMap
      );
      expect(cols).toEqual(['created_at']);
    });

    it('returns empty array when all exportable columns are hidden and never falls back to all columns', () => {
      const cols = resolveExportColumns(
        ['select', 'orderNo', 'amount', 'status', 'createdAt', 'actions'],
        ['orderNo', 'amount', 'status', 'createdAt'],
        keyMap
      );
      expect(cols).toEqual([]);
    });
  });

  describe('api.ts: sync 200 vs async 202, 409 mismatch, and 410 expired download', () => {
    it('parses RFC 5987 filename* before quoted filename and sanitizes unsafe paths', () => {
      expect(
        parseContentDispositionFilename(
          `attachment; filename="fallback.xlsx"; filename*=UTF-8''%E8%AE%A2%E5%8D%95%E5%AF%BC%E5%87%BA.xlsx`,
          'default.xlsx'
        )
      ).toBe('订单导出.xlsx');

      expect(
        parseContentDispositionFilename('attachment; filename="../../secret/orders:2026.csv"', 'default.csv')
      ).toBe('orders_2026.csv');

      expect(parseContentDispositionFilename(null, 'fallback.xlsx')).toBe('fallback.xlsx');
    });

    it('handles sync HTTP 200 binary download without selected_ids in matching mode', async () => {
      const createObjectUrlSpy = vi.fn(() => 'blob:jovemail/sync-1');
      const revokeObjectUrlSpy = vi.fn();
      URL.createObjectURL = createObjectUrlSpy;
      URL.revokeObjectURL = revokeObjectUrlSpy;
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => {});

      let capturedUrl = '';
      let capturedHeaders: Record<string, string> = {};
      let capturedBody: Record<string, unknown> = {};

      globalThis.fetch = vi.fn(async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(new Uint8Array([80, 75, 3, 4]), {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename*=UTF-8''orders-snapshot.xlsx`,
          },
        });
      });

      const result = await submitConsoleExport('admin', {
        resource: 'admin_orders',
        scope_mode: 'matching',
        filters: { status: 'paid' },
        selected_ids: ['999'], // matching 模式必须剥离
        columns: ['order_no', 'status'],
        format: 'xlsx',
      });

      expect(capturedUrl).toBe('/api/admin/exports');
      expect(capturedHeaders[CONSOLE_CONTRACT_HEADER.toLowerCase()]).toBe(CONSOLE_CONTRACT_VERSION);
      expect(capturedBody.resource).toBe('admin_orders');
      expect(capturedBody.scope_mode).toBe('matching');
      expect(capturedBody.columns).toEqual(['order_no', 'status']);
      expect(capturedBody.format).toBe('xlsx');
      expect(typeof capturedBody.request_id).toBe('string');
      expect(String(capturedBody.request_id).length).toBeGreaterThan(0);
      expect('selected_ids' in capturedBody).toBe(false);

      expect(result).toEqual({
        mode: 'sync',
        filename: 'orders-snapshot.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: 4,
      });
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).not.toHaveBeenCalled();
    });

    it('handles async HTTP 202 JSON envelope and sends deduplicated selected_ids in selected mode', async () => {
      const createObjectUrlSpy = vi.fn(() => 'blob:should-not-happen');
      URL.createObjectURL = createObjectUrlSpy;

      let capturedBody: Record<string, unknown> = {};
      globalThis.fetch = vi.fn(async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse(
          {
            success: true,
            data: {
              task_ref: 'app_export_77',
              export_id: 'exp-77',
              accepted_at: '2026-12-30T09:00:00Z',
              row_count: 5000,
              status: 'queued',
            },
          },
          202
        );
      });

      const result = await submitConsoleExport('app', {
        resource: 'app_batch_results',
        scope_mode: 'selected',
        selected_ids: ['12', '15', '12'],
        page: 2,
        per_page: 50,
        columns: ['email', 'status'],
        format: 'csv',
      });

      expect(capturedBody.selected_ids).toEqual(['12', '15']);
      expect(capturedBody.page).toBe(2);
      expect(capturedBody.per_page).toBe(50);
      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(result).toEqual({
        mode: 'async',
        accepted: {
          task_ref: 'app_export_77',
          export_id: 'exp-77',
          accepted_at: '2026-12-30T09:00:00Z',
          row_count: 5000,
          status: 'queued',
        },
      });
    });

    it('triggers markConsoleContractMismatch on HTTP 409 CLIENT_VERSION_MISMATCH and blocks follow-up submits', async () => {
      const mismatchEvents: unknown[] = [];
      const onMismatch = (event: Event) => {
        mismatchEvents.push((event as CustomEvent).detail);
      };
      window.addEventListener(CONTRACT_MISMATCH_EVENT, onMismatch);

      const fetchSpy = vi.fn(async () =>
        jsonResponse(
          {
            success: false,
            code: CLIENT_VERSION_MISMATCH_CODE,
            error: 'client version mismatch, please refresh the page',
          },
          409
        )
      );
      globalThis.fetch = fetchSpy;

      try {
        await expect(
          submitConsoleExport('admin', {
            resource: 'admin_users',
            scope_mode: 'matching',
            columns: ['email'],
            format: 'xlsx',
          })
        ).rejects.toMatchObject({
          status: 409,
          code: CLIENT_VERSION_MISMATCH_CODE,
        });

        expect(isConsoleContractMismatched()).toBe(true);
        expect(mismatchEvents).toHaveLength(1);

        // 失配后二次提交直接在本地短路，不再发出网络请求
        await expect(
          submitConsoleExport('admin', {
            resource: 'admin_users',
            scope_mode: 'matching',
            columns: ['email'],
            format: 'xlsx',
          })
        ).rejects.toMatchObject({
          status: 409,
          code: CLIENT_VERSION_MISMATCH_CODE,
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener(CONTRACT_MISMATCH_EVENT, onMismatch);
      }
    });

    it('intercepts HTTP 410 expired export download with exact ApiError status and code', async () => {
      globalThis.fetch = vi.fn(async () =>
        jsonResponse(
          {
            success: false,
            code: 'EXPORT_FILE_EXPIRED',
            error: 'export file expired',
          },
          410
        )
      );

      let caught: unknown;
      try {
        await downloadConsoleExport('admin', 'exp-expired-1');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).status).toBe(410);
      expect((caught as ApiError).code).toBe('EXPORT_FILE_EXPIRED');
    });
  });

  describe('ExportSplitButton gates and interactions', () => {
    it('hides completely when canExport is false', () => {
      root = createRoot(container);
      act(() => {
        root!.render(
          <ExportSplitButton
            scopeMode="matching"
            count={10}
            columns={['order_no']}
            canExport={false}
            onExport={vi.fn()}
            onOpenHistory={vi.fn()}
          />
        );
      });

      expect(container.querySelector('[data-export-split]')).toBeNull();
    });

    it('disables primary export on zero matching, empty columns, and Q7 paused scope with clear title hints', () => {
      root = createRoot(container);
      const onExport = vi.fn();
      const onOpenHistory = vi.fn();

      // 1. 零匹配 & 未就绪计数 (null)
      act(() => {
        root!.render(
          <ExportSplitButton
            variant="toolbar"
            scopeMode="matching"
            count={null}
            columns={['order_no']}
            onExport={onExport}
            onOpenHistory={onOpenHistory}
          />
        );
      });
      const primaryNull = container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!;
      expect(primaryNull.disabled).toBe(true);
      expect(primaryNull.title).toContain('尚未就绪');

      act(() => {
        root!.render(
          <ExportSplitButton
            variant="toolbar"
            scopeMode="matching"
            count={0}
            columns={['order_no']}
            onExport={onExport}
            onOpenHistory={onOpenHistory}
          />
        );
      });
      const primaryZero = container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!;
      expect(primaryZero.disabled).toBe(true);
      expect(primaryZero.title).toContain('无匹配');

      // 1b. selected 模式 0 条勾选禁用（含下拉箭头）
      act(() => {
        root!.render(
          <ExportSplitButton
            variant="dock"
            scopeMode="selected"
            count={0}
            columns={['order_no']}
            onExport={onExport}
          />
        );
      });
      const dockPrimaryZero = container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!;
      const dockTriggerZero = container.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!;
      expect(dockPrimaryZero.disabled).toBe(true);
      expect(dockPrimaryZero.title).toContain('勾选');
      expect(dockTriggerZero.disabled).toBe(true);

      // 2. 零可导出可见列（绝不回退全列）
      act(() => {
        root!.render(
          <ExportSplitButton
            variant="toolbar"
            scopeMode="matching"
            count={25}
            columns={[]}
            onExport={onExport}
            onOpenHistory={onOpenHistory}
          />
        );
      });
      const primaryNoCols = container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!;
      expect(primaryNoCols.disabled).toBe(true);
      expect(primaryNoCols.title).toContain('可见业务列');

      // 3. Q7 暂停态
      act(() => {
        root!.render(
          <ExportSplitButton
            variant="toolbar"
            scopeMode="matching"
            count={25}
            columns={['order_no']}
            scopeActionsPaused
            onExport={onExport}
            onOpenHistory={onOpenHistory}
          />
        );
      });
      const primaryPaused = container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!;
      expect(primaryPaused.disabled).toBe(true);
      expect(primaryPaused.title).toContain('暂停');

      // toolbar 变体在暂停/零匹配态仍允许打开下拉查看历史记录，同时 Excel/CSV 项保持禁用
      const trigger = container.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!;
      expect(trigger.disabled).toBe(false);
      act(() => {
        trigger.click();
      });
      const csvItem = document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!;
      const historyItem = document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!;
      expect(csvItem.disabled).toBe(true);
      expect(historyItem.disabled).toBe(false);
      act(() => {
        historyItem.click();
      });
      expect(onOpenHistory).toHaveBeenCalledTimes(1);
      expect(onExport).not.toHaveBeenCalled();
    });

    it('exports xlsx directly on main click, supports csv & history in toolbar menu, Esc/outside close, and omits history in dock variant', () => {
      root = createRoot(container);
      const onExport = vi.fn();
      const onOpenHistory = vi.fn();

      act(() => {
        root!.render(
          <ExportSplitButton
            variant="toolbar"
            scopeMode="matching"
            count={42}
            columns={['order_no', 'status']}
            onExport={onExport}
            onOpenHistory={onOpenHistory}
          />
        );
      });

      // 主按钮点击直接导出 xlsx，不弹字段配置框
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
      });
      expect(onExport).toHaveBeenCalledWith('xlsx');
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();

      // 下拉菜单含 Excel / CSV / 查看导出记录，选 CSV 触发导出并关闭菜单
      const trigger = container.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!;
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.dwb-export-split-menu[role="menu"]')).not.toBeNull();
      expect(document.body.querySelector('[data-export-format="xlsx"]')?.textContent).toContain('导出为 Excel (.xlsx)');
      expect(document.body.querySelector('[data-export-format="csv"]')?.textContent).toContain('导出为 CSV (.csv)');
      expect(document.body.querySelector('[data-export-history="true"]')?.textContent).toContain('查看导出记录');

      act(() => {
        document.body.querySelector<HTMLButtonElement>('[data-export-format="csv"]')!.click();
      });
      expect(onExport).toHaveBeenLastCalledWith('csv');
      expect(document.body.querySelector('.dwb-export-split-menu[role="menu"]')).toBeNull();

      // 再次打开后按 Esc 关闭
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.dwb-export-split-menu[role="menu"]')).not.toBeNull();
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.body.querySelector('.dwb-export-split-menu[role="menu"]')).toBeNull();

      // 再次打开后点击外部关闭
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.dwb-export-split-menu[role="menu"]')).not.toBeNull();
      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      expect(document.body.querySelector('.dwb-export-split-menu[role="menu"]')).toBeNull();

      // dock 变体仅含 Excel / CSV，不渲染查看导出记录
      act(() => {
        root!.render(
          <ExportSplitButton
            variant="dock"
            scopeMode="selected"
            count={3}
            columns={['order_no']}
            onExport={onExport}
            onOpenHistory={onOpenHistory}
          />
        );
      });
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!.click();
      });
      expect(document.body.querySelector('[data-export-format="xlsx"]')).not.toBeNull();
      expect(document.body.querySelector('[data-export-format="csv"]')).not.toBeNull();
      expect(document.body.querySelector('[data-export-history="true"]')).toBeNull();
    });
  });

  describe('ExportHistoryDrawer display, 410 refresh, and revocation auto-close', () => {
    it('renders independent task/file statuses, toggles current vs all, invalidates on 410 download, and has zero No queryFn warnings', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
      const queryClient = createAppQueryClient();
      const admin = makeUser();
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: admin });
      syncAuthzUser(queryClient, admin);

      const listUrls: string[] = [];
      let listCallCount = 0;

      globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith('/download')) {
          return jsonResponse(
            { success: false, code: 'EXPORT_FILE_EXPIRED', error: 'export file expired' },
            410
          );
        }
        listUrls.push(url);
        listCallCount += 1;
        const pagePayload: ConsoleExportPage = {
          items: [
            makeExportRecord({
              export_id: 'exp-ready',
              status: 'completed',
              file_status: listCallCount >= 2 && url.includes('resource=admin_orders') ? 'expired' : 'ready',
              downloadable: !(listCallCount >= 2 && url.includes('resource=admin_orders')),
              row_count: 150,
              artifact_size_bytes: 24576,
            }),
            makeExportRecord({
              export_id: 'exp-expired',
              format: 'csv',
              status: 'completed',
              file_status: 'expired',
              downloadable: false,
              row_count: 80,
              artifact_size_bytes: 8192,
              reason_code: 'EXPORT_FILE_EXPIRED',
            }),
            makeExportRecord({
              export_id: 'exp-revoked',
              status: 'stopped',
              file_status: 'revoked',
              downloadable: false,
              row_count: 20,
              artifact_size_bytes: 0,
              reason_code: 'EXPORT_PERMISSION_REVOKED',
            }),
            makeExportRecord({
              export_id: 'exp-unavailable',
              status: 'completed',
              file_status: 'unavailable',
              downloadable: true, // 即便 downloadable 为 true，file_status 非 ready 也必须禁用
              row_count: 10,
              artifact_size_bytes: 512,
            }),
            makeExportRecord({
              export_id: 'exp-none',
              status: 'queued',
              file_status: 'none',
              downloadable: false,
              row_count: 500,
              artifact_size_bytes: 0,
              completed_at: null,
              expires_at: null,
            }),
          ],
          page: 1,
          per_page: 20,
          total: 5,
          total_pages: 1,
        };
        return jsonResponse({ success: true, data: pagePayload }, 200);
      });

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <ExportHistoryDrawer
              open
              side="admin"
              currentResource="admin_orders"
              onClose={vi.fn()}
            />
          </QueryClientProvider>
        );
      });

      await flushUi();

      expect(listUrls[0]).toContain('/api/admin/exports?');
      expect(listUrls[0]).toContain('resource=admin_orders');

      // 展示独立任务状态与文件状态，且仅 downloadable && file_status === 'ready' 启用下载
      const readyBtn = document.body.querySelector<HTMLButtonElement>('[data-export-download="exp-ready"]')!;
      const expiredBtn = document.body.querySelector<HTMLButtonElement>('[data-export-download="exp-expired"]')!;
      const revokedBtn = document.body.querySelector<HTMLButtonElement>('[data-export-download="exp-revoked"]')!;
      const unavailableBtn = document.body.querySelector<HTMLButtonElement>('[data-export-download="exp-unavailable"]')!;
      const noneBtn = document.body.querySelector<HTMLButtonElement>('[data-export-download="exp-none"]')!;

      expect(readyBtn.disabled).toBe(false);
      expect(expiredBtn.disabled).toBe(true);
      expect(revokedBtn.disabled).toBe(true);
      expect(unavailableBtn.disabled).toBe(true);
      expect(noneBtn.disabled).toBe(true);

      const expiredRow = document.body.querySelector('[data-export-record-id="exp-expired"]')!;
      expect(expiredRow.querySelector('[data-export-task-badge="completed"]')?.textContent).toBe('已完成');
      expect(expiredRow.querySelector('[data-export-file-badge="expired"]')?.textContent).toBe('文件已过期');
      expect(expiredRow.textContent).toContain('8.00 KB');

      // 点击下载遇 410：提示过期并自动刷新列表更新按钮为禁用
      await act(async () => {
        readyBtn.click();
      });
      await flushUi();

      expect(toastErrorSpy).toHaveBeenCalled();
      expect(listCallCount).toBeGreaterThanOrEqual(2);
      const refreshedReadyBtn = document.body.querySelector<HTMLButtonElement>(
        '[data-export-download="exp-ready"]'
      )!;
      expect(refreshedReadyBtn.disabled).toBe(true);

      // 切换到「全部导出」不带 resource 过滤参数
      const allBtn = document.body.querySelector<HTMLButtonElement>('[data-export-filter="all"]')!;
      act(() => {
        allBtn.click();
      });
      await flushUi();

      const lastUrl = listUrls[listUrls.length - 1];
      expect(lastUrl).toContain('/api/admin/exports?');
      expect(lastUrl).not.toContain('resource=');

      const noQueryFnLogs = consoleErrorSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('No queryFn'))
      );
      expect(noQueryFnLogs).toHaveLength(0);
    });

    it('auto-closes ExportHistoryDrawer and clears admin-exports cache when admin loses exports permission', async () => {
      const queryClient = createAppQueryClient();
      const admin = makeUser({ admin_permissions: ['orders', 'exports'], authz_revision: 10 });
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: admin });
      syncAuthzUser(queryClient, admin);

      globalThis.fetch = vi.fn(async () =>
        jsonResponse(
          {
            success: true,
            data: {
              items: [makeExportRecord()],
              page: 1,
              per_page: 20,
              total: 1,
              total_pages: 1,
            },
          },
          200
        )
      );

      const onClose = vi.fn();
      const onRevokedClose = vi.fn();

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <ExportHistoryDrawer
              open
              side="admin"
              currentResource="admin_orders"
              onClose={onClose}
              onRevokedClose={onRevokedClose}
            />
          </QueryClientProvider>
        );
      });

      await flushUi();
      expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();

      // 撤销管理员的 exports 权限（仅保留 orders）
      const revokedAdmin = makeUser({ admin_permissions: ['orders'], authz_revision: 11 });
      act(() => {
        queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: revokedAdmin });
        syncAuthzUser(queryClient, revokedAdmin);
      });
      await flushUi();

      expect(onRevokedClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(
        queryClient.getQueriesData({ queryKey: queryKeys.admin.exportsRoot })
      ).toHaveLength(0);
    });

    it('auto-closes ExportHistoryDrawer and removes admin-exports caches when admin exports list returns 404/403 from server', async () => {
      const queryClient = createAppQueryClient();
      const admin = makeUser({ admin_permissions: ['orders', 'exports'] });
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: admin });
      syncAuthzUser(queryClient, admin);
      // 预置旧缓存以验证 404 关闭时会彻底 removeQueries，而非仅 invalidate
      queryClient.setQueryData(
        queryKeys.admin.exports(admin.id, 'cached-prev', { page: 1, perPage: 20 }),
        {
          items: [makeExportRecord()],
          page: 1,
          per_page: 20,
          total: 1,
          total_pages: 1,
        }
      );

      globalThis.fetch = vi.fn(async () =>
        jsonResponse({ success: false, error: 'not found' }, 404)
      );

      const onClose = vi.fn();
      const onRevokedClose = vi.fn();

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <ExportHistoryDrawer
              open
              side="admin"
              currentResource="admin_orders"
              onClose={onClose}
              onRevokedClose={onRevokedClose}
            />
          </QueryClientProvider>
        );
      });

      await flushUi();
      expect(onRevokedClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(
        queryClient.getQueriesData({ queryKey: queryKeys.admin.exportsRoot })
      ).toHaveLength(0);
    });

    it('marks clock-expired ready records as expired immediately and invalidates both exportsRoot and tasksRoot on 410/403/404 download errors', async () => {
      vi.spyOn(toast, 'error').mockImplementation(() => '');
      const queryClient = createAppQueryClient();
      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
      const admin = makeUser({ admin_permissions: ['orders', 'exports'] });
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: admin });
      syncAuthzUser(queryClient, admin);

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const futureIso = new Date(Date.now() + 3_600_000).toISOString();

      globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith('/download')) {
          return jsonResponse(
            { success: false, code: 'EXPORT_FILE_EXPIRED', error: 'export file expired' },
            410
          );
        }
        return jsonResponse(
          {
            success: true,
            data: {
              items: [
                makeExportRecord({
                  export_id: 'exp-clock-expired',
                  status: 'completed',
                  file_status: 'ready',
                  downloadable: true,
                  expires_at: pastIso,
                }),
                makeExportRecord({
                  export_id: 'exp-still-valid',
                  status: 'completed',
                  file_status: 'ready',
                  downloadable: true,
                  expires_at: futureIso,
                }),
              ],
              page: 1,
              per_page: 20,
              total: 2,
              total_pages: 1,
            },
          },
          200
        );
      });

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <ExportHistoryDrawer
              open
              side="admin"
              currentResource="admin_orders"
              onClose={vi.fn()}
            />
          </QueryClientProvider>
        );
      });

      await flushUi();

      // 客户端时钟已过期的 ready 记录必须立即视作 expired 并禁用下载
      const clockExpiredRow = document.body.querySelector('[data-export-record-id="exp-clock-expired"]')!;
      expect(clockExpiredRow.getAttribute('data-export-file-status')).toBe('expired');
      expect(clockExpiredRow.querySelector('[data-export-task-badge="completed"]')?.textContent).toBe('已完成');
      expect(clockExpiredRow.querySelector('[data-export-file-badge="expired"]')?.textContent).toBe('文件已过期');
      const clockExpiredBtn = document.body.querySelector<HTMLButtonElement>(
        '[data-export-download="exp-clock-expired"]'
      )!;
      expect(clockExpiredBtn.disabled).toBe(true);
      expect(clockExpiredBtn.title).toContain('过期');

      // 未过期记录点击下载遇到 410：同时失效 admin exportsRoot 与 tasksRoot
      const validBtn = document.body.querySelector<HTMLButtonElement>(
        '[data-export-download="exp-still-valid"]'
      )!;
      expect(validBtn.disabled).toBe(false);
      invalidateSpy.mockClear();
      await act(async () => {
        validBtn.click();
      });
      await flushUi();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.admin.exportsRoot });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.admin.tasksRoot });

      // 个人端下载遇 403/404：同时失效 app exports listRoot 与 tasks listRoot/detailRoot
      const regularUser = makeUser({ id: 202, role: 'user', admin_permissions: [] });
      act(() => {
        queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: regularUser });
        syncAuthzUser(queryClient, regularUser);
      });
      globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith('/download')) {
          return jsonResponse({ success: false, error: 'forbidden' }, 403);
        }
        return jsonResponse(
          {
            success: true,
            data: {
              items: [
                makeExportRecord({
                  export_id: 'exp-app-1',
                  task_ref: 'app_export_1',
                  resource: 'app_batch_results',
                  file_status: 'ready',
                  downloadable: true,
                  expires_at: futureIso,
                }),
              ],
              page: 1,
              per_page: 20,
              total: 1,
              total_pages: 1,
            },
          },
          200
        );
      });

      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <ExportHistoryDrawer
              open
              side="app"
              currentResource="app_batch_results"
              onClose={vi.fn()}
            />
          </QueryClientProvider>
        );
      });
      await flushUi();

      invalidateSpy.mockClear();
      const appValidBtn = document.body.querySelector<HTMLButtonElement>(
        '[data-export-download="exp-app-1"]'
      )!;
      expect(appValidBtn.disabled).toBe(false);
      await act(async () => {
        appValidBtn.click();
      });
      await flushUi();

      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: queryKeys.exports.listRoot(regularUser.id),
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: queryKeys.tasks.listRoot(regularUser.id),
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: queryKeys.tasks.detailRoot(regularUser.id),
      });
    });

    it('renders sanitized WORKER_UNAVAILABLE copy for waiting_worker export records in both zh-CN and en-US', async () => {
      const zhCopy = getExportCopy('zh-CN');
      const enCopy = getExportCopy('en-US');
      expect(zhCopy.getReasonLabel('WORKER_UNAVAILABLE')).toBe('当前暂无可用执行节点，任务已排队等待。');
      expect(enCopy.getReasonLabel('WORKER_UNAVAILABLE')).toBe(
        'No execution worker is currently available; the task is waiting in queue.'
      );

      const queryClient = createAppQueryClient();
      const regularUser = makeUser({ id: 303, role: 'user', admin_permissions: [] });
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: regularUser });
      syncAuthzUser(queryClient, regularUser);

      globalThis.fetch = vi.fn(async () =>
        jsonResponse(
          {
            success: true,
            data: {
              items: [
                makeExportRecord({
                  export_id: 'exp-waiting-worker',
                  task_ref: 'app_export_501',
                  resource: 'app_batch_results',
                  status: 'waiting_worker',
                  file_status: 'none',
                  row_count: 2400,
                  artifact_size_bytes: 0,
                  downloadable: false,
                  reason_code: 'WORKER_UNAVAILABLE',
                  completed_at: null,
                  expires_at: null,
                }),
              ],
              page: 1,
              per_page: 20,
              total: 1,
              total_pages: 1,
            },
          },
          200
        )
      );

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <ExportHistoryDrawer
              open
              side="app"
              currentResource="app_batch_results"
              onClose={vi.fn()}
            />
          </QueryClientProvider>
        );
      });
      await flushUi();

      const row = document.body.querySelector('[data-export-record-id="exp-waiting-worker"]')!;
      expect(row).not.toBeNull();
      expect(row.querySelector('[data-export-task-badge="waiting_worker"]')?.textContent).toBe(
        '等待执行节点'
      );
      expect(row.querySelector('.dwb-export-history-reason')?.textContent).toBe(
        '当前暂无可用执行节点，任务已排队等待。'
      );
      expect(
        document.body.querySelector<HTMLButtonElement>('[data-export-download="exp-waiting-worker"]')
          ?.disabled
      ).toBe(true);
    });
  });

  describe('useTableExport orchestration', () => {
    it('gates admin export button strictly by source module + exports permission (or Root)', async () => {
      const queryClient = createAppQueryClient();

      function PermissionHarness() {
        const exporter = useTableExport({
          resource: 'admin_orders',
          columnOrder: ['orderNo'],
          hiddenColumnKeys: [],
          columnKeyMap: { orderNo: 'order_no' },
          matchingCount: 10,
        });
        return <ExportSplitButton {...exporter.toolbarButtonProps} />;
      }

      // 仅持有 orders 无 exports：隐藏按钮
      const ordersOnly = makeUser({ admin_permissions: ['orders'], authz_revision: 1 });
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: ordersOnly });
      syncAuthzUser(queryClient, ordersOnly);

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <PermissionHarness />
          </QueryClientProvider>
        );
      });
      await flushUi();
      expect(container.querySelector('[data-export-split]')).toBeNull();

      // 仅持有 exports 无业务权：隐藏按钮
      const exportsOnly = makeUser({ admin_permissions: ['exports'], authz_revision: 2 });
      act(() => {
        queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: exportsOnly });
        syncAuthzUser(queryClient, exportsOnly);
      });
      await flushUi();
      expect(container.querySelector('[data-export-split]')).toBeNull();

      // 站长 Root：显示按钮
      const rootAdmin = makeUser({ is_root: true, admin_permissions: [], authz_revision: 3 });
      act(() => {
        queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: rootAdmin });
        syncAuthzUser(queryClient, rootAdmin);
      });
      await flushUi();
      expect(container.querySelector('[data-export-split="toolbar"]')).not.toBeNull();
    });
    it('routes 202 async acceptance to toast with View History & Go to Tasks actions, and keeps sync 200 without opening drawer', async () => {
      const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => 'toast-id');
      const onNavigateTasks = vi.fn();
      const queryClient = createAppQueryClient();
      const admin = makeUser({ admin_permissions: ['orders', 'exports'] });
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: admin });
      syncAuthzUser(queryClient, admin);

      const createObjectUrlSpy = vi.fn(() => 'blob:jovemail/direct');
      URL.createObjectURL = createObjectUrlSpy;
      URL.revokeObjectURL = vi.fn();
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      let mode: 'sync' | 'async' = 'sync';
      globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url.startsWith('/api/admin/exports?')) {
          return jsonResponse({
            success: true,
            data: { items: [], page: 1, per_page: 20, total: 0, total_pages: 1 },
          });
        }
        if (mode === 'sync') {
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="orders.csv"',
            },
          });
        }
        return jsonResponse(
          {
            success: true,
            data: {
              task_ref: 'admin_export_99',
              export_id: 'exp-99',
              accepted_at: '2026-12-30T10:00:00Z',
              row_count: 12000,
              status: 'queued',
            },
          },
          202
        );
      });

      function Harness() {
        const [hidden, setHidden] = useState<string[]>(['amount']);
        const exporter = useTableExport({
          resource: 'admin_orders',
          columnOrder: ['select', 'orderNo', 'amount', 'status', 'actions'],
          hiddenColumnKeys: hidden,
          columnKeyMap: {
            orderNo: 'order_no',
            amount: 'amount_cents',
            status: 'status',
          },
          getFilters: () => ({ status: 'paid' }),
          getQueryMeta: () => ({ page: 1, perPage: 50, sort: 'created_at', direction: 'desc' }),
          selectedIds: ['101', '102'],
          matchingCount: 12000,
          onNavigateTasks,
        });

        return (
          <div>
            <button type="button" data-hide-all="true" onClick={() => setHidden(['orderNo', 'amount', 'status'])}>
              hide-all
            </button>
            <ExportSplitButton {...exporter.toolbarButtonProps} />
            <ExportHistoryDrawer {...exporter.historyDrawerProps} />
          </div>
        );
      }

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <Harness />
          </QueryClientProvider>
        );
      });
      await flushUi();

      // 1. 同步 200 直下：触发下载但不自动打开抽屉
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
      });
      await flushUi();
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('[data-export-history-drawer]')).toBeNull();

      // 2. 异步 202：toast 附带「查看导出记录」与「前往任务中心」操作
      mode = 'async';
      toastSuccessSpy.mockClear();
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
      });
      await flushUi();

      expect(toastSuccessSpy).toHaveBeenCalledTimes(1);
      const toastOptions = toastSuccessSpy.mock.calls[0]?.[1] as {
        action?: { label?: string; onClick?: () => void };
        cancel?: { label?: string; onClick?: () => void };
      };
      expect(toastOptions?.action?.label).toBe('查看导出记录');
      expect(toastOptions?.cancel?.label).toBe('前往任务中心');

      // 点击「前往任务中心」跳转 /admin/tasks?task_ref=admin_export_99
      act(() => {
        toastOptions.cancel?.onClick?.();
      });
      expect(onNavigateTasks).toHaveBeenCalledWith('/admin/tasks?task_ref=admin_export_99');

      // 点击「查看导出记录」打开导出抽屉
      act(() => {
        toastOptions.action?.onClick?.();
      });
      await flushUi();
      expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();

      // 隐藏全部可导出列后主按钮禁用
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-hide-all="true"]')!.click();
      });
      expect(container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.disabled).toBe(true);
    });

    it('shows dedicated waiting_worker toast on 202 while preserving View History and Task Center task_ref actions', async () => {
      const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => 'toast-waiting-id');
      const onNavigateTasks = vi.fn();
      const queryClient = createAppQueryClient();
      const admin = makeUser({ admin_permissions: ['orders', 'exports'] });
      queryClient.setQueryData<MeResponse>(queryKeys.me, { installed: true, user: admin });
      syncAuthzUser(queryClient, admin);

      globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url.startsWith('/api/admin/exports?')) {
          return jsonResponse({
            success: true,
            data: { items: [], page: 1, per_page: 20, total: 0, total_pages: 1 },
          });
        }
        return jsonResponse(
          {
            success: true,
            data: {
              task_ref: 'admin_export_108',
              export_id: 'exp-108',
              accepted_at: '2026-12-30T10:30:00Z',
              row_count: 3200,
              status: 'waiting_worker',
            },
          },
          202
        );
      });

      function WaitingHarness() {
        const exporter = useTableExport({
          resource: 'admin_orders',
          columnOrder: ['orderNo', 'status'],
          hiddenColumnKeys: [],
          columnKeyMap: { orderNo: 'order_no', status: 'status' },
          matchingCount: 3200,
          onNavigateTasks,
        });
        return (
          <div>
            <ExportSplitButton {...exporter.toolbarButtonProps} />
            <ExportHistoryDrawer {...exporter.historyDrawerProps} />
          </div>
        );
      }

      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <WaitingHarness />
          </QueryClientProvider>
        );
      });
      await flushUi();

      // 中文 202 + waiting_worker toast
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
      });
      await flushUi();

      expect(toastSuccessSpy).toHaveBeenCalledTimes(1);
      const [zhTitle, zhOptions] = toastSuccessSpy.mock.calls[0] as [
        string,
        {
          description?: string;
          action?: { label?: string; onClick?: () => void };
          cancel?: { label?: string; onClick?: () => void };
        },
      ];
      expect(zhTitle).toBe('导出任务已受理，正在等待执行节点');
      expect(zhOptions.description).toContain('3,200');
      expect(zhOptions.description).toContain('执行节点恢复后将自动开始生成');
      expect(zhOptions.action?.label).toBe('查看导出记录');
      expect(zhOptions.cancel?.label).toBe('前往任务中心');

      act(() => {
        zhOptions.cancel?.onClick?.();
      });
      expect(onNavigateTasks).toHaveBeenCalledWith('/admin/tasks?task_ref=admin_export_108');

      act(() => {
        zhOptions.action?.onClick?.();
      });
      await flushUi();
      expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();

      // 切换英文校验 en-US waiting_worker toast 文案与双按钮
      toastSuccessSpy.mockClear();
      act(() => {
        useAppStore.setState({ language: 'en-US' });
      });
      await flushUi();
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
      });
      await flushUi();

      expect(toastSuccessSpy).toHaveBeenCalledTimes(1);
      const [enTitle, enOptions] = toastSuccessSpy.mock.calls[0] as [
        string,
        {
          description?: string;
          action?: { label?: string };
          cancel?: { label?: string };
        },
      ];
      expect(enTitle).toBe('Export accepted, waiting for worker');
      expect(enOptions.description).toContain('3,200');
      expect(enOptions.description).toContain('automatically once a worker is available');
      expect(enOptions.action?.label).toBe('View export history');
      expect(enOptions.cancel?.label).toBe('Open Task Center');
    });
  });
});
