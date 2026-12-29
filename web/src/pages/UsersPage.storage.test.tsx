import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../api';
import { useAppStore } from '../store';
import { UsersPage } from './UsersPage';
import { EditUserDialog } from './EditUserDialog';
import { buildUpdatePayload, formFromUser } from './userFormHelpers';
import zhCN from '../locales/zh-CN';

const owner: User = {
  id: 1, email: 'owner@example.test', nickname: 'Owner', enabled: true, email_verified: true, role: 'admin', is_root: true,
  daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0, public_mailbox_created: 0,
  public_mailbox_today: 0, private_mailbox_created: 0, created_at: '2026-12-13T00:00:00Z'
};
const saved = {
  version: 1,
  public_domain_mailbox_limit: 5, user_daily_public_mailbox_limit: 0,
  require_public_domain_for_quota: false, enable_user_onboarding: true,
  storage_warn_percent: 0, storage_warn_message: '旧提示'
};
const success = (data: unknown) => Response.json({ success: true, data });

function input(field: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('UsersPage storage warnings', () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  let current: typeof saved;
  let users: User[];
  const updates = vi.fn<(data: Partial<typeof saved>) => Response>();
  const userPatches = vi.fn<(id: string, data: Record<string, unknown>) => Response>();
  const request = vi.fn(async (path: string, init: RequestInit) => {
    if (path === '/api/plans') return success({ plans: [] });
    if (path.startsWith('/api/admin/users?')) return success({ plan_options: [{ id: 3, name: 'Award', code: 'pro' }], items: users, total: users.length, page: 1, total_pages: 1 });
    if (path.startsWith('/api/admin/users/') && init.method === 'PATCH') {
      const id = path.slice('/api/admin/users/'.length);
      return userPatches(id, JSON.parse(String(init.body)));
    }
    if (path === '/api/admin/quota-settings') {
      if (init.method === 'PATCH') return updates(JSON.parse(String(init.body)));
      return success(current);
    }
    throw new Error('Unexpected request');
  });
  const field = (label: string) => Array.from(container.querySelectorAll('label')).find((node) => node.textContent === label)?.control as HTMLInputElement;
  const save = () => container.querySelector<HTMLButtonElement>('.quota-settings-header button.btn-secondary')!;
  const render = async (user: User) => {
    await act(async () => root.render(<QueryClientProvider client={client}><UsersPage currentUser={user} /></QueryClientProvider>));
    await settle();
  };

  beforeEach(() => {
    users = [];
    current = { ...saved };
    updates.mockReset().mockImplementation((payload) => {
      const { expected_version: _expectedVersion, ...rest } = payload as Partial<typeof saved> & { expected_version?: number };
      current = { ...current, ...rest, version: current.version + 1 };
      return success(current);
    });
    userPatches.mockReset().mockImplementation((id, payload) => {
      const matched = users.find((item) => String(item.id) === id);
      const next = matched ? { ...matched, ...payload } : payload;
      users = users.map((item) => (String(item.id) === id ? (next as User) : item));
      return success(next);
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', request.mockClear());
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  it('filters by effective membership and never sends plan_id or plan_expires_at in profile update payload', async () => {
    const target: User = {
      ...owner,
      id: 2,
      role: 'user',
      is_root: false,
      plan_id: 2,
      plan_name: 'Manual',
      plan_expires_at: '2029-06-01T00:00:00Z',
      effective_plan_id: 3,
      effective_plan_name: 'Award',
      effective_plan_expires_at: '2030-12-12T00:00:00Z',
      effective_benefit_id: 19,
      has_permanent_base: true
    };
    users = [target];
    await render(owner);
    expect(container.querySelector('.users-plan-cell')?.textContent).toContain('Award');
    expect(container.textContent).toContain('会员权益');
    const form = formFromUser(target);
    expect(form).not.toHaveProperty('plan_id');
    expect(form).not.toHaveProperty('plan_expires_at');
    const payload = buildUpdatePayload({ ...form, nickname: 'Changed' }, target);
    expect(payload).toEqual({
      nickname: 'Changed',
      enabled: true,
      quota_overrides: []
    });
    expect(payload).not.toHaveProperty('daily_limit');
    expect(payload).not.toHaveProperty('total_limit');
    expect(payload).not.toHaveProperty('plan_id');
    expect(payload).not.toHaveProperty('plan_expires_at');
    expect(payload).not.toHaveProperty('role');
    expect(payload).not.toHaveProperty('admin_permissions');
    act(() => container.querySelector<HTMLButtonElement>('.users-filters [aria-label="全部套餐"]')!.click());
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    await act(async () => options.find(node => node.textContent === 'Award')!.click());
    await settle();
    expect(request.mock.calls.some(([path]) => path.includes('plan_id=3'))).toBe(true);
    window.history.replaceState({}, '', '#/users');
  });

  it('shows combined domain box usage without the unrelated API call limit', async () => {
    users = [{ ...owner, id: 2, email: 'member@example.test', role: 'user', is_root: false,
      public_mailbox_today: 11, domain_mailbox_today: 37, daily_limit: 957 }];
    await render(owner);
    expect(container.textContent).toContain('member@example.test');
    expect(container.textContent).toContain('37');
    expect(container.textContent).not.toContain('/957');
  });

  it('reads the disabled value and saves only the edited alert fields, including zero and an empty template', async () => {
    await render(owner);
    expect(field('用户每日公开域名建箱额度')).toBeUndefined();
    expect(field('公开域名邮箱上限').value).toBe('5');
    const percent = field('存储告警阈值（%）');
    const message = field('存储告警文案');
    expect(percent.value).toBe('0');
    expect(message.value).toBe('旧提示');
    expect(save().disabled).toBe(true);
    for (const invalid of ['101', '-1', '2.5', '']) {
      input(percent, invalid);
      expect(save().disabled).toBe(true);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('0 到 100');
    }
    input(percent, '100');
    input(message, '用量达到 {percent}%');
    expect(updates).not.toHaveBeenCalled();
    await act(async () => save().click());
    await settle();
    expect(updates).toHaveBeenCalledWith({
      expected_version: 1,
      storage_warn_percent: 100,
      storage_warn_message: '用量达到 {percent}%'
    });
    expect(save().disabled).toBe(true);
    expect(percent.value).toBe('100');
    input(percent, '0');
    input(message, '');
    await act(async () => save().click());
    await settle();
    expect(updates).toHaveBeenLastCalledWith({
      expected_version: 2,
      storage_warn_percent: 0,
      storage_warn_message: ''
    });
    expect(request.mock.calls.filter(([path, init]) => path === '/api/admin/quota-settings' && init.method !== 'PATCH')).toHaveLength(3);
  });

  it('keeps the draft after a rejected save and does not retry the write automatically', async () => {
    updates.mockImplementationOnce(() => Response.json({ success: false, error: 'conflict' }, { status: 409 }));
    await render(owner);
    input(field('存储告警阈值（%）'), '85');
    await act(async () => save().click());
    await settle();
    expect(field('存储告警阈值（%）').value).toBe('85');
    expect(save().disabled).toBe(false);
    expect(updates).toHaveBeenCalledTimes(1);
    expect(updates).toHaveBeenCalledWith({ expected_version: 1, storage_warn_percent: 85 });
  });

  it('offers both per-order limits and a separate monthly credit override without direct plan assignment selectors', async () => {
    const submit = vi.fn();
    const onManageEntitlements = vi.fn();
    const target: User = {
      ...owner,
      id: 2,
      role: 'user',
      is_root: false,
      plan_id: 2,
      plan_expires_at: '2029-05-01T00:00:00Z',
      effective_plan_id: 3,
      effective_plan_name: 'Pro',
      effective_benefit_id: 14,
      has_permanent_base: true,
      quota_overrides: [
        { dimension: 'domain_mailbox_batch', limit: 4 },
        { dimension: 'advanced_lease_batch', limit: 2 }
      ]
    };
    await act(async () => root.render(<QueryClientProvider client={client}>
      <EditUserDialog
        currentUser={owner}
        user={target}
        isPending={false}
        onClose={() => {}}
        onSubmit={submit}
        onManageEntitlements={onManageEntitlements}
      />
    </QueryClientProvider>));
    await settle();
    const dialog = document.querySelector('.user-form')!;
    // 不再渲染旧的直接指派套餐下拉框与指派到期时间选择器
    expect(dialog.querySelector(`[aria-label="${zhCN.users.planAssign}"]`)).toBeNull();
    expect(dialog.querySelector(`[aria-label="${zhCN.users.planExpires}"]`)).toBeNull();
    expect(dialog.textContent).toContain('Pro');
    expect(dialog.textContent).toContain('权益 #14');
    expect(dialog.textContent).toContain('含永久底座');
    expect(dialog.textContent).toContain(zhCN.pricing.dimension.domainMailboxBatch);
    expect(dialog.textContent).toContain(zhCN.pricing.dimension.advancedLeaseBatch);
    act(() => dialog.querySelector<HTMLButtonElement>('.user-override-header button.btn-ghost')!.click());
    act(() => dialog.querySelectorAll<HTMLButtonElement>('[aria-label="覆盖维度"]')[2].click());
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.map(node => node.textContent)).not.toContain(zhCN.pricing.dimension.publicMailboxDaily);
    act(() => options.find(node => node.textContent?.includes('公共域名每月免费建箱'))!.click());
    expect(dialog.querySelector<HTMLInputElement>(`[aria-label="${zhCN.users.monthlyOverrideLimit}"]`)?.value).toBe('0');
    act(() => dialog.querySelector<HTMLButtonElement>('[type=submit]')!.click());
    const submittedPayload = buildUpdatePayload(submit.mock.calls[0][0], target);
    expect(submittedPayload).not.toHaveProperty('daily_limit');
    expect(submittedPayload).not.toHaveProperty('total_limit');
    expect(submittedPayload).not.toHaveProperty('plan_id');
    expect(submittedPayload).not.toHaveProperty('plan_expires_at');
    expect(submittedPayload.quota_overrides).toMatchObject([
      ...target.quota_overrides!, { dimension: 'domain_free_monthly', limit: 0 }
    ]);
  });

  it('omits unchanged daily_limit and total_limit when editing nickname, and includes daily_limit only when explicitly changed', async () => {
    const member: User = {
      ...owner,
      id: 2,
      email: 'legacy@example.test',
      nickname: 'Legacy',
      role: 'user',
      is_root: false,
      daily_limit: 1000,
      total_limit: 5000
    };
    users = [member];
    await render(owner);

    // 1. 打开编辑弹窗仅改 nickname，PATCH 请求体不得携带未修改的 daily_limit / total_limit 或会员字段
    const editButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === zhCN.users.edit
    )!;
    await act(async () => editButton.click());
    await settle();

    const dialog = document.querySelector('.user-edit-modal')!;
    const nicknameInput = dialog.querySelector<HTMLInputElement>('input[autocomplete="nickname"]')!;
    input(nicknameInput, 'LegacyRenamed');
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();

    expect(userPatches).toHaveBeenCalledTimes(1);
    expect(userPatches.mock.calls[0][0]).toBe('2');
    const firstPatch = userPatches.mock.calls[0][1];
    expect(firstPatch).toEqual({
      nickname: 'LegacyRenamed',
      enabled: true,
      quota_overrides: []
    });
    expect(firstPatch).not.toHaveProperty('daily_limit');
    expect(firstPatch).not.toHaveProperty('total_limit');
    expect(firstPatch).not.toHaveProperty('plan_id');
    expect(firstPatch).not.toHaveProperty('plan_expires_at');
    expect(firstPatch).not.toHaveProperty('role');
    expect(firstPatch).not.toHaveProperty('admin_permissions');

    // 2. 再次打开编辑弹窗显式修改 daily_limit，仅携带改动后的 daily_limit
    const editButtonAgain = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === zhCN.users.edit
    )!;
    await act(async () => editButtonAgain.click());
    await settle();

    const dialog2 = document.querySelector('.user-edit-modal')!;
    const limitInputs = dialog2.querySelectorAll<HTMLInputElement>('.user-limit-grid input[type="number"]');
    input(limitInputs[0], '2500');
    await act(async () => dialog2.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await settle();

    expect(userPatches).toHaveBeenCalledTimes(2);
    const secondPatch = userPatches.mock.calls[1][1];
    expect(secondPatch).toEqual({
      nickname: 'LegacyRenamed',
      enabled: true,
      daily_limit: 2500,
      quota_overrides: []
    });
    expect(secondPatch).not.toHaveProperty('total_limit');
    expect(secondPatch).not.toHaveProperty('plan_id');
    expect(secondPatch).not.toHaveProperty('plan_expires_at');

    // 3. 显式清零（1000 -> 0）时包含 daily_limit: 0；未传 original 时仅非零值兼容携带
    const cleared = buildUpdatePayload({ ...formFromUser(member), daily_limit: '0' }, member);
    expect(cleared.daily_limit).toBe(0);
    expect(cleared).not.toHaveProperty('total_limit');

    const compatWithoutOriginal = buildUpdatePayload({ ...formFromUser(member), daily_limit: '300', total_limit: '0' });
    expect(compatWithoutOriginal.daily_limit).toBe(300);
    expect(compatWithoutOriginal).not.toHaveProperty('total_limit');
  });

  it('does not query or render root settings or entitlement management for a delegated user manager', async () => {
    users = [{ ...owner, id: 2, email: 'member@example.test', role: 'user', is_root: false }];
    await render({ ...owner, id: 3, is_root: false, admin_permissions: ['users'] });
    expect(container.querySelector('.quota-settings-panel')).toBeNull();
    expect(container.textContent).not.toContain('会员权益');
    expect(request.mock.calls.some(([path]) => path === '/api/admin/quota-settings')).toBe(false);
    expect(request.mock.calls.some(([path]) => path.includes('/entitlements'))).toBe(false);
  });
});
