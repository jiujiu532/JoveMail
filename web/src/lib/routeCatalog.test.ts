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

describe('routeCatalog T04 helpers', () => {
  it('prioritizes delivered admin entries and uses /admin/billing/transactions only as sole-entry fallback', () => {
    expect(firstPermittedAdminPath(makeUser({ is_root: true }))).toBe('/admin/overview');
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['transactions'] }))).toBe(
      '/admin/billing/transactions'
    );
    expect(hasDeliveredAdminAccess(makeUser({ admin_permissions: ['transactions'] }))).toBe(false);
    expect(hasAnyAdminAccess(makeUser({ admin_permissions: ['transactions'] }))).toBe(true);

    // 只要存在任一已交付管理入口，就不让未交付的 transactions 抢占默认落点
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['transactions', 'audit'] }))).toBe(
      '/admin/audit'
    );
    expect(hasDeliveredAdminAccess(makeUser({ admin_permissions: ['transactions', 'audit'] }))).toBe(
      true
    );

    // 仅 exports 不产生任何后台入口
    expect(firstPermittedAdminPath(makeUser({ admin_permissions: ['exports'] }))).toBeNull();
    expect(hasAnyAdminAccess(makeUser({ admin_permissions: ['exports'] }))).toBe(false);
  });

  it('detects supply-only inventory denial and enforces strict path access rules', () => {
    const supplyOnly = makeUser({ admin_permissions: ['supply'] });
    const inventoryOnly = makeUser({ admin_permissions: ['inventory'] });
    const ordersOnly = makeUser({ admin_permissions: ['orders'] });

    expect(isInventoryDeniedWithSupplyOnly(supplyOnly, '/admin/mail/inventory')).toBe(true);
    expect(canAccessAdminPath(supplyOnly, '/admin/mail/inventory')).toBe(false);
    expect(canAccessAdminPath(supplyOnly, '/admin/mail/channels')).toBe(true);

    expect(isInventoryDeniedWithSupplyOnly(inventoryOnly, '/admin/mail/inventory')).toBe(false);
    expect(canAccessAdminPath(inventoryOnly, '/admin/mail/inventory')).toBe(true);
    expect(canAccessAdminPath(inventoryOnly, '/admin/mail/channels')).toBe(false);

    expect(canAccessAdminPath(ordersOnly, '/admin/billing/payments')).toBe(false);
    expect(canAccessAdminPath(ordersOnly, '/admin/billing/orders')).toBe(true);
  });

  it('resolves workspace landing paths for delivered main pages and rejects sub-pages, undelivered pages, and closed planes', () => {
    expect(isDeliveredWorkspaceMainPath('/app/billing')).toBe(true);
    expect(isDeliveredWorkspaceMainPath('/app/tasks')).toBe(false);
    expect(isDeliveredWorkspaceMainPath('/app/batch-review/new')).toBe(false);
    expect(isDeliveredWorkspaceMainPath('/app/batch-review/42')).toBe(false);

    expect(resolveWorkspaceLandingPath('/app/billing')).toBe('/app/billing');
    expect(resolveWorkspaceLandingPath('redeem')).toBe('/app/redeem');
    expect(resolveWorkspaceLandingPath('/app/tasks')).toBe('/app/dashboard');
    expect(resolveWorkspaceLandingPath('/app/batch-review/42')).toBe('/app/dashboard');
    expect(resolveWorkspaceLandingPath('/app/inbox', { domainEnabled: false })).toBe('/app/dashboard');
    expect(
      resolveWorkspaceLandingPath('/app/advanced-mailboxes', { advancedEnabled: false })
    ).toBe('/app/dashboard');
  });
});
