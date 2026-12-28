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

  function render(actor: User, target: User) {
    act(() => root.render(
      <QueryClientProvider client={client}>
        <AdminPermissionsDialog actor={actor} target={target} onClose={vi.fn()} onSaved={onSaved} />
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

  it('preserves the draft and reports revision conflict on 409', async () => {
    request
      .mockResolvedValueOnce(Response.json({ success: false, error: 'authorization changed, reload before editing', code: 'VERSION_CONFLICT' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, member);
    const audit = switchByLabel('审计日志')!;
    act(() => audit.click());

    const expected = {
      path: '/api/admin/users/2/authorization',
      method: 'PUT',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        role: 'admin',
        admin_permissions: ['audit'],
        expected_authz_revision: 5,
        confirm_demote: false
      }
    };
    expect(await submit()).toEqual(expected);
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('修订号冲突');
    expect(audit.getAttribute('aria-checked')).toBe('true');
    expect(onSaved).not.toHaveBeenCalled();

    expect(await submit()).toEqual(expected);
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
