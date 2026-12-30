import type { DocResourceGroup } from '../lib/apiDocs';
import type { Language } from '../store';

export function docsChapterForResourceGroup(group: DocResourceGroup): {
  hash: string;
  zhLabel: string;
  enLabel: string;
} {
  switch (group) {
    case 'emails':
      return {
        hash: 'scenario-verification-code',
        zhLabel: '查看收信与验证码章节',
        enLabel: 'Read verification-code guide',
      };
    case 'mailboxes':
    case 'domains':
      return {
        hash: 'scenario-bulk-mailbox',
        zhLabel: '查看域名与建箱章节',
        enLabel: 'Read mailbox & domain guide',
      };
    case 'remote-mail':
      return {
        hash: 'scenario-remote-mailbox',
        zhLabel: '查看远程取信章节',
        enLabel: 'Read remote mail guide',
      };
    case 'share':
      return {
        hash: 'scenario-share',
        zhLabel: '查看分享访问章节',
        enLabel: 'Read share-link guide',
      };
    default:
      return {
        hash: 'reference',
        zhLabel: '查看公开接口参考',
        enLabel: 'Read API reference',
      };
  }
}

export function getApiDebugCopy(language: Language) {
  const isZh = language === 'zh-CN';
  return {
    title: isZh ? 'API 调试' : 'API Debug',
    subtitle: isZh
      ? '在控制台内调试允许的公开与 API Key 自动化接口；长篇教程、概念说明与完整参考位于官网公开文档。'
      : 'Test allowed public and API-key automation endpoints here. Full guides and reference live in the public docs.',
    fullDocsLink: isZh ? '查看官网完整 API 文档 →' : 'View full API docs →',
    securityBillingTitle: isZh ? '权限、计费与安全说明' : 'Auth, billing & safety',
    securityBillingBody: isZh
      ? '真实请求仅携带当前输入的 X-API-Key（不附带浏览器会话 Cookie）；成功或已受理的计次接口按账号额度/次数余额计 1 次。本次会话请求历史仅保留在内存中，不写入本地存储或 URL，恢复历史不会自动发起请求。'
      : 'Live requests send only the entered X-API-Key (credentials omitted). Successful or accepted metered calls consume 1 call from your account quota/wallet. Request history stays in memory only, never writes to storage or URL, and restoring an entry never auto-sends.',
    memoryHistoryHint: isZh
      ? '会话内内存历史（刷新后自动清空，不落盘、不含明文密钥）'
      : 'In-memory session history only (cleared on reload; never persisted or storing raw keys)',
    crossOriginTitle: isZh ? '向外部地址发送 API Key' : 'Send API Key to External Origin',
    crossOriginConfirm: isZh ? '继续发送' : 'Continue Sending',
  };
}
