import type { User } from '../../api';
import type { Page } from '../../store';

// 与服务端的管理动作白名单一一对应。未列出的新页面只对站长开放。
export const adminPermissions = {
  overview: ['站点概览与额度预警', 'Overview and quota alerts'],
  users: ['查看和停用普通账号', 'View and suspend regular accounts'],
  supply: ['邮箱供应开关', 'Mail availability'],
  inventory: ['库存分配和跨租期邮件管理', 'Inventory and mail across leases'],
  domains: ['域池管理与巡检', 'Domain pool and health checks'],
  dns: ['管理本人的 DNS 服务商', 'Manage own DNS providers'],
  donations: ['捐域奖励与信用', 'Donation rewards and credit'],
  plans: ['会员套餐', 'Membership plans'],
  orders: ['订单审核', 'Order review'],
  transactions: ['查看资金流水', 'View financial transactions'],
  codes: ['兑换码', 'Redemption codes'],
  feedback: ['反馈工单', 'Support tickets'],
  announcements: ['公告发布', 'Announcements'],
  shares: ['分享链接治理', 'Shared link management'],
  webhooks: ['Webhook 治理', 'Webhook management'],
  audit: ['审计日志', 'Audit log'],
  exports: ['数据导出', 'Data exports']
} as const;

export type AdminPermission = keyof typeof adminPermissions;

export type BusinessAdminPermission = Exclude<AdminPermission, 'exports'>;

export function isAdminPermission(permission: string): permission is AdminPermission {
  return Object.prototype.hasOwnProperty.call(adminPermissions, permission);
}

// exports 属于附属能力，不能独立构成管理员身份，须配合至少一项业务管理权限共同授予。
export function isBusinessAdminPermission(permission: string): permission is BusinessAdminPermission {
  return isAdminPermission(permission) && permission !== 'exports';
}

export function hasBusinessAdminPermission(permissions: readonly string[] | null | undefined): boolean {
  return Array.isArray(permissions) && permissions.some((permission) => isBusinessAdminPermission(permission));
}

export function sanitizeAdminPermissions(permissions: readonly string[]): AdminPermission[] {
  const unique: AdminPermission[] = [];
  for (const permission of permissions) {
    if (isAdminPermission(permission) && !unique.includes(permission)) {
      unique.push(permission);
    }
  }
  if (!hasBusinessAdminPermission(unique)) {
    return [];
  }
  return unique;
}

const pagePermissions: Partial<Record<Page, AdminPermission>> = {
  'admin-overview': 'overview',
  'admin-quota-alerts': 'overview',
  users: 'users',
  'admin-mail-planes': 'supply',
  'admin-remote-pools': 'inventory',
  'admin-site-domains': 'domains',
  'admin-domains': 'domains',
  'admin-dns': 'domains',
  'dns-providers': 'dns',
  'admin-domain-rewards': 'donations',
  'admin-plans': 'plans',
  'admin-orders': 'orders',
  'admin-cdk': 'codes',
  'admin-feedback': 'feedback',
  announcements: 'announcements',
  'admin-share-links': 'shares',
  'admin-webhooks': 'webhooks',
  'admin-audit': 'audit'
};

export function isSiteRoot(user: User | null | undefined): boolean {
  return Boolean(user && user.enabled && user.role === 'admin' && user.is_root === true);
}

export function hasAdminPermission(user: User | null | undefined, permission: AdminPermission): boolean {
  if (!user || !user.enabled || user.role !== 'admin') return false;
  if (isSiteRoot(user)) return true;
  if (!hasBusinessAdminPermission(user.admin_permissions)) return false;
  return user.admin_permissions?.includes(permission) === true;
}

export function getEffectiveAdminPermissions(user: User | null | undefined): AdminPermission[] {
  if (!user || !user.enabled || user.role !== 'admin') return [];
  if (isSiteRoot(user)) {
    return (Object.keys(adminPermissions) as AdminPermission[]).sort();
  }
  const unique = new Set<AdminPermission>();
  for (const permission of user.admin_permissions ?? []) {
    if (isAdminPermission(permission)) {
      unique.add(permission);
    }
  }
  const list = Array.from(unique);
  if (!hasBusinessAdminPermission(list)) return [];
  return list.sort();
}

export function canOpenAdminPage(user: User | null | undefined, page: Page): boolean {
  if (!user || !user.enabled || user.role !== 'admin') return false;
  const permission = pagePermissions[page];
  return permission === undefined ? isSiteRoot(user) : hasAdminPermission(user, permission);
}

/**
 * 判断管理员是否有权导出指定管理业务模块的数据：
 * - 站长（Root）自动放行；
 * - 委派管理员必须同时持有对应业务权限 `sourcePerm` 与附属权限 `exports`；
 * - 仅有 `exports` 或仅有源模块权限一律返回 `false`。
 */
export function canExportAdminResource(
  user: User | null | undefined,
  sourcePerm: BusinessAdminPermission
): boolean {
  return hasAdminPermission(user, sourcePerm) && hasAdminPermission(user, 'exports');
}
