import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  resetConsoleContractMismatch,
  type User
} from '../../../api';
import { useAppStore } from '../../../store';
import { AdminPermissionsDialog } from './AdminPermissionsDialog';

const member: User = {
  id: 2,
  email: 'member@example.test',
  nickname: 'Member',
  enabled: true,
  email_verified: true,
  role: 'user',
  authz_revision: 5,
  daily_limit: 0,
  total_limit: 0,
  used_today: 0,
  total_used: 0,
  public_mailbox_created: 0,
  public_mailbox_today: 0,
  private_mailbox_created: 0,
  created_at: '2026-12-13T00:00:00Z'
};
const owner: User = { ...member, id: 1, role: 'admin', is_root: true, email: 'owner@example.test' };
const manager: User = { ...member, id: 3, role: 'admin', authz_revision: 3, admin_permissions: ['users', 'exports'] };

describe('AdminPermissionsDialog', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const onSaved = vi.fn();
  const request = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
  const save = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const switchByLabel = (label: string) =>
    document.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`);

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', request.mockReset());
    resetConsoleContractMismatch();
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient();
    onSaved.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    resetConsoleContractMismatch();
    vi.unstubAllGlobals();
  });

  function render(
    actor: User,
    target: User,
    options?: { onReloadTarget?: () => Promise<User | null | void> }
  ) {
    act(() => root.render(
      <QueryClientProvider client={client}>
        <AdminPermissionsDialog
          actor={actor}
          target={target}
          onClose={vi.fn()}
          onSaved={onSaved}
          onReloadTarget={options?.onReloadTarget}
        />
      </QueryClientProvider>
    ));
  }

  async function submit() {
    await act(async () => save().click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const [path, init] = request.mock.calls.at(-1)!;
    return {
      path,
      method: init.method,
      contractHeader: new Headers(init.headers).get(CONSOLE_CONTRACT_HEADER),
      body: JSON.parse(String(init.body))
    };
  }

  it('does not offer delegation to account managers or for the owner or self', () => {
    render(manager, member);
    expect(save()).toBeNull();
    render(owner, owner);
    expect(save()).toBeNull();
    render(owner, { ...member, id: owner.id });
    expect(save()).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('requires an active verified member before granting access', () => {
    render(owner, { ...member, email_verified: false });
    expect(switchByLabel('审计日志')).toBeNull();
    expect(save().disabled).toBe(true);
    render(owner, { ...member, enabled: false });
    expect(switchByLabel('审计日志')).toBeNull();
    expect(save().disabled).toBe(true);
  });

  it('blocks exports-only grants and supports transactions + exports via PUT authorization with revision', async () => {
    request.mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, member);

    const exportsSwitch = switchByLabel('数据导出')!;
    const transactionsSwitch = switchByLabel('查看资金流水')!;
    expect(exportsSwitch.disabled).toBe(true);
    expect(save().disabled).toBe(true);

    // 勾选业务权限后才开放数据导出；再取消最后一项业务权限会联动清除数据导出。
    act(() => transactionsSwitch.click());
    expect(exportsSwitch.disabled).toBe(false);
    act(() => exportsSwitch.click());
    expect(exportsSwitch.getAttribute('aria-checked')).toBe('true');

    act(() => transactionsSwitch.click());
    expect(exportsSwitch.getAttribute('aria-checked')).toBe('false');
    expect(exportsSwitch.disabled).toBe(true);
    expect(save().disabled).toBe(true);

    // 重新勾选 transactions + exports 并提交。
    act(() => transactionsSwitch.click());
    act(() => exportsSwitch.click());
    expect(save().disabled).toBe(false);

    expect(await submit()).toEqual({
      path: '/api/admin/users/2/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'admin',
        admin_permissions: ['transactions', 'exports'],
        expected_authz_revision: 5,
        confirm_demote: false
      }
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('invalidates users, blocks stale revision resubmission, and reloads latest state on 409 VERSION_CONFLICT', async () => {
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const latestMember: User = {
      ...member,
      role: 'admin',
      authz_revision: 6,
      admin_permissions: ['orders']
    };
    const onReloadTarget = vi.fn(async () => latestMember);

    request
      .mockResolvedValueOnce(Response.json({ success: false, error: 'authorization changed, reload before editing', code: 'VERSION_CONFLICT' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, member, { onReloadTarget });

    const audit = switchByLabel('审计日志')!;
    act(() => audit.click());

    expect(await submit()).toEqual({
      path: '/api/admin/users/2/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'admin',
        admin_permissions: ['audit'],
        expected_authz_revision: 5,
        confirm_demote: false
      }
    });

    // 冲突后立即失效 ['users']，保留草稿，禁用旧修订号直接重提，并展示重载按钮。
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['users'] });
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('修订号冲突');
    expect(audit.getAttribute('aria-checked')).toBe('true');
    expect(save().disabled).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();

    // 尝试再次点击保存按钮或触发 submit，零新增网络请求。
    await act(async () => save().click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(request).toHaveBeenCalledTimes(1);

    // 点击「重新加载最新状态」后，同步最新权限与修订号并重置错误态。
    const reloadBtn = document.querySelector<HTMLButtonElement>('[data-reload-target="true"]')!;
    expect(reloadBtn).not.toBeNull();
    expect(reloadBtn.textContent).toContain('重新加载最新状态');

    await act(async () => reloadBtn.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(onReloadTarget).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(switchByLabel('订单审核')?.getAttribute('aria-checked')).toBe('true');
    expect(switchByLabel('审计日志')?.getAttribute('aria-checked')).toBe('false');
    expect(save().disabled).toBe(true);

    // 核对最新状态后增勾审计日志，携带新修订号 6 提交成功。
    act(() => switchByLabel('审计日志')!.click());
    expect(save().disabled).toBe(false);
    expect(await submit()).toEqual({
      path: '/api/admin/users/2/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'admin',
        admin_permissions: ['orders', 'audit'],
        expected_authz_revision: 6,
        confirm_demote: false
      }
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('distinguishes non-VERSION_CONFLICT 409 from revision conflict and keeps submit retryable', async () => {
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    request
      .mockResolvedValueOnce(Response.json({ success: false, error: 'account locked', code: 'ACCOUNT_LOCKED' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, member);

    const audit = switchByLabel('审计日志')!;
    act(() => audit.click());
    await submit();

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).not.toContain('修订号冲突');
    expect(document.querySelector('[data-reload-target="true"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['users'] });
    expect(save().disabled).toBe(false);

    await submit();
    expect(request).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('syncs updated target prop when reloading without onReloadTarget callback and handles missing/failed reload', async () => {
    request
      .mockResolvedValueOnce(Response.json({ success: false, error: 'stale', code: 'VERSION_CONFLICT' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, member);
    act(() => switchByLabel('审计日志')!.click());
    await submit();
    expect(save().disabled).toBe(true);

    // 父组件刷新列表传入新修订号，但弹窗在用户未点击重载前仍保留冲突告警与草稿不闪丢。
    const refreshedMember: User = { ...member, authz_revision: 7, admin_permissions: [] };
    render(owner, refreshedMember);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('修订号冲突');
    expect(save().disabled).toBe(true);

    // 用户点击「重新加载最新状态」后吃进最新 prop 修订号 7 并允许重新勾选保存。
    await act(async () => document.querySelector<HTMLButtonElement>('[data-reload-target="true"]')!.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(document.querySelector('[role="alert"]')).toBeNull();

    act(() => switchByLabel('审计日志')!.click());
    expect(await submit()).toEqual({
      path: '/api/admin/users/2/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'admin',
        admin_permissions: ['audit'],
        expected_authz_revision: 7,
        confirm_demote: false
      }
    });
    expect(onSaved).toHaveBeenCalledOnce();

    // 当 onReloadTarget 返回 null 时，提示账号不存在且保持禁止提交旧修订号。
    onSaved.mockReset();
    request.mockReset();
    request.mockResolvedValueOnce(Response.json({ success: false, error: 'stale', code: 'VERSION_CONFLICT' }, { status: 409 }));
    render(owner, { ...member, id: 9, authz_revision: 4 }, { onReloadTarget: async () => null });
    act(() => switchByLabel('审计日志')!.click());
    await submit();
    expect(save().disabled).toBe(true);

    await act(async () => document.querySelector<HTMLButtonElement>('[data-reload-target="true"]')!.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('未找到该账号的最新状态');
    expect(save().disabled).toBe(true);
  });

  it('silently syncs latest target snapshot for an untouched regular user dialog, but preserves draft once edited', async () => {
    request.mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, { ...member, enabled: false, email_verified: false, authz_revision: 5 });
    expect(switchByLabel('审计日志')).toBeNull();

    // 尚未改动任何开关时，后台更新启用/邮箱验证与修订号应静默同步。
    render(owner, { ...member, enabled: true, email_verified: true, authz_revision: 6 });
    const audit = switchByLabel('审计日志')!;
    expect(audit).not.toBeNull();

    // 一旦用户勾选权限形成草稿，后续 prop 刷新不得冲掉用户草稿。
    act(() => audit.click());
    expect(audit.getAttribute('aria-checked')).toBe('true');
    render(owner, { ...member, enabled: true, email_verified: true, authz_revision: 7, admin_permissions: [] });
    expect(switchByLabel('审计日志')?.getAttribute('aria-checked')).toBe('true');

    expect(await submit()).toEqual({
      path: '/api/admin/users/2/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'admin',
        admin_permissions: ['audit'],
        expected_authz_revision: 6,
        confirm_demote: false
      }
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('clears exports and requires explicit demote confirmation when removing the last business permission', async () => {
    request.mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, manager);

    const usersSwitch = switchByLabel('查看和停用普通账号')!;
    const exportsSwitch = switchByLabel('数据导出')!;
    expect(usersSwitch.getAttribute('aria-checked')).toBe('true');
    expect(exportsSwitch.getAttribute('aria-checked')).toBe('true');

    // 取消最后一项业务权限：自动清除 exports，并展示降级确认提示。
    act(() => usersSwitch.click());
    expect(exportsSwitch.getAttribute('aria-checked')).toBe('false');
    expect(exportsSwitch.disabled).toBe(true);
    const note = document.querySelector('[role="note"]');
    expect(note?.textContent).toContain('保底配额');
    expect(save().disabled).toBe(true);
    expect(save().classList.contains('ui-button-danger')).toBe(true);

    // 勾选显式确认后方可提交降级。
    act(() => switchByLabel('确认降级为普通用户')!.click());
    expect(save().disabled).toBe(false);
    expect(await submit()).toEqual({
      path: '/api/admin/users/3/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'user',
        admin_permissions: [],
        expected_authz_revision: 3,
        confirm_demote: true
      }
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('lets the owner remove all access even from a disabled manager after explicit confirmation', async () => {
    request.mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, { ...manager, enabled: false });
    expect(save().disabled).toBe(true);
    expect(document.querySelector('.btn-primary, .btn-secondary')).toBeNull();
    expect(document.querySelector('.danger-inline-row')).not.toBeNull();
    expect(save().classList.contains('ui-button-primary')).toBe(true);

    act(() => switchByLabel('撤销管理员身份及全部权限')!.click());
    expect(save().classList.contains('ui-button-danger')).toBe(true);
    expect(save().disabled).toBe(true);

    act(() => switchByLabel('确认降级为普通用户')!.click());
    expect(save().disabled).toBe(false);
    expect(await submit()).toEqual({
      path: '/api/admin/users/3/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'user',
        admin_permissions: [],
        expected_authz_revision: 3,
        confirm_demote: true
      }
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('preserves the draft, displays outdated-page guidance, and blocks retry fetch on 409 CLIENT_VERSION_MISMATCH', async () => {
    request.mockResolvedValueOnce(
      Response.json(
        { success: false, data: null, error: 'client version mismatch', code: CLIENT_VERSION_MISMATCH_CODE },
        { status: 409 }
      )
    );
    render(owner, member);
    const audit = switchByLabel('审计日志')!;
    act(() => audit.click());

    await act(async () => save().click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('版本已过期');
    expect(audit.getAttribute('aria-checked')).toBe('true');
    expect(onSaved).not.toHaveBeenCalled();

    // 二次提交在客户端失配态拦截，零新增 fetch 请求，草稿依然保留。
    await act(async () => save().click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(audit.getAttribute('aria-checked')).toBe('true');
    expect(onSaved).not.toHaveBeenCalled();
  });
});
