import { describe, expect, it } from 'vitest';
import type { User } from '../api';
import {
  canAccessAdminPath,
  firstPermittedAdminPath,
  hasAnyAdminAccess,
  hasDeliveredAdminAccess,
  isDeliveredWorkspaceMainPath,
  isInventoryDeniedWithSupplyOnly,
  resolveWorkspaceLandingPath,
} from './routeCatalog';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 1,
    email: 'ops@example.test',
    nickname: 'ops',
    role: 'admin',
    enabled: true,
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

describe('routeCatalog T04 & T10 helpers', () => {
  it('prioritizes delivered admin entries including delivered A16 transactions in §3 order', () => {
    expect(firstPermittedAdminPath(makeUser({ is_root: true }))).toBe('/admin/overview');
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['plans'] }))).toBe(
      '/admin/billing/plans'
    );
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['orders'] }))).toBe(
      '/admin/billing/orders'
    );
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['transactions'] }))).toBe(
      '/admin/billing/transactions'
    );
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['codes'] }))).toBe(
      '/admin/billing/cdks'
    );
    expect(hasDeliveredAdminAccess(makeUser({ admin_permissions: ['transactions'] }))).toBe(true);
    expect(hasAnyAdminAccess(makeUser({ admin_permissions: ['transactions'] }))).toBe(true);

    // A16 已交付且在 §3 顺序中位于 A15 之后、A24 之前
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['transactions', 'orders'] }))).toBe(
      '/admin/billing/orders'
    );
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['transactions', 'audit'] }))).toBe(
      '/admin/billing/transactions'
    );
    expect(hasDeliveredAdminAccess(makeUser({ admin_permissions: ['transactions', 'audit'] }))).toBe(
      true
    );

    // 仅 exports 不产生任何后台入口，且 /admin/tasks 交付后仍不抢占任何管理员的默认首屏落点
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['exports'] }))).toBeNull();
    expect(hasAnyAdminAccess(makeUser({ admin_permissions: ['exports'] }))).toBe(false);
    expect(canAccessAdminPath(makeUser({ admin_permissions: ['exports'] }), '/admin/tasks')).toBe(false);
    expect(canAccessAdminPath(makeUser({ admin_permissions: ['orders'] }), '/admin/tasks')).toBe(true);
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['audit'] }))).toBe('/admin/audit');
  });

  it('detects supply-only inventory denial and enforces strict 6-page commerce path access rules', () => {
    const supplyOnly = makeUser({ admin_permissions: ['supply'] });
    const inventoryOnly = makeUser({ admin_permissions: ['inventory'] });
    const plansOnly = makeUser({ admin_permissions: ['plans'] });
    const ordersOnly = makeUser({ admin_permissions: ['orders'] });
    const txOnly = makeUser({ admin_permissions: ['transactions'] });
    const codesOnly = makeUser({ admin_permissions: ['codes'] });
    const rootUser = makeUser({ is_root: true });

    expect(isInventoryDeniedWithSupplyOnly(supplyOnly, '/admin/mail/inventory')).toBe(true);
    expect(canAccessAdminPath(supplyOnly, '/admin/mail/inventory')).toBe(false);
    expect(canAccessAdminPath(supplyOnly, '/admin/mail/channels')).toBe(true);

    expect(isInventoryDeniedWithSupplyOnly(inventoryOnly, '/admin/mail/inventory')).toBe(false);
    expect(canAccessAdminPath(inventoryOnly, '/admin/mail/inventory')).toBe(true);
    expect(canAccessAdminPath(inventoryOnly, '/admin/mail/channels')).toBe(false);

    const commercePaths = [
      '/admin/billing/plans',
      '/admin/billing/orders',
      '/admin/billing/transactions',
      '/admin/billing/cdks',
      '/admin/billing/rules',
      '/admin/billing/payments',
    ] as const;

    expect(commercePaths.filter((p) => canAccessAdminPath(plansOnly, p))).toEqual([
      '/admin/billing/plans',
    ]);
    expect(commercePaths.filter((p) => canAccessAdminPath(ordersOnly, p))).toEqual([
      '/admin/billing/orders',
    ]);
    expect(commercePaths.filter((p) => canAccessAdminPath(txOnly, p))).toEqual([
      '/admin/billing/transactions',
    ]);
    expect(commercePaths.filter((p) => canAccessAdminPath(codesOnly, p))).toEqual([
      '/admin/billing/cdks',
    ]);
    expect(commercePaths.filter((p) => canAccessAdminPath(rootUser, p))).toEqual([
      ...commercePaths,
    ]);
  });

  it('resolves workspace landing paths for all 18 delivered main pages and rejects sub-pages and closed planes', () => {
    expect(isDeliveredWorkspaceMainPath('/app/billing')).toBe(true);
    expect(isDeliveredWorkspaceMainPath('/app/donations')).toBe(true);
    expect(isDeliveredWorkspaceMainPath('/app/account')).toBe(true);
    expect(isDeliveredWorkspaceMainPath('/app/tasks')).toBe(true);
    expect(isDeliveredWorkspaceMainPath('/app/batch-review/new')).toBe(false);
    expect(isDeliveredWorkspaceMainPath('/app/batch-review/42')).toBe(false);

    expect(resolveWorkspaceLandingPath('/app/billing')).toBe('/app/billing');
    expect(resolveWorkspaceLandingPath('redeem')).toBe('/app/redeem');
    expect(resolveWorkspaceLandingPath('/app/tasks')).toBe('/app/tasks');
    expect(resolveWorkspaceLandingPath('/app/batch-review/42')).toBe('/app/dashboard');
    expect(resolveWorkspaceLandingPath('/app/inbox', { domainEnabled: false })).toBe('/app/dashboard');
    expect(
      resolveWorkspaceLandingPath('/app/advanced-mailboxes', { advancedEnabled: false })
    ).toBe('/app/dashboard');
  });
});
