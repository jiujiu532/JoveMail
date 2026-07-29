import { gmailHelp, outlookHelp } from '../../lib/automationHelp';
import type { FamilyConfig, ProviderKind } from './types';

const gmailProviders = [
  { value: 'gmail_imap' as const, label: 'Gmail IMAP', hint: 'Google 应用专用密码（App Password）' },
  {
    value: 'generic_imap' as const,
    label: '通用 IMAP（高级）',
    hint: '兼容其它 IMAP 主机；仅在 Gmail 管理页作为高级选项开放',
    advanced: true
  }
] satisfies FamilyConfig['providers'];

const outlookProviders = [
  { value: 'microsoft_graph' as const, label: 'Microsoft Graph', hint: 'client_id + refresh_token，scope 含 Mail.ReadWrite' },
  { value: 'microsoft_imap' as const, label: 'Microsoft IMAP', hint: 'client_id + refresh_token，scope 含 IMAP.AccessAsUser.All' }
] satisfies FamilyConfig['providers'];

export function defaultScopesFor(providerKind: string): string {
  switch (providerKind) {
    case 'microsoft_graph':
      return 'https://graph.microsoft.com/Mail.ReadWrite offline_access';
    case 'microsoft_imap':
      return 'IMAP.AccessAsUser.All offline_access';
    default:
      return '';
  }
}

export function secretKindFor(providerKind: string): string {
  return providerKind.startsWith('microsoft') ? 'oauth_refresh' : 'app_password';
}

export function isProviderAllowed(family: FamilyConfig['family'], providerKind: string): boolean {
  if (family === 'gmail') return providerKind === 'gmail_imap' || providerKind === 'generic_imap';
  return providerKind === 'microsoft_graph' || providerKind === 'microsoft_imap';
}

export function providerLabel(providerKind: string): string {
  const all = [...gmailProviders, ...outlookProviders];
  return all.find((item) => item.value === providerKind)?.label ?? providerKind;
}

export const gmailFamilyConfig: FamilyConfig = {
  family: 'gmail',
  pageTitle: 'Gmail 邮箱管理',
  pageDescription: '管理 Gmail IMAP 连接（高级可选通用 IMAP）。凭据加密存储；同步结果写入连接专属导入信箱，不进入本地域名收件箱授权。',
  providers: gmailProviders,
  defaultProvider: 'gmail_imap' satisfies ProviderKind,
  secretLabel: () => 'App Password / IMAP 密码',
  addressPlaceholder: 'you@gmail.com',
  emptyLabel: '暂无 Gmail 连接。添加 Gmail 应用专用密码后点「同步」拉取邮件。',
  supportsCredentialsUpdate: false,
  help: gmailHelp
};

export const outlookFamilyConfig: FamilyConfig = {
  family: 'outlook',
  pageTitle: 'Outlook 邮箱管理',
  pageDescription: '管理 Microsoft Graph / Microsoft IMAP 连接。手动填写 client_id 与 refresh_token；支持凭证更新与重新授权，不走交互式 OAuth 回调。',
  providers: outlookProviders,
  defaultProvider: 'microsoft_graph' satisfies ProviderKind,
  secretLabel: () => 'Refresh Token',
  addressPlaceholder: 'you@outlook.com',
  emptyLabel: '暂无 Outlook 连接。填写 client_id 与 refresh_token 后添加，再点「同步」。',
  supportsCredentialsUpdate: true,
  help: outlookHelp
};
