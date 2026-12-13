export const adminPageDefinitions = [
  { page: 'admin-overview' },
  { page: 'admin-mail-planes' },
  { page: 'admin-remote-pools' },
  { page: 'admin-site-domains' },
  { page: 'admin-domain-rewards' },
  { page: 'admin-temp-mail-sources' },
  { page: 'admin-cdk' },
  { page: 'admin-feedback' },
  { page: 'admin-dns', legacyTab: 'dns' },
  { page: 'admin-domains', legacyTab: 'domainHealth' },
  { page: 'admin-quota-alerts', legacyTab: 'quotaAlerts' },
  { page: 'admin-plans', legacyTab: 'plans' },
  { page: 'admin-orders', legacyTab: 'orders' },
  { page: 'admin-share-links', legacyTab: 'shareLinks' },
  { page: 'admin-webhooks', legacyTab: 'webhooks' },
  { page: 'admin-audit', legacyTab: 'audit' }
] as const;

export type AdminPageId = (typeof adminPageDefinitions)[number]['page'];

export const adminPageIds = adminPageDefinitions.map((definition) => definition.page) as readonly AdminPageId[];
export const defaultAdminPageId: AdminPageId = 'admin-overview';

const adminPageIdSet = new Set<AdminPageId>(adminPageIds);

export function isAdminPageId(value: string): value is AdminPageId {
  return adminPageIdSet.has(value as AdminPageId);
}

export type ConsoleMode = 'workspace' | 'admin';

// 这四个管理页由控制台单独挂载，不在后台页面注册表内。
export function isAdminConsolePage(page: string): boolean {
  return (
    isAdminPageId(page) ||
    page === 'users' ||
    page === 'admin-oauth' ||
    page === 'announcements' ||
    page === 'dns-providers'
  );
}

export function modeOfPage(page: string): ConsoleMode {
  return isAdminConsolePage(page) ? 'admin' : 'workspace';
}

export function adminLegacyTabAliases(): Record<string, AdminPageId> {
  return Object.fromEntries(
    adminPageDefinitions.flatMap((definition) => (
      'legacyTab' in definition ? [[definition.legacyTab, definition.page] as const] : []
    ))
  ) as Record<string, AdminPageId>;
}
