import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../../api';
import { useAppStore } from '../../../store';
import { AdminPermissionsDialog } from './AdminPermissionsDialog';

const member: User = {
  id: 2, email: 'member@example.test', nickname: 'Member', enabled: true, email_verified: true,
  role: 'user', daily_limit: 0, total_limit: 0, used_today: 0, total_used: 0,
  public_mailbox_created: 0, public_mailbox_today: 0, private_mailbox_created: 0,
  created_at: '2026-12-13T00:00:00Z'
};
const owner: User = { ...member, id: 1, role: 'admin', is_root: true, email: 'owner@example.test' };
const manager: User = { ...member, id: 3, role: 'admin', admin_permissions: ['users'] };

describe('AdminPermissionsDialog', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const onSaved = vi.fn();
  const request = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
  const save = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const audit = () => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="审计日志"]')!;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', request.mockReset());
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
    return { path, method: init.method, body: JSON.parse(String(init.body)) };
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
    expect(audit()).toBeNull();
    expect(save().disabled).toBe(true);
    render(owner, { ...member, enabled: false });
    expect(audit()).toBeNull();
    expect(save().disabled).toBe(true);
  });

  it('preserves the draft on failure and submits only the selected role and permissions', async () => {
    request.mockResolvedValueOnce(Response.json({ success: false, error: 'conflict' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, member);
    expect(save().disabled).toBe(true);
    act(() => audit().click());
    const change = { path: '/api/admin/users/2', method: 'PATCH', body: { role: 'admin', admin_permissions: ['audit'] } };
    expect(await submit()).toEqual(change);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(audit().getAttribute('aria-checked')).toBe('true');
    expect(onSaved).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(await submit()).toEqual(change);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('lets the owner remove all access even from a disabled manager', async () => {
    request.mockResolvedValueOnce(Response.json({ success: true, data: {} }));
    render(owner, { ...manager, enabled: false });
    expect(save().disabled).toBe(true);
    expect(document.querySelector('.btn-primary, .btn-secondary')).toBeNull();
    expect(document.querySelector('.danger-inline-row')).not.toBeNull();
    expect(save().classList.contains('ui-button-primary')).toBe(true);
    act(() => document.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(save().classList.contains('ui-button-danger')).toBe(true);
    expect(await submit()).toEqual({
      path: '/api/admin/users/3', method: 'PATCH', body: { role: 'user', admin_permissions: [] }
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });
});
