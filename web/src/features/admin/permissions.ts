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
  codes: ['兑换码', 'Redemption codes'],
  feedback: ['反馈工单', 'Support tickets'],
  announcements: ['公告发布', 'Announcements'],
  shares: ['分享链接治理', 'Shared link management'],
  webhooks: ['Webhook 治理', 'Webhook management'],
  audit: ['审计日志', 'Audit log']
} as const;

export type AdminPermission = keyof typeof adminPermissions;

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

export function isSiteRoot(user: User) {
  return user.enabled && user.role === 'admin' && user.is_root === true;
}

export function hasAdminPermission(user: User | null | undefined, permission: AdminPermission): boolean {
  return !!user && user.enabled && user.role === 'admin' &&
    (isSiteRoot(user) || user.admin_permissions?.includes(permission) === true);
}

export function canOpenAdminPage(user: User, page: Page): boolean {
  // 厂商开关与库存共用页签，各区块仍独立校验和取数。
  if (page === 'admin-remote-pools' && hasAdminPermission(user, 'supply')) return true;
  const permission = pagePermissions[page];
  return permission === undefined ? isSiteRoot(user) : hasAdminPermission(user, permission);
}
