import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTableViewStorageKey } from '../../../hooks/useTableViewPreferences';
import { queryKeys } from '../../../lib/queryKeys';
import { clearPrivateSearchSlotsForUser, setSearchPrivacyUserId } from '../../../lib/searchPrivacy';
import { useAppStore } from '../../../store';
import { AdminDomainRewardsPage } from './AdminDomainRewardsPage';
import type {
  AdminDonateLedgersResponse,
  DonateLedger,
  DonateUnblockPreviewResponse,
} from '../../donate/types';

const listAdminDonateLedgers = vi.fn();
const unblockDonateUser = vi.fn();
const previewAdminDonateUnblock = vi.fn();
const executeAdminDonateUnblock = vi.fn();

vi.mock('../../donate/api', () => ({
  listAdminDonateLedgers: (...args: unknown[]) => listAdminDonateLedgers(...args),
  unblockDonateUser: (...args: unknown[]) => unblockDonateUser(...args),
  previewAdminDonateUnblock: (...args: unknown[]) => previewAdminDonateUnblock(...args),
  executeAdminDonateUnblock: (...args: unknown[]) => executeAdminDonateUnblock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const ROW_A1: DonateLedger = {
  id: 11,
  user_id: 8,
  user_email: 'alpha@example.test',
  domain: 'target-a1.example.test',
  stage: 'junior',
  reward_cents: 100,
  reward_api_calls: 200,
  factor_bps: 10000,
  reward_eligible: false,
  min_stay_days: 7,
  commitment_days: 30,
  repair_days: 7,
  violation_days: 90,
  eligible_from: '2026-01-08T00:00:00Z',
  reward_draws: 1,
  status: 'exited_user',
  active_violation_count: 3,
  user_blocked: true,
  exit_limit: 3,
  created_at: '2026-01-01T00:00:00Z',
};

const ROW_A2: DonateLedger = {
  ...ROW_A1,
  id: 12,
  domain: 'target-a2.example.test',
};

const ROW_B1: DonateLedger = {
  ...ROW_A1,
  id: 13,
  user_id: 9,
  user_email: 'beta@example.test',
  domain: 'target-b1.example.test',
  active_violation_count: 1,
  user_blocked: false,
  exit_limit: 3,
};

const LEDGERS_RESPONSE: AdminDonateLedgersResponse = {
  items: [ROW_A1, ROW_A2, ROW_B1],
  page: 1,
  per_page: 50,
  total: 3,
  total_pages: 1,
  exit_limit: 3,
  summary: {
    total: 3,
    distinct_users: 2,
    eligible_unblock_users: 1,
    in_pool: 0,
    exited: 3,
    cooling: 0,
    granted: 0,
    active_violations: 3,
  },
  eligible_counts: {
    unblock_users: 1,
  },
};

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe('AdminDomainRewardsPage (A10 ledger workbench & T12.2 unblock)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    sessionStorage.clear();
    clearPrivateSearchSlotsForUser();
    setSearchPrivacyUserId(null);
    window.history.replaceState(null, '', '/admin/domain-rewards/ledger');
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    listAdminDonateLedgers.mockReset();
    unblockDonateUser.mockReset();
    previewAdminDonateUnblock.mockReset();
    executeAdminDonateUnblock.mockReset();
    listAdminDonateLedgers.mockResolvedValue(LEDGERS_RESPONSE);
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

  it('T12.2: removes legacy tabs & manual UID unblock box, search Enter never triggers unblock, and row unblock only renders for blocked users', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 不再有旧页内页签或手动输入用户 ID 解封框
    expect(container.querySelector('[data-segmented-tab-value="config"]')).toBeNull();
    expect(container.querySelector('#rewards-unblock-uid')).toBeNull();

    // 搜索框输入纯数字并按回车：仅提交搜索，绝不触发解封
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setInputValue(searchInput, '8');
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();

    expect(unblockDonateUser).not.toHaveBeenCalled();
    expect(previewAdminDonateUnblock).not.toHaveBeenCalled();
    expect(executeAdminDonateUnblock).not.toHaveBeenCalled();
    const lastParams = listAdminDonateLedgers.mock.calls.at(-1)?.[0] as URLSearchParams;
    expect(lastParams.get('q')).toBe('8');

    // 行内单人解封按钮仅对 user_blocked=true 的甲（账本 #11 / #12）渲染，未达阈值的乙（#13）无解封按钮
    const singleBtns = container.querySelectorAll<HTMLButtonElement>('[data-ledger-single-unblock]');
    expect(singleBtns.length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('[data-ledger-single-unblock="13"]')).toBeNull();
    expect(container.querySelector('[data-ledger-single-unblock="11"]')).toBeTruthy();

    // 触发单人解封确认
    unblockDonateUser.mockResolvedValue({
      unblocked: true,
      user_id: 8,
      released_violations: 3,
      exit_limit: 3,
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-ledger-single-unblock="11"]')!.click();
    });
    const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (b) => b.textContent?.trim() === '解封'
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();
    expect(unblockDonateUser).toHaveBeenCalledWith(8);
  });

  it('T12.2: keeps selected dock & matching scope action co-visible, previews deduplicated counts, disables 0-eligible execute, and executes selected unblock', async () => {
    const selectedPreview: DonateUnblockPreviewResponse = {
      scope_mode: 'selected',
      matched_ledger_count: 3,
      distinct_user_count: 2,
      eligible_user_count: 1,
      ineligible_user_count: 1,
      exit_limit: 3,
      preview_token: 'tok-selected-1',
      expires_at: '2026-12-31T00:00:00Z',
    };
    const zeroPreview: DonateUnblockPreviewResponse = {
      scope_mode: 'selected',
      matched_ledger_count: 1,
      distinct_user_count: 1,
      eligible_user_count: 0,
      ineligible_user_count: 1,
      exit_limit: 3,
      preview_token: 'tok-zero',
      expires_at: '2026-12-31T00:00:00Z',
    };
    previewAdminDonateUnblock
      .mockResolvedValueOnce(zeroPreview)
      .mockResolvedValueOnce(selectedPreview);
    executeAdminDonateUnblock.mockResolvedValue({
      succeeded_users: 1,
      skipped_users: 0,
      failed_users: 0,
      released_violations: 3,
      exit_limit: 3,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 1. 仅选乙（未达阈值，账本 #13）-> 预览返回 0 人待解封 -> 确认执行按钮必须禁用
    const betaCheckbox = container.querySelector<HTMLInputElement>(
      'input[aria-label="选择账本 #13"]'
    )!;
    await act(async () => {
      betaCheckbox.click();
    });
    // 勾选后「解封所选」与工具栏「解封匹配」双入口同时可见，且工具栏人数单位不含「条」
    const selectedBtn = document.querySelector<HTMLButtonElement>('[data-bulk-unblock-selected="true"]')!;
    const matchingBtn = container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')!;
    expect(selectedBtn).toBeTruthy();
    expect(matchingBtn).toBeTruthy();
    expect(matchingBtn.textContent).toContain('解封匹配');
    expect(matchingBtn.textContent).toContain('1 人');
    expect(matchingBtn.textContent).not.toContain('条');
    expect(selectedBtn.textContent).toContain('1 行 · 0 人待解封');

    await act(async () => {
      selectedBtn.click();
    });
    await flush();
    expect(previewAdminDonateUnblock).toHaveBeenCalledWith({
      scope_mode: 'selected',
      ledger_ids: [13],
    });
    const zeroConfirm = document.querySelector<HTMLButtonElement>('[data-confirm-bulk-unblock="true"]')!;
    expect(zeroConfirm.disabled).toBe(true);
    expect(document.querySelector('[data-unblock-preview-modal="true"]')?.textContent).toContain('0 人达到封禁阈值');

    // 关闭弹窗，改全选 3 行（甲 2 行 + 乙 1 行）
    const cancelBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (b) => b.textContent?.trim() === '取消'
    )!;
    await act(async () => {
      cancelBtn.click();
    });

    const selectAll = container.querySelector<HTMLInputElement>('input[aria-label="全选本页账本"]')!;
    await act(async () => {
      selectAll.click();
    });
    expect(document.querySelector('[data-bulk-unblock-selected="true"]')?.textContent).toContain(
      '3 行 · 1 人待解封'
    );
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-bulk-unblock-selected="true"]')!.click();
    });
    await flush();

    expect(previewAdminDonateUnblock).toHaveBeenLastCalledWith({
      scope_mode: 'selected',
      ledger_ids: [11, 12, 13],
    });
    const modal = document.querySelector('[data-unblock-preview-modal="true"]')!;
    expect(modal.textContent).toContain('匹配账本行数');
    expect(modal.textContent).toContain('去重后用户数');
    expect(modal.textContent).toContain('实际待解封人数');
    const confirmExec = document.querySelector<HTMLButtonElement>('[data-confirm-bulk-unblock="true"]')!;
    expect(confirmExec.disabled).toBe(false);

    await act(async () => {
      confirmExec.click();
    });
    await flush();
    expect(executeAdminDonateUnblock).toHaveBeenCalledWith('tok-selected-1');
  });

  it('T12.2: executes full matching scope unblock from toolbar and enforces Q7 ?has_q=1 pause', async () => {
    const matchingPreview: DonateUnblockPreviewResponse = {
      scope_mode: 'matching',
      matched_ledger_count: 3,
      distinct_user_count: 2,
      eligible_user_count: 1,
      ineligible_user_count: 1,
      exit_limit: 3,
      preview_token: 'tok-matching-1',
      expires_at: '2026-12-31T00:00:00Z',
    };
    previewAdminDonateUnblock.mockResolvedValueOnce(matchingPreview);
    executeAdminDonateUnblock.mockResolvedValueOnce({
      succeeded_users: 1,
      skipped_users: 0,
      failed_users: 0,
      released_violations: 3,
      exit_limit: 3,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    const matchingBtn = container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')!;
    expect(matchingBtn.textContent).toContain('1 人');
    expect(matchingBtn.textContent).not.toContain('条');

    await act(async () => matchingBtn.click());
    await flush();
    expect(previewAdminDonateUnblock).toHaveBeenCalledWith({
      scope_mode: 'matching',
      filters: {},
    });

    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-confirm-bulk-unblock="true"]')!;
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => confirmBtn.click());
    await flush();
    expect(executeAdminDonateUnblock).toHaveBeenCalledWith('tok-matching-1');

    // Q7: 携带 ?has_q=1 但私密槽缺词时，范围动作与勾选全部暂停禁用
    act(() => root.unmount());
    client.clear();
    window.history.replaceState(null, '', '/admin/domain-rewards/ledger?has_q=1');
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    expect(container.querySelector('[data-search-scope-notice="true"]')).toBeTruthy();
    expect(container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')!.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="全选本页账本"]')!.disabled).toBe(true);
  });

  it('Q22 & R2-H1: clears selection on member change and marks in-flight preview stale when selectionEpoch advances mid-flight', async () => {
    let resolvePreview!: (res: DonateUnblockPreviewResponse) => void;
    previewAdminDonateUnblock.mockImplementationOnce(
      () =>
        new Promise<DonateUnblockPreviewResponse>((resolve) => {
          resolvePreview = resolve;
        })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 勾选后发起预览（保持飞行中）
    const selectAll = container.querySelector<HTMLInputElement>('input[aria-label="全选本页账本"]')!;
    await act(async () => selectAll.click());
    expect(selectAll.checked).toBe(true);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-bulk-unblock-selected="true"]')!.click();
    });

    // 飞行期后台刷新返回不同成员集合（#13 换为 #14）-> 触发 Q22 清空勾选并递增 selectionEpoch
    listAdminDonateLedgers.mockResolvedValueOnce({
      ...LEDGERS_RESPONSE,
      items: [ROW_A1, ROW_A2, { ...ROW_B1, id: 14, domain: 'target-b2.example.test' }],
    });
    await act(async () => {
      await client.invalidateQueries();
    });
    await flush();
    expect(container.querySelector<HTMLInputElement>('input[aria-label="全选本页账本"]')!.checked).toBe(false);

    // 迟到的旧预览结果落回：捕获的是旧 epoch，弹窗必须标记 stale 并禁用确认按钮
    await act(async () => {
      resolvePreview({
        scope_mode: 'selected',
        matched_ledger_count: 3,
        distinct_user_count: 2,
        eligible_user_count: 1,
        ineligible_user_count: 1,
        exit_limit: 3,
        preview_token: 'tok-stale-flight',
        expires_at: '2026-12-31T00:00:00Z',
      });
    });
    await flush();

    const modal = document.querySelector('[data-unblock-preview-modal="true"]')!;
    expect(modal).toBeTruthy();
    expect(modal.textContent).toContain('列表范围已发生变化');
    expect(document.querySelector<HTMLButtonElement>('[data-confirm-bulk-unblock="true"]')!.disabled).toBe(true);
  });

  it('T16: uses ledger summary.total (never eligible_unblock_users) for toolbar export count, respects visible columnOrder & committed filters only, opens history drawer, and enforces exports permission gate', async () => {
    const donationsExportAdmin = {
      id: 601,
      role: 'admin' as const,
      is_root: false,
      enabled: true,
      nickname: 'DonateExportAdmin',
      email: 'donate-export@example.test',
      admin_permissions: ['donations', 'exports'],
      daily_limit: 0,
      total_limit: 0,
      used_today: 0,
      total_used: 0,
      public_mailbox_created: 0,
      public_mailbox_today: 0,
      private_mailbox_created: 0,
      created_at: '2026-01-01T00:00:00Z',
    };
    const donationsOnlyAdmin = {
      ...donationsExportAdmin,
      id: 602,
      email: 'donate-only@example.test',
      admin_permissions: ['donations'],
    };

    // 预置视图偏好：隐藏 status 与 reward，并把 created 移到 user 之前（同时保留 stage/violation 可见以验证非白名单列被剔除）
    const prefKey = buildTableViewStorageKey({
      userId: donationsExportAdmin.id,
      mode: 'admin',
      tableId: 'admin-donate-ledgers',
    });
    localStorage.setItem(
      prefKey,
      JSON.stringify({
        hiddenColumnKeys: ['status', 'reward'],
        columnOrder: ['select', 'created', 'user', 'domain', 'stage', 'violation', 'reward', 'status', 'actions'],
        columnWidths: {},
        density: 'compact',
      })
    );

    client.setQueryData(queryKeys.me, { user: donationsExportAdmin });
    setSearchPrivacyUserId(donationsExportAdmin.id);

    // 关键口径校验：总账本数 37 条，但待解封人数仅 2 人（后续再验证 0 人待解封但 12 条账本仍可导出）
    listAdminDonateLedgers.mockResolvedValue({
      ...LEDGERS_RESPONSE,
      total: 37,
      total_pages: 1,
      summary: {
        ...LEDGERS_RESPONSE.summary,
        total: 37,
        distinct_users: 10,
        eligible_unblock_users: 2,
      },
      eligible_counts: {
        unblock_users: 2,
      },
    });

    const exportPosts: Array<Record<string, unknown>> = [];
    const historyGets: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        const url = String(rawUrl);
        if (url === '/api/admin/exports' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
          exportPosts.push(body);
          return Response.json(
            {
              success: true,
              data: {
                task_ref: 'admin_export_donate_1',
                export_id: 'exp-donate-1',
                accepted_at: '2026-05-01T12:00:00Z',
                row_count: 37,
                status: 'queued',
              },
            },
            { status: 202 }
          );
        }
        if (url.startsWith('/api/admin/exports?')) {
          historyGets.push(url);
          return Response.json({
            success: true,
            data: { items: [], page: 1, per_page: 20, total: 0, total_pages: 1 },
          });
        }
        return Response.json({ success: true, data: {} });
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 口径防混断言：批量解封显示「2 人」，工具栏导出显示「匹配 37 条」
    const unblockMatchingBtn = container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')!;
    const toolbarSplit = container.querySelector('[data-export-split="toolbar"]')!;
    expect(unblockMatchingBtn.textContent).toContain('2 人');
    expect(toolbarSplit).not.toBeNull();
    expect(toolbarSplit.textContent).toContain('匹配 37 条');
    expect(toolbarSplit.textContent).not.toContain('2 条');

    // 应用状态筛选并提交搜索词，随后输入未提交草稿
    const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="状态"]')!;
    act(() => statusTrigger.click());
    act(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('.select-dropdown-option'))
        .find((b) => b.textContent?.includes('用户离池'))!
        .click()
    );
    await flush();

    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setInputValue(searchInput, 'APPLIED-DONATE');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-search-submit="true"]')!.click();
    });
    await flush();

    setInputValue(searchInput, 'UNSUBMITTED-DONATE-DRAFT');
    await flush();

    // 主按钮提交 .xlsx：列序严格按可见业务列 ['created_at', 'user_email', 'domain']，排除隐藏列与 stage/violation/select/actions，不含草稿词
    await act(async () => {
      toolbarSplit.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
    });
    await flush();

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(exportPosts).toHaveLength(1);
    expect(exportPosts[0]).toMatchObject({
      resource: 'admin_donate_ledgers',
      scope_mode: 'matching',
      format: 'xlsx',
      filters: { status: 'exited_user', q: 'APPLIED-DONATE' },
      columns: ['created_at', 'user_email', 'domain'],
      page: 1,
      per_page: 50,
      sort: 'created_at',
      direction: 'desc',
    });
    expect('selected_ids' in exportPosts[0]).toBe(false);
    expect(JSON.stringify(exportPosts[0])).not.toContain('UNSUBMITTED-DONATE-DRAFT');

    // 即使 eligible_unblock_users=0（无待解封用户），只要账本 total=12 > 0，解封按钮禁用而导出按钮仍可用且显示「匹配 12 条」
    listAdminDonateLedgers.mockResolvedValueOnce({
      ...LEDGERS_RESPONSE,
      total: 12,
      summary: {
        ...LEDGERS_RESPONSE.summary,
        total: 12,
        eligible_unblock_users: 0,
      },
      eligible_counts: {
        unblock_users: 0,
      },
    });
    await act(async () => {
      await client.invalidateQueries();
    });
    await flush();

    expect(container.querySelector<HTMLButtonElement>('[data-scope-action="true"]')!.disabled).toBe(true);
    const exportPrimaryAfter = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(exportPrimaryAfter.disabled).toBe(false);
    expect(exportPrimaryAfter.textContent).toContain('匹配 12 条');

    // 打开导出记录抽屉（按 admin_donate_ledgers 过滤）
    await act(async () => {
      toolbarSplit.querySelector<HTMLButtonElement>('[data-export-menu-trigger="true"]')!.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-export-history="true"]')!.click();
    });
    await flush();
    expect(document.body.querySelector('[data-export-history-drawer="admin"]')).not.toBeNull();
    expect(historyGets.some((u) => u.includes('resource=admin_donate_ledgers'))).toBe(true);
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭抽屉"]')?.click();
    });

    // 切为仅持有 donations 权限、无 exports 权限的管理员 -> 工具栏与 Dock 均不渲染导出按钮（保留批量解封）
    act(() => {
      client.setQueryData(queryKeys.me, { user: donationsOnlyAdmin });
    });
    await flush();

    expect(container.querySelector('[data-export-split="toolbar"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[aria-label="选择账本 #11"]')!.click();
    });
    expect(document.querySelector('[data-bulk-unblock-selected="true"]')).not.toBeNull();
    expect(document.querySelector('[data-export-split="dock"]')).toBeNull();
  });

  it('T16: exports selected ledger rows alongside bulk unblock in BulkActionDock and disables export on zero-match and Q7 pause', async () => {
    const rootAdmin = {
      id: 1,
      role: 'admin' as const,
      is_root: true,
      enabled: true,
      nickname: 'Root',
      email: 'root@example.test',
      daily_limit: 0,
      total_limit: 0,
      used_today: 0,
      total_used: 0,
      public_mailbox_created: 0,
      public_mailbox_today: 0,
      private_mailbox_created: 0,
      created_at: '2026-01-01T00:00:00Z',
    };
    client.setQueryData(queryKeys.me, { user: rootAdmin });
    setSearchPrivacyUserId(rootAdmin.id);

    listAdminDonateLedgers.mockResolvedValue({
      ...LEDGERS_RESPONSE,
      page: 2,
      per_page: 50,
      total: 80,
      total_pages: 2,
      summary: {
        ...LEDGERS_RESPONSE.summary,
        total: 80,
        eligible_unblock_users: 1,
      },
    });

    const exportPosts: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string, init?: RequestInit) => {
        if (String(rawUrl) === '/api/admin/exports' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
          exportPosts.push(body);
          return Response.json(
            {
              success: true,
              data: {
                task_ref: 'admin_export_donate_sel',
                export_id: 'exp-donate-sel',
                accepted_at: '2026-05-01T12:00:00Z',
                row_count: 2,
                status: 'queued',
              },
            },
            { status: 202 }
          );
        }
        return Response.json({ success: true, data: {} });
      })
    );

    window.history.replaceState(
      null,
      '',
      '/admin/domain-rewards/ledger?page=2&pageSize=50&sort=domain&direction=asc'
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // 勾选账本 #11 与 #13，验证 BulkActionDock 同时渲染「解封所选」与「导出所选」并提交精确 selected_ids 及分页排序上下文
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[aria-label="选择账本 #11"]')!.click();
      container.querySelector<HTMLInputElement>('input[aria-label="选择账本 #13"]')!.click();
    });

    expect(document.querySelector('[data-bulk-unblock-selected="true"]')).not.toBeNull();
    const dockSplit = document.querySelector('[data-export-split="dock"]')!;
    expect(dockSplit).not.toBeNull();

    await act(async () => {
      dockSplit.querySelector<HTMLButtonElement>('[data-export-primary="true"]')!.click();
    });
    await flush();

    expect(exportPosts).toHaveLength(1);
    expect(exportPosts[0]).toMatchObject({
      resource: 'admin_donate_ledgers',
      scope_mode: 'selected',
      format: 'xlsx',
      selected_ids: ['11', '13'],
      page: 2,
      per_page: 50,
      sort: 'domain',
      direction: 'asc',
      columns: ['user_email', 'domain', 'reward_cents', 'status', 'created_at'],
    });

    // 零匹配时工具栏导出按钮禁用且不发送导出请求
    listAdminDonateLedgers.mockResolvedValue({
      ...LEDGERS_RESPONSE,
      items: [],
      page: 1,
      total: 0,
      total_pages: 1,
      summary: {
        ...LEDGERS_RESPONSE.summary,
        total: 0,
        distinct_users: 0,
        eligible_unblock_users: 0,
      },
      eligible_counts: {
        unblock_users: 0,
      },
    });
    await act(async () => {
      await client.invalidateQueries();
    });
    await flush();

    const zeroPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(zeroPrimary.disabled).toBe(true);
    await act(async () => zeroPrimary.click());
    await flush();
    expect(exportPosts).toHaveLength(1);

    // Q7 暂停态（?has_q=1 缺词）：工具栏导出按钮禁用
    listAdminDonateLedgers.mockResolvedValue(LEDGERS_RESPONSE);
    act(() => root.unmount());
    client.clear();
    client.setQueryData(queryKeys.me, { user: rootAdmin });
    window.history.replaceState(null, '', '/admin/domain-rewards/ledger?has_q=1');
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    const pausedPrimary = container.querySelector<HTMLButtonElement>(
      '[data-export-split="toolbar"] [data-export-primary="true"]'
    )!;
    expect(pausedPrimary.disabled).toBe(true);
  });
});
