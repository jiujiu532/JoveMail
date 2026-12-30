import type { Language } from '../store';

export function getAccountSettingsCopy(language: Language) {
  const isZh = language === 'zh-CN';
  return {
    pageTitle: isZh ? '账号设置' : 'Account Settings',
    pageHint: isZh
      ? '管理你的个人资料、第三方登录绑定与本人通行密钥；站点级安全策略仍在管理后台维护。'
      : 'Manage your profile, linked OAuth accounts, and personal passkeys. Site-wide policies remain in the admin console.',
    dirtyGuardMessage: isZh
      ? '个人资料有未保存的昵称修改，确定离开并放弃更改吗？'
      : 'You have unsaved profile changes. Leave and discard them?',
    profileSectionTitle: isZh ? '个人资料' : 'Profile',
    profileSectionDesc: isZh
      ? '只读身份信息由当前会话同步；修改昵称后通过底部保存栏提交。'
      : 'Identity metadata is read-only. Update your nickname and save via the bottom bar.',
    emailLabel: isZh ? '账号邮箱' : 'Account email',
    roleLabel: isZh ? '身份角色' : 'Role',
    statusLabel: isZh ? '账号状态' : 'Account status',
    statusEnabled: isZh ? '正常启用' : 'Active',
    statusDisabled: isZh ? '已停用' : 'Disabled',
    verifiedBadge: isZh ? '已验证' : 'Verified',
    rootBadge: isZh ? '站长 (Root)' : 'Root',
    nicknameHelp: isZh
      ? '保存个人资料仅更新本人昵称，不会修改第三方绑定、通行密钥或站点配置。'
      : 'Saving profile only updates your nickname and never modifies OAuth bindings, passkeys, or site policies.',
    oauthSectionTitle: isZh ? '第三方账号绑定' : 'Linked OAuth Accounts',
    oauthSectionDesc: isZh
      ? '绑定或解绑第三方账号会立即独立生效，不影响个人资料草稿；发起绑定后将返回当前账号设置页。'
      : 'Binding or unbinding an OAuth provider takes effect immediately and independently of your profile draft.',
    oauthUnbindTitle: (providerName: string) =>
      isZh ? `确认解绑 ${providerName}？` : `Unbind ${providerName}?`,
    oauthUnbindDesc: (providerName: string) =>
      isZh
        ? `解绑后将无法继续通过 ${providerName} 登录当前账号，可随时重新绑定。此操作立即生效。`
        : `You will no longer be able to sign in with ${providerName} until you bind it again. This takes effect immediately.`,
    oauthUnbindConfirm: isZh ? '确认解绑' : 'Unbind',
    oauthLoadError: isZh ? '无法读取第三方账号绑定状态。' : 'Unable to load linked OAuth accounts.',
    passkeySectionTitle: isZh ? '通行密钥（Passkeys）' : 'Passkeys',
    passkeySectionDesc: isZh
      ? '注册或删除通行密钥均独立生效；删除前需要二次确认。'
      : 'Registering or removing passkeys takes effect immediately. Removal requires confirmation.',
    passkeyDeleteTitle: (name: string) =>
      isZh ? `确认删除通行密钥「${name}」？` : `Delete passkey “${name}”?`,
    passkeyDeleteDesc: (name: string) =>
      isZh
        ? `删除「${name}」后，该设备将无法继续通过此通行密钥登录当前账号。此操作立即生效且不可撤销。`
        : `After removing “${name}”, that device can no longer sign in with this passkey. This takes effect immediately.`,
    passkeyLoadError: isZh ? '无法读取通行密钥列表。' : 'Unable to load passkeys.',
    lastUsedPrefix: isZh ? '最近使用' : 'Last used',
    createdPrefix: isZh ? '创建于' : 'Added',
    noSessionUser: isZh ? '未能读取当前登录账号信息。' : 'Unable to load current account details.',
  };
}
