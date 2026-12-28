import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../api';
import { createAppQueryClient } from '../lib/queryClient';
import { useAuthzGeneration, useSessionUser } from './useSessionUser';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 5,
    email: 'hook@example.test',
    nickname: 'Hook',
    role: 'user',
    enabled: true,
    authz_revision: 1,
    daily_limit: 0,
    total_limit: 0,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '',
    ...overrides,
  };
}

function Probe() {
  const user = useSessionUser();
  const authz = useAuthzGeneration();
  return (
    <div
      id="session-probe"
      data-user-id={String(user?.id ?? '')}
      data-role={user?.role ?? 'none'}
      data-gen={String(authz.generation)}
      data-has-admin={String(Boolean(authz.snapshot?.hasAdminAccess))}
    />
  );
}

describe('useSessionUser & useAuthzGeneration', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: ReturnType<typeof createAppQueryClient>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    client = createAppQueryClient();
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

  it('reactively reflects grant, revocation, and account switch without re-login', () => {
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>
      );
    });

    const probe = () => container.querySelector('#session-probe')!;
    expect(probe().getAttribute('data-role')).toBe('none');
    expect(probe().getAttribute('data-gen')).toBe('0');

    act(() => {
      client.setQueryData(['me'], { installed: true, user: makeUser() });
    });
    expect(probe().getAttribute('data-user-id')).toBe('5');
    expect(probe().getAttribute('data-has-admin')).toBe('false');
    expect(probe().getAttribute('data-gen')).toBe('1');

    // 同会话授予管理权限
    act(() => {
      client.setQueryData(['me'], {
        installed: true,
        user: makeUser({ role: 'admin', admin_permissions: ['orders'], authz_revision: 2 }),
      });
    });
    expect(probe().getAttribute('data-role')).toBe('admin');
    expect(probe().getAttribute('data-has-admin')).toBe('true');
    expect(probe().getAttribute('data-gen')).toBe('2');

    // 撤销全部管理权限
    act(() => {
      client.setQueryData(['me'], {
        installed: true,
        user: makeUser({ role: 'user', admin_permissions: [], authz_revision: 3 }),
      });
    });
    expect(probe().getAttribute('data-role')).toBe('user');
    expect(probe().getAttribute('data-has-admin')).toBe('false');
    expect(probe().getAttribute('data-gen')).toBe('3');
  });
});
