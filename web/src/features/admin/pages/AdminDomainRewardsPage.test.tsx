import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type PaginatedResponse } from '../../../api';
import { VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { AdminDomainRewardsPage } from './AdminDomainRewardsPage';
import type {
  DonateLedger,
  DonateRewardHistoryDetail,
  DonateRewardHistorySummary,
  DonateRewardSettings,
  DonateRewardSettingsUpdateInput,
} from '../../donate/types';

const fetchDonateRewardSettings = vi.fn();
const listAdminDonateLedgers = vi.fn();
const saveDonateRewardSettings = vi.fn();
const unblockDonateUser = vi.fn();
const listDonateRewardSettingsHistory = vi.fn();
const getDonateRewardSettingsHistoryVersion = vi.fn();

vi.mock('../../donate/api', () => ({
  fetchDonateRewardSettings: (...args: unknown[]) => fetchDonateRewardSettings(...args),
  listAdminDonateLedgers: (...args: unknown[]) => listAdminDonateLedgers(...args),
  saveDonateRewardSettings: (...args: unknown[]) => saveDonateRewardSettings(...args),
  unblockDonateUser: (...args: unknown[]) => unblockDonateUser(...args),
  listDonateRewardSettingsHistory: (...args: unknown[]) => listDonateRewardSettingsHistory(...args),
  getDonateRewardSettingsHistoryVersion: (...args: unknown[]) =>
    getDonateRewardSettingsHistoryVersion(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const MACHINE_V1 = JSON.stringify({
  base_cents: 103,
  base_api_calls: 101,
  base_draws: 3,
  levels: [{ name: 'first', days: 0, factor_bps: 15000 }],
  prizes: [{ id: 'empty', kind: 'empty', weight: 1 }],
});

const SETTINGS: DonateRewardSettings = {
  version: 3,
  min_stay_days: 7,
  exit_limit: 3,
  commitment_days: 30,
  repair_days: 7,
  violation_days: 90,
  revision: '3',
  machine_json: MACHINE_V1,
};

const HISTORY_LIST: { items: DonateRewardHistorySummary[] } = {
  items: [
    {
      version: 3,
      schema_version: 1,
      actor_id: 1,
      actor_email: 'root@example.test',
      saved_at: '2026-05-02T10:00:00Z',
      change_count: 1,
      changes: [{ field: 'commitment_days', before: 20, after: 30 }],
    },
    {
      version: 1,
      schema_version: 1,
      actor_id: 1,
      actor_email: 'root@example.test',
      saved_at: '2026-05-01T08:00:00Z',
      change_count: 0,
      changes: [],
    },
  ],
};

const HISTORY_V1_DETAIL: DonateRewardHistoryDetail = {
  version: 1,
  schema_version: 1,
  actor_id: 1,
  actor_email: 'root@example.test',
  saved_at: '2026-05-01T08:00:00Z',
  previous_version: null,
  snapshot: {
    min_stay_days: 5,
    commitment_days: 20,
    repair_days: 10,
    violation_days: 60,
    exit_limit: 4,
    machine_json: MACHINE_V1,
  },
  changes: [],
};

const LEDGERS: PaginatedResponse<DonateLedger> = {
  items: [
    {
      id: 4,
      user_id: 8,
      domain: 'grown.example.test',
      stage: 'junior',
      reward_cents: 100,
      reward_api_calls: 200,
      factor_bps: 10000,
      reward_eligible: true,
      min_stay_days: 7,
      commitment_days: 30,
      repair_days: 7,
      violation_days: 90,
      eligible_from: '2026-01-08T00:00:00Z',
      reward_draws: 1,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
  ],
  page: 1,
  per_page: 20,
  total: 1,
  total_pages: 1,
};

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('AdminDomainRewardsPage', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchDonateRewardSettings.mockReset();
    listAdminDonateLedgers.mockReset();
    saveDonateRewardSettings.mockReset();
    unblockDonateUser.mockReset();
    listDonateRewardSettingsHistory.mockReset();
    getDonateRewardSettingsHistoryVersion.mockReset();

    fetchDonateRewardSettings.mockResolvedValue(SETTINGS);
    listAdminDonateLedgers.mockResolvedValue(LEDGERS);
    listDonateRewardSettingsHistory.mockResolvedValue(HISTORY_LIST);
    getDonateRewardSettingsHistoryVersion.mockImplementation(async (version: number) => {
      if (version === 1) return HISTORY_V1_DETAIL;
      return {
        ...HISTORY_V1_DETAIL,
        version: 3,
        previous_version: 1,
        snapshot: {
          min_stay_days: SETTINGS.min_stay_days,
          commitment_days: SETTINGS.commitment_days,
          repair_days: SETTINGS.repair_days,
          violation_days: SETTINGS.violation_days,
          exit_limit: SETTINGS.exit_limit,
          machine_json: SETTINGS.machine_json,
        },
        changes: [{ field: 'commitment_days', before: 20, after: 30 }],
      };
    });
    client.setQueryData(queryKeys.admin.donateSettings, SETTINGS);
    client.setQueryData(queryKeys.admin.donateLedgers('all', '', 1, 20), LEDGERS);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
    vi.restoreAllMocks();
  });

  it('renders config tab by default and switches to ledgers tab without comingSoon copy', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    await flushMicrotasks();

    const configTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="config"]'
    );
    const ledgersTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="ledgers"]'
    );
    expect(configTab?.getAttribute('aria-selected')).toBe('true');
    expect(ledgersTab?.getAttribute('aria-selected')).toBe('false');
    expect(container.querySelector('h1')?.textContent).toBe('奖励配置');
    expect(container.textContent).toContain('奖励配置');
    expect(container.textContent).not.toContain('grown.example.test');
    expect(container.textContent).not.toContain('本轮只占入口');
    expect(container.textContent).not.toContain('账本稍后开放');
    // 干净态下浮动保存栏不渲染
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    await act(async () => {
      ledgersTab?.click();
    });
    await flushMicrotasks();

    expect(ledgersTab?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('h1')?.textContent).toBe('奖励账本');
    expect(container.textContent).toContain('grown.example.test');
    expect(container.textContent).toContain('初级');
    expect(container.textContent).not.toContain('junior');
    expect(container.textContent).toContain('视图');
    expect(container.querySelector('#rewards-unblock-uid')).toBeTruthy();
    expect(container.querySelector('.rewards-toolbar-stats-row')).toBeTruthy();
    expect(container.textContent).toContain('全部账本');
    expect(container.textContent).toContain('冷却中');
    expect(container.textContent).toContain('已入账');
    expect(container.textContent).toContain('已退池');
  });

  it('shows live yuan/multiplier conversions and loads starter prizes from empty prize pool stage', async () => {
    const emptyPoolSettings: DonateRewardSettings = {
      ...SETTINGS,
      machine_json: JSON.stringify({
        base_cents: 103,
        base_api_calls: 101,
        base_draws: 3,
        levels: [{ name: 'first', days: 0, factor_bps: 15000 }],
        prizes: [],
      }),
    };
    fetchDonateRewardSettings.mockResolvedValue(emptyPoolSettings);
    client.setQueryData(queryKeys.admin.donateSettings, emptyPoolSettings);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    expect(container.textContent).toContain('≈ ¥1.03');
    expect(container.textContent).toContain('1.50×');
    expect(container.querySelector('.rewards-prize-empty')).toBeTruthy();
    expect(container.querySelector('.rewards-validation-bar[role="alert"]')).toBeTruthy();

    const loadStarterBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '载入推荐示例奖池'
    );
    expect(loadStarterBtn).toBeTruthy();

    await act(async () => {
      loadStarterBtn!.click();
    });

    expect(container.querySelectorAll('.rewards-pool-row').length).toBe(3);
    expect(container.querySelector('.rewards-validation-bar')).toBeNull();
    expect(container.textContent).toContain('≈ ¥1.00');
  });

  it('fills templates without saving, collapses floating save bar when reverted, and submits expected_version', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    saveDonateRewardSettings.mockResolvedValue({
      ...SETTINGS,
      version: 4,
      revision: '4',
      min_stay_days: 15,
      commitment_days: 90,
      repair_days: 3,
      violation_days: 180,
      exit_limit: 2,
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });
    const click = async (label: string) => {
      const btn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === label
      );
      expect(btn, label).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
    };

    expect(container.textContent).toContain('155 / 151 / 4');
    // 1. 填入「宽松型」-> 浮动保存栏浮现 + 离开触发拦截
    await click('宽松型');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();
    const blockedLeave = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/overview',
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(blockedLeave);
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(blockedLeave.defaultPrevented).toBe(true);

    // 2. 填回与基线完全相同的「均衡型」-> 浮动保存栏自动收起且离开守卫自动解除
    confirmSpy.mockClear();
    await click('均衡型');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();
    const cleanLeave = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/overview',
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(cleanLeave);
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(cleanLeave.defaultPrevented).toBe(false);

    // 3. 填入「严格型」并保存 -> 携带 expected_version=3 提交
    await click('严格型');
    expect(saveDonateRewardSettings).not.toHaveBeenCalled();
    await click('保存奖励配置');
    await flushMicrotasks();

    expect(saveDonateRewardSettings).toHaveBeenCalledOnce();
    expect(saveDonateRewardSettings).toHaveBeenCalledWith({
      expected_version: 3,
      min_stay_days: 15,
      commitment_days: 90,
      repair_days: 3,
      violation_days: 180,
      exit_limit: 2,
      machine_json: MACHINE_V1,
    });
    // 保存成功后刷新基线到 v4 并自动收起浮动栏
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();
    expect(container.querySelector('.rewards-version-badge')?.textContent).toBe('v4');
  });

  it('uses shared SelectDropdown, Switch and dual-mode SegmentedTabs without native select or checkbox', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    expect(container.querySelectorAll('select').length).toBe(0);
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    expect(container.querySelector('[role="combobox"]')).toBeTruthy();

    const prizeSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(prizeSwitch?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      prizeSwitch?.click();
    });
    expect(container.textContent).toContain('未保存更改');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('至少启用一个');

    const jsonTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="json"]'
    );
    expect(jsonTab).toBeTruthy();
    await act(async () => {
      jsonTab?.click();
    });
    expect(container.querySelector('textarea.rewards-json-textarea')).toBeTruthy();
  });

  it('preserves both template selection and added prize when clicked synchronously in the same tick', async () => {
    saveDonateRewardSettings.mockResolvedValue({ ...SETTINGS, version: 4, revision: '4' });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    const findButton = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

    const relaxedBtn = findButton('宽松型');
    const addPrizeBtn = findButton('新增奖品');
    expect(relaxedBtn).toBeTruthy();
    expect(addPrizeBtn).toBeTruthy();

    await act(async () => {
      relaxedBtn!.click();
      addPrizeBtn!.click();
    });

    expect(
      Array.from(container.querySelectorAll('input[type="number"]'))
        .slice(0, 5)
        .map((e) => (e as HTMLInputElement).value)
    ).toEqual(['3', '15', '14', '30', '5']);
    expect(container.querySelectorAll('.rewards-pool-row').length).toBe(2);

    const saveBtn = findButton('保存奖励配置');
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });
    await flushMicrotasks();

    expect(saveDonateRewardSettings).toHaveBeenCalledOnce();
    const submitted = saveDonateRewardSettings.mock.calls[0][0] as DonateRewardSettingsUpdateInput;
    expect(submitted.expected_version).toBe(3);
    expect(JSON.parse(submitted.machine_json).prizes).toHaveLength(2);
  });

  it('focuses first invalid field without sending request, keeps draft on error, and handles 409 VERSION_CONFLICT', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    const commitmentInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="commitment_days"]'
    )!;
    // 设置最低承诺天数(2) < 冷静期(7) -> 校验拦截并聚焦到 commitment_days，零网络请求
    setInputValue(commitmentInput, '2');
    const saveBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '保存奖励配置'
      )!;
    await act(async () => {
      saveBtn().click();
    });
    expect(saveDonateRewardSettings).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(commitmentInput);
    expect(container.textContent).toContain('最低承诺天数不能小于冷静期天数');

    // 修正为 45，先模拟 500 保存失败 -> 保留本地草稿
    setInputValue(commitmentInput, '45');
    saveDonateRewardSettings.mockRejectedValueOnce(new Error('server unavailable'));
    await act(async () => {
      saveBtn().click();
    });
    await flushMicrotasks();
    expect(commitmentInput.value).toBe('45');
    expect(container.textContent).toContain('保存失败，草稿已保留');

    // 模拟 409 VERSION_CONFLICT -> 展示冲突差异面板并保留本地草稿 45
    const latestV4: DonateRewardSettings = {
      ...SETTINGS,
      version: 4,
      revision: '4',
      repair_days: 12,
      commitment_days: 30,
    };
    saveDonateRewardSettings.mockRejectedValueOnce(
      new ApiError('conflict', 409, {
        httpStatus: 409,
        code: VERSION_CONFLICT_CODE,
        data: { current_version: 4, latest: latestV4 },
      })
    );
    await act(async () => {
      saveBtn().click();
    });
    await flushMicrotasks();

    const conflictPanel = container.querySelector('[data-settings-conflict="true"]');
    expect(conflictPanel).toBeTruthy();
    expect(conflictPanel?.textContent).toContain('v4');
    expect(conflictPanel?.textContent).toContain('45');
    expect(commitmentInput.value).toBe('45');

    // 点击「保留草稿并基于 v4 重试」-> 基线更新至 v4，保留本地 commitment_days=45，再次保存发送 expected_version=4
    const rebaseBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保留草稿并基于 v4 重试')
    )!;
    await act(async () => {
      rebaseBtn.click();
    });
    expect(container.querySelector('[data-settings-conflict="true"]')).toBeNull();
    expect(commitmentInput.value).toBe('45');

    saveDonateRewardSettings.mockResolvedValueOnce({ ...latestV4, version: 5, commitment_days: 45 });
    await act(async () => {
      saveBtn().click();
    });
    await flushMicrotasks();
    expect(saveDonateRewardSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expected_version: 4,
        commitment_days: 45,
      })
    );
  });

  it('opens history drawer, confirms before overwriting dirty draft, loads v1 without publishing, and saves with restored_from_version', async () => {
    saveDonateRewardSettings.mockResolvedValue({
      ...HISTORY_V1_DETAIL.snapshot,
      version: 4,
      revision: '4',
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    // 先制造本地未保存修改，测试有脏稿时载入历史先弹确认框
    const minStayInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="min_stay_days"]'
    )!;
    setInputValue(minStayInput, '9');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();

    // 打开版本历史抽屉
    const historyBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '版本历史'
    )!;
    await act(async () => {
      historyBtn.click();
    });
    await flushMicrotasks();

    const drawer = document.querySelector('[data-history-scope="donate_rewards"]');
    expect(drawer).toBeTruthy();
    expect(listDonateRewardSettingsHistory).toHaveBeenCalled();

    // 选择 v1
    const v1Option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (btn) => btn.textContent?.includes('v1')
    )!;
    await act(async () => {
      v1Option.click();
    });
    await flushMicrotasks();
    expect(getDonateRewardSettingsHistoryVersion).toHaveBeenCalledWith(1);

    // 点击「载入到草稿」-> 因为有脏稿，弹出 ConfirmModal 二次确认
    const loadBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '载入到草稿'
    )!;
    await act(async () => {
      loadBtn.click();
    });
    const confirmModal = document.querySelector('[role="alertdialog"]');
    expect(confirmModal).toBeTruthy();
    expect(confirmModal?.textContent).toContain('覆盖当前未保存草稿');

    const confirmBtn = Array.from(confirmModal!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '确认载入草稿'
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    await flushMicrotasks();

    // 载入 v1 到草稿后：绝不触发自动保存，线上版本号仍保持 v3，表单值变为 v1 (min_stay_days=5, commitment_days=20)
    expect(saveDonateRewardSettings).not.toHaveBeenCalled();
    expect(container.querySelector('.rewards-version-badge')?.textContent).toBe('v3');
    expect(minStayInput.value).toBe('5');
    expect(container.textContent).toContain('已载入历史版本 v1 到草稿（未发布）');

    // 手动点击保存 -> 以当前基线 expected_version=3 + restored_from_version=1 提交
    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '保存奖励配置'
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();

    expect(saveDonateRewardSettings).toHaveBeenCalledOnce();
    expect(saveDonateRewardSettings).toHaveBeenCalledWith({
      expected_version: 3,
      restored_from_version: 1,
      min_stay_days: 5,
      commitment_days: 20,
      repair_days: 10,
      violation_days: 60,
      exit_limit: 4,
      machine_json: MACHINE_V1,
    });
  });

  it('keeps form mode when clearing numeric machine fields, shows JSON-mode semantic validation with focus fallback, disables live history load, and guards clean form submit', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    // 1. 干净态提交表单不触发保存
    const form = container.querySelector<HTMLFormElement>('form.rewards-v43-form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(saveDonateRewardSettings).not.toHaveBeenCalled();

    // 2. 清空 base_cents（位于 machine_json 内）不应把用户踢进 JSON 报错模式，保存时定位聚焦并拦截请求
    const baseCentsInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="base_cents"]'
    )!;
    setInputValue(baseCentsInput, '');
    expect(container.querySelector('textarea.rewards-json-textarea')).toBeNull();
    expect(baseCentsInput.value).toBe('');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();

    const saveBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '保存奖励配置'
      )!;
    await act(async () => {
      saveBtn().click();
    });
    expect(saveDonateRewardSettings).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(baseCentsInput);
    expect(container.textContent).toContain('有效整数');

    // 重新输入合法数值 103 回到基线 -> 浮动栏自动收起
    setInputValue(baseCentsInput, '103');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    // 3. 切换到 JSON 模式写入语义非法配置（三项基础奖励全 0）-> 展示 JSON 语义报错且聚焦回退到 JSON 文本框
    const jsonTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="json"]'
    )!;
    await act(async () => {
      jsonTab.click();
    });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-settings-field="machine_json"]'
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        JSON.stringify({
          base_cents: 0,
          base_api_calls: 0,
          base_draws: 0,
          levels: [{ name: 'first', days: 0, factor_bps: 15000 }],
          prizes: [{ id: 'empty', kind: 'empty', weight: 1 }],
        })
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      saveBtn().click();
    });
    expect(saveDonateRewardSettings).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(textarea);
    expect(container.querySelector('[data-json-errors="true"]')?.textContent).toContain(
      '至少一项须大于 0'
    );

    // 4. 历史抽屉中选中当前线上版本 v3 时「已是当前线上版本」按钮禁用
    const historyBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '版本历史'
    )!;
    await act(async () => {
      historyBtn.click();
    });
    await flushMicrotasks();
    await flushMicrotasks();

    const liveLoadBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '已是当前线上版本'
    );
    expect(liveLoadBtn).toBeTruthy();
    expect(liveLoadBtn?.disabled).toBe(true);
  });

  it('clears rawNumericDrafts when switching to JSON mode and editing valid JSON so save succeeds', async () => {
    const validJson = JSON.stringify({
      base_cents: 250,
      base_api_calls: 0,
      base_draws: 0,
      levels: [{ name: 'first', days: 0, factor_bps: 15000 }],
      prizes: [{ id: 'empty', kind: 'empty', weight: 1 }],
    });
    saveDonateRewardSettings.mockResolvedValueOnce({
      ...SETTINGS,
      version: 4,
      revision: '4',
      machine_json: validJson,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    // 表单模式清空 base_cents，写入 rawNumericDrafts
    const baseCentsInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="base_cents"]'
    )!;
    setInputValue(baseCentsInput, '');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();

    // 切入 JSON 模式并编辑为合法 JSON -> 应自动清理残留的 rawNumericDrafts.base_cents
    const jsonTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][data-segmented-tab-value="json"]'
    )!;
    await act(async () => {
      jsonTab.click();
    });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-settings-field="machine_json"]'
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        validJson
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '保存奖励配置'
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();

    expect(saveDonateRewardSettings).toHaveBeenCalledOnce();
    expect(saveDonateRewardSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        expected_version: 3,
        machine_json: validJson,
      })
    );
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();
  });

  it('clears stale prize rawNumericDrafts on row deletion and prize kind switch', async () => {
    saveDonateRewardSettings.mockImplementation(async (input: DonateRewardSettingsUpdateInput) => ({
      ...SETTINGS,
      ...input,
      version: 4,
      revision: '4',
    }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AdminDomainRewardsPage />
        </QueryClientProvider>
      );
    });

    // 1. 新增第 2 个奖品并清空其权重框，随后删除该行 -> 残留键应被清理，页面应回到无脏态（浮动保存栏收起）
    const addPrizeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '新增奖品'
    )!;
    await act(async () => {
      addPrizeBtn.click();
    });

    const secondWeightInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="prize-1-weight"]'
    )!;
    setInputValue(secondWeightInput, '');
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeTruthy();

    const removeSecondPrizeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="移除奖项 p2"]'
    )!;
    await act(async () => {
      removeSecondPrizeBtn.click();
    });
    expect(container.querySelector('[data-settings-save-bar="true"]')).toBeNull();

    // 2. 将第 1 个奖品切为 balance、清空余额面值框，再切回 api_calls 并填写合法次数 -> 残留 prize-0-cents 被清理且可正常保存
    const openKindMenu = async () => {
      const trigger = container.querySelector<HTMLButtonElement>(
        '[role="combobox"][aria-label="奖项 empty 类型"]'
      )!;
      await act(async () => {
        trigger.click();
      });
    };
    const pickKindOption = async (label: string) => {
      await openKindMenu();
      const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
        (btn) => btn.textContent?.includes(label)
      )!;
      await act(async () => {
        option.click();
      });
    };

    await pickKindOption('余额（分）');
    const centsInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="prize-0-cents"]'
    )!;
    setInputValue(centsInput, '');

    await pickKindOption('API 次数');
    const callsInput = container.querySelector<HTMLInputElement>(
      '[data-settings-field="prize-0-api_calls"]'
    )!;
    setInputValue(callsInput, '50');

    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '保存奖励配置'
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();

    expect(saveDonateRewardSettings).toHaveBeenCalledOnce();
    const submitted = saveDonateRewardSettings.mock.calls[0][0] as DonateRewardSettingsUpdateInput;
    const parsedMachine = JSON.parse(submitted.machine_json);
    expect(parsedMachine.prizes).toEqual([
      expect.objectContaining({ id: 'empty', kind: 'api_calls', api_calls: 50, weight: 1 }),
    ]);
  });
});
