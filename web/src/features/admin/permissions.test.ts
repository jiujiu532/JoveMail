import { describe, expect, it } from 'vitest';
import type { User } from '../../api';
import {
  canExportAdminResource,
  canOpenAdminPage,
  getEffectiveAdminPermissions,
  hasAdminPermission,
  hasBusinessAdminPermission,
  isSiteRoot,
  sanitizeAdminPermissions,
} from './permissions';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 1,
    email: 'u@example.test',
    nickname: 'u',
    role: 'user',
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

describe('admin permissions', () => {
  it('handles null, disabled, regular, delegated, and Root users safely', () => {
    expect(isSiteRoot(null)).toBe(false);
    expect(isSiteRoot(undefined)).toBe(false);
    expect(isSiteRoot(makeUser({ role: 'user', is_root: true }))).toBe(false);
    expect(isSiteRoot(makeUser({ role: 'admin', is_root: true, enabled: false }))).toBe(false);
    expect(isSiteRoot(makeUser({ role: 'admin', is_root: true }))).toBe(true);

    expect(canOpenAdminPage(null, 'admin-overview')).toBe(false);
    expect(canOpenAdminPage(makeUser({ role: 'admin', admin_permissions: ['supply'] }), 'admin-remote-pools')).toBe(false);
    expect(canOpenAdminPage(makeUser({ role: 'admin', admin_permissions: ['inventory'] }), 'admin-remote-pools')).toBe(true);
    expect(canOpenAdminPage(makeUser({ role: 'admin', admin_permissions: ['orders'] }), 'admin-oauth')).toBe(false);
    expect(canOpenAdminPage(makeUser({ role: 'admin', is_root: true }), 'admin-oauth')).toBe(true);

    expect(hasAdminPermission(makeUser({ role: 'admin', admin_permissions: ['transactions'] }), 'transactions')).toBe(true);
    expect(hasAdminPermission(makeUser({ role: 'admin', enabled: false, admin_permissions: ['transactions'] }), 'transactions')).toBe(false);
  });

  it('never treats exports-only as business admin permissions and returns sorted effective permissions', () => {
    expect(hasBusinessAdminPermission(['exports'])).toBe(false);
    expect(sanitizeAdminPermissions(['exports'])).toEqual([]);
    expect(sanitizeAdminPermissions(['orders', 'exports', 'orders', 'invalid'])).toEqual([
      'orders',
      'exports',
    ]);

    const exportsOnlyAdmin = makeUser({ role: 'admin', admin_permissions: ['exports'] });
    expect(hasAdminPermission(exportsOnlyAdmin, 'exports')).toBe(false);
    expect(getEffectiveAdminPermissions(exportsOnlyAdmin)).toEqual([]);

    const ordersWithExports = makeUser({ role: 'admin', admin_permissions: ['orders', 'exports'] });
    expect(hasAdminPermission(ordersWithExports, 'exports')).toBe(true);
    expect(getEffectiveAdminPermissions(ordersWithExports)).toEqual(['exports', 'orders']);

    expect(getEffectiveAdminPermissions(makeUser({ role: 'user', admin_permissions: ['orders'] }))).toEqual([]);
    expect(
      getEffectiveAdminPermissions(makeUser({ role: 'admin', admin_permissions: ['users', 'orders', 'users'] }))
    ).toEqual(['orders', 'users']);
    expect(getEffectiveAdminPermissions(makeUser({ role: 'admin', is_root: true }))).toContain('transactions');
    expect(getEffectiveAdminPermissions(makeUser({ role: 'admin', is_root: true }))).toContain('exports');
  });

  it('requires both source business permission and exports permission in canExportAdminResource (or Root)', () => {
    expect(canExportAdminResource(null, 'orders')).toBe(false);
    expect(canExportAdminResource(undefined, 'orders')).toBe(false);
    expect(canExportAdminResource(makeUser({ role: 'user', admin_permissions: ['orders', 'exports'] }), 'orders')).toBe(false);
    expect(
      canExportAdminResource(
        makeUser({ role: 'admin', is_root: true, enabled: false }),
        'orders'
      )
    ).toBe(false);

    // 站长 Root 自动具备全部业务模块的导出权
    const rootUser = makeUser({ role: 'admin', is_root: true });
    expect(canExportAdminResource(rootUser, 'users')).toBe(true);
    expect(canExportAdminResource(rootUser, 'orders')).toBe(true);
    expect(canExportAdminResource(rootUser, 'transactions')).toBe(true);
    expect(canExportAdminResource(rootUser, 'donations')).toBe(true);
    expect(canExportAdminResource(rootUser, 'inventory')).toBe(true);
    expect(canExportAdminResource(rootUser, 'audit')).toBe(true);

    // 仅有源业务模块权限或仅有 exports 权限均拒绝
    expect(
      canExportAdminResource(makeUser({ role: 'admin', admin_permissions: ['orders'] }), 'orders')
    ).toBe(false);
    expect(
      canExportAdminResource(makeUser({ role: 'admin', admin_permissions: ['exports'] }), 'orders')
    ).toBe(false);

    // 持有 A 模块 + exports 时，仅放行 A 模块，不可跨模块导出 B 模块
    const delegatedOrdersExporter = makeUser({
      role: 'admin',
      admin_permissions: ['orders', 'exports'],
    });
    expect(canExportAdminResource(delegatedOrdersExporter, 'orders')).toBe(true);
    expect(canExportAdminResource(delegatedOrdersExporter, 'transactions')).toBe(false);
    expect(canExportAdminResource(delegatedOrdersExporter, 'audit')).toBe(false);
  });
});
