import {
  AdminRegistrationSettingsPage,
  parseSMTPPort,
} from '../features/admin/pages/AdminRegistrationSettingsPage';
import { AdminOAuthSettingsPage } from '../features/admin/pages/AdminOAuthSettingsPage';
import { AdminLoginSecurityPage } from '../features/admin/pages/AdminLoginSecurityPage';

export { parseSMTPPort };

/**
 * 兼容旧引用的薄分发入口：已彻底移除嵌套分段切换与退役 `/api/admin/login-settings` 依赖，
 * 各站点设置子页由 `/admin/settings/{registration,oauth,security,policies}` 独立路由直连渲染。
 */
export function LoginSettingsPage({
  initialTab = 'oauth',
}: {
  initialTab?: 'oauth' | 'registration' | 'security';
} = {}) {
  if (initialTab === 'registration') return <AdminRegistrationSettingsPage />;
  if (initialTab === 'security') return <AdminLoginSecurityPage />;
  return <AdminOAuthSettingsPage />;
}
