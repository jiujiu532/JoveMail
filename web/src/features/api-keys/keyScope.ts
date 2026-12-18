import type { KeyScope, ResourceKind } from './types';

export const operationGroups = [
  {
    title: ['域名邮箱 · 查看与下载', 'Domain mail · Read and download'],
    entries: [
      ['listMailboxes', '查看邮箱列表', 'List mailboxes'],
      ['listEmails', '查看邮件列表', 'List messages'],
      ['getEmail', '读取邮件正文', 'Read messages'],
      ['downloadEmailAttachment', '下载附件', 'Download attachments'],
      ['downloadEmailRaw', '下载原始邮件', 'Download raw messages'],
      ['stats', '查看账号统计', 'View account statistics']
    ]
  },
  {
    title: ['域名邮箱 · 修改与删除', 'Domain mail · Modify and delete'],
    entries: [
      ['nextEmail', '领取未读并标为已读', 'Fetch next unread and mark as read'],
      ['markEmailRead', '标记邮件已读', 'Mark messages as read'],
      ['deleteEmail', '删除单封邮件', 'Delete messages'],
      ['clearEmails', '清空邮箱内的邮件', 'Clear mailbox contents'],
      ['deleteMailbox', '删除邮箱及邮件', 'Delete mailboxes and contents']
    ]
  },
  {
    title: ['域名与开箱', 'Domains and mailbox creation'],
    entries: [
      ['availableDomains', '查看可用域名', 'List available domains'],
      ['generateEmail', '创建或复用邮箱', 'Create or reuse mailboxes'],
      ['generateShare', '开箱时生成分享链接', 'Create share links at creation'],
      ['purchaseDomainCatalog', '购买域名邮箱', 'Purchase domain mailboxes']
    ]
  },
  {
    title: ['高级邮箱', 'Advanced mail'],
    entries: [
      ['listRemoteMailAccounts', '查看高级邮箱列表', 'List advanced mailboxes'],
      ['listRemoteMail', '查看高级邮箱邮件列表', 'List advanced mail messages'],
      ['getRemoteMailMessage', '读取高级邮箱邮件', 'Read advanced mail messages'],
      ['nextRemoteMail', '获取高级邮箱下一封未读', 'Fetch next unread advanced message']
    ]
  }
] as const;

const knownOperations = new Set<string>(operationGroups.flatMap(group => group.entries.map(([op]) => op)));
const kinds: ResourceKind[] = ['mailbox', 'domain', 'connection', 'assignment'];
const leases: ResourceKind[] = ['assignment'];

export function resourceKinds(all: boolean) {
  return all ? leases : kinds;
}

export function defaultKeyScope(): KeyScope {
  return { operations: ['listMailboxes', 'listEmails', 'getEmail'], all_resources: true };
}

// 仅提交生效的范围。切回指定资源时仍可恢复未提交的选择。
export function scopeForRequest(draft: KeyScope): KeyScope {
  const scope: KeyScope = { operations: draft.operations, all_resources: draft.all_resources };
  for (const kind of resourceKinds(draft.all_resources)) {
    const ids = draft[`${kind}_ids`];
    if (ids?.length) scope[`${kind}_ids`] = ids;
  }
  return scope;
}

export function scopeError(scope: KeyScope, en: boolean) {
  const { operations, all_resources: all } = scope;
  if (!operations.length) return en ? 'Choose at least one operation.' : '请至少选择一项操作。';
  if (operations.some(op => !knownOperations.has(op))) {
    return en ? 'Unknown operation. Refresh the key list.' : '存在未知操作，请刷新密钥列表。';
  }
  if (!all && operations.includes('stats')) {
    return en ? 'Account statistics require all resources.' : '查看账号统计须选择全部资源。';
  }
  if (operations.includes('generateShare') && !operations.includes('generateEmail')) {
    return en ? 'Sharing requires mailbox creation.' : '生成分享链接须同时允许创建或复用邮箱。';
  }
  if (!all && !kinds.some(kind => scope[`${kind}_ids`]?.length)) {
    return en ? 'Choose at least one resource.' : '请至少选择一个资源。';
  }
  return null;
}

function sameMembers<T>(left: T[], right: T[]) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const remaining = new Set(left);
  return right.every(value => remaining.delete(value));
}

// 服务端可重排操作和 ID，也可省略空数组。回执仍须逐类核对，避免误报授权成功。
export function sameKeyScope(left: KeyScope, right: KeyScope | undefined) {
  return !!right && left.all_resources === right.all_resources && sameMembers(left.operations, right.operations) &&
    kinds.every(kind => sameMembers(left[`${kind}_ids`] ?? [], right[`${kind}_ids`] ?? []));
}
