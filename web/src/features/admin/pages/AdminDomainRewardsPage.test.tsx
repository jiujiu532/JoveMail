import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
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
});
