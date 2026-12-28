import type {
  RevealedShareLinkItem,
  ShareLinkDTO,
  ShareResourceType
} from '../../api';
import { relativeTime } from '../../lib/display';
import type { useText } from '../../locales';
import type { RemoteFamily } from '../remote-mailbox/types';

export type ShareLinksLocale = ReturnType<typeof useText>;

export const SHARE_MAX_BATCH_SIZE = 100;
export const SHARE_NOTE_MAX_LENGTH = 100;
export const SHARE_CUSTOM_KEY_MIN_LENGTH = 4;
export const SHARE_CUSTOM_KEY_MAX_LENGTH = 32;
export const DEFAULT_REMOTE_SHARE_FAMILIES: RemoteFamily[] = ['outlook', 'gmail'];

export type CustomKeyValidationError = 'empty' | 'whitespace' | 'length' | null;

/** 校验自定义提取码：4~32 位非空白字符。 */
export function validateCustomAccessKey(value: string): CustomKeyValidationError {
  if (!value.trim()) return 'empty';
  if (/\s/.test(value)) return 'whitespace';
  if (value.length < SHARE_CUSTOM_KEY_MIN_LENGTH || value.length > SHARE_CUSTOM_KEY_MAX_LENGTH) {
    return 'length';
  }
  return null;
}

export function customAccessKeyErrorText(value: string, text: ShareLinksLocale): string | null {
  const err = validateCustomAccessKey(value);
  if (err === 'empty') return text.shareLinks.customKeyRequired;
  if (err === 'whitespace') return text.shareLinks.customKeyWhitespace;
  if (err === 'length') return text.shareLinks.customKeyLength;
  return null;
}

/** 将后端英文错误契约映射为当前语言提示文案。 */
export function shareErrorMessage(error: unknown, text: ShareLinksLocale) {
  const message = error instanceof Error ? error.message : '';
  if (message === 'mailbox_id is required') return text.shareLinks.mailboxIdRequired;
  if (message === 'remote_connection_id is required') return text.shareLinks.remoteConnectionIdRequired;
  if (message === 'remote connection not found') return text.shareLinks.remoteConnectionNotFound;
  if (message === 'pool connections cannot be shared') return text.shareLinks.poolConnectionUnsupported;
  if (message === 'mailbox not found') return text.shareLinks.mailboxNotFound;
  if (message === 'mailbox access denied') return text.shareLinks.mailboxAccessDenied;
  if (message === 'unsupported resource_type' || message === 'only mailbox and remote_connection sharing is supported') {
    return text.shareLinks.unsupportedResource;
  }
  if (message === 'message_id is no longer supported for share creation') return text.shareLinks.messageShareUnsupported;
  if (message === 'invalid json') return text.shareLinks.invalidJSON;
  if (message === 'expires_at must be an RFC3339 time') return text.shareLinks.expiresAtInvalid;
  if (message === 'expires_at must be in the future') return text.shareLinks.expiresAtPast;
  if (
    message.includes('access_key') &&
    (message.includes('4') || message.includes('32') || message.includes('whitespace') || message.includes('required'))
  ) {
    return text.shareLinks.accessKeyInvalid;
  }
  if (message.includes('note') && (message.includes('100') || message.includes('long'))) {
    return text.shareLinks.noteTooLong;
  }
  if (/exceed.*100|max.*100/i.test(message)) {
    return text.shareLinks.batchTooMany;
  }
  return message || text.shareLinks.createFailed;
}

export function toAbsoluteShareURL(raw?: string): string {
  const value = (raw || '').trim();
  if (!value) return '';
  if (value.startsWith('/') && typeof window !== 'undefined') {
    return `${window.location.origin}${value}`;
  }
  return value;
}

/** 获取推荐直达链接：有提取码时优先返回带 #key= 的 access_url，否则返回 share_url。 */
export function publicShareURL(
  link: Pick<ShareLinkDTO, 'access_url' | 'share_url' | 'token' | 'access_key'>
): string {
  if (link.access_url) {
    return toAbsoluteShareURL(link.access_url);
  }
  if (link.share_url) {
    return toAbsoluteShareURL(link.share_url);
  }
  if (link.token && link.access_key) {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    return `${origin}/share/${encodeURIComponent(link.token)}#key=${encodeURIComponent(link.access_key)}`;
  }
  if (!link.token) return '';
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/share/${encodeURIComponent(link.token)}`;
}

/** 获取不含提取码片段的纯分享网址。 */
export function pureShareURL(
  link: Pick<ShareLinkDTO, 'share_url' | 'access_url' | 'token'>
): string {
  if (link.share_url) {
    return toAbsoluteShareURL(link.share_url);
  }
  if (link.token) {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    return `${origin}/share/${encodeURIComponent(link.token)}`;
  }
  if (link.access_url) {
    const abs = toAbsoluteShareURL(link.access_url);
    const hashIndex = abs.indexOf('#');
    return hashIndex >= 0 ? abs.slice(0, hashIndex) : abs;
  }
  return '';
}

export function isShareLinkActive(
  link: Pick<ShareLinkDTO, 'revoked_at' | 'expires_at'>,
  nowMs: number
): boolean {
  if (link.revoked_at) return false;
  if (link.expires_at) {
    const expiresAt = Date.parse(link.expires_at);
    if (Number.isFinite(expiresAt) && expiresAt <= nowMs) return false;
  }
  return true;
}

export function formatRemoteProviderBadge(providerKind: string | undefined, isZh: boolean): string {
  switch ((providerKind || '').toLowerCase()) {
    case 'gmail_imap':
      return 'Gmail';
    case 'microsoft_graph':
    case 'microsoft_imap':
      return 'Outlook';
    case 'generic_imap':
      return 'IMAP';
    default:
      return isZh ? '外部邮箱' : 'External';
  }
}

export function shareTargetText(
  link: Pick<
    ShareLinkDTO,
    'resource_type' | 'mailbox_email' | 'mailbox_id' | 'remote_connection' | 'remote_connection_address' | 'remote_connection_id'
  >,
  text: ShareLinksLocale,
  isZh: boolean
): string {
  if (link.resource_type === 'mailbox') {
    return link.mailbox_email || (link.mailbox_id ? `${text.shareLinks.mailbox} #${link.mailbox_id}` : text.shareLinks.mailbox);
  }
  if (link.resource_type === 'remote_connection') {
    const addr = link.remote_connection?.address || link.remote_connection_address;
    if (addr) return addr;
    const connId = link.remote_connection?.id || link.remote_connection_id;
    const fallback = isZh ? '外部邮箱' : 'External mailbox';
    return connId ? `${fallback} #${connId}` : fallback;
  }
  return text.shareLinks.unsupportedResource;
}

export function formatDateTime(value: string | undefined, empty: string): string {
  if (!value) return empty;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString();
}

export function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatDateTimeLocal(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function isoToLocalDateTime(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return formatDateTimeLocal(date);
}

export function toRFC3339(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

/** 合并访问次数与最近访问时间，例如 "12 次 · 3 分钟前" 或 "0 次"。 */
export function formatShareAccessSummary(
  accessCount: number,
  lastAccessedAt: string | undefined,
  text: ShareLinksLocale
): string {
  const count = Number.isFinite(accessCount) && accessCount > 0 ? accessCount : 0;
  if (count === 0) {
    return text.shareLinks.visitsZero;
  }
  const countLabel = text.shareLinks.visitsCount.replace('{count}', String(count));
  if (!lastAccessedAt) return countLabel;
  const rel = relativeTime(lastAccessedAt);
  if (!rel || rel === '-') return countLabel;
  return `${countLabel} · ${rel}`;
}

export type ShareResultRow = {
  id: number;
  resourceType: ShareResourceType;
  target: string;
  note: string;
  directUrl: string;
  pureUrl: string;
  accessKey: string;
  keySet: boolean;
  expiresAt?: string;
  recoverable: boolean;
};

export function shareLinkToResultRow(
  link: ShareLinkDTO,
  text: ShareLinksLocale,
  isZh: boolean
): ShareResultRow {
  const directUrl = publicShareURL(link);
  const pureUrl = pureShareURL(link);
  const accessKey = (link.access_key || '').trim();
  return {
    id: link.id,
    resourceType: link.resource_type,
    target: shareTargetText(link, text, isZh),
    note: (link.note || '').trim(),
    directUrl,
    pureUrl,
    accessKey,
    keySet: Boolean(link.key_set ?? Boolean(accessKey)),
    expiresAt: link.expires_at,
    recoverable: Boolean(directUrl)
  };
}

export function revealedItemToResultRow(
  item: RevealedShareLinkItem,
  text: ShareLinksLocale,
  isZh: boolean
): ShareResultRow {
  const directUrl = publicShareURL({
    access_url: item.access_url,
    share_url: item.share_url,
    access_key: item.access_key
  });
  const pureUrl = pureShareURL({
    share_url: item.share_url,
    access_url: item.access_url
  });
  const accessKey = (item.access_key || '').trim();
  return {
    id: item.id,
    resourceType: item.resource_type,
    target: shareTargetText(item, text, isZh),
    note: (item.note || '').trim(),
    directUrl,
    pureUrl,
    accessKey,
    keySet: Boolean(item.key_set),
    expiresAt: item.expires_at,
    recoverable: Boolean(item.recoverable && directUrl)
  };
}

/** 构造剪贴板文本：单条仅复制直达链接，多条按「邮箱  直达链接」逐行输出便于分发。 */
export function formatRowsForClipboard(rows: ShareResultRow[]): string {
  const valid = rows.filter((row) => row.recoverable && row.directUrl);
  if (valid.length === 0) return '';
  if (valid.length === 1) return valid[0].directUrl;
  return valid.map((row) => `${row.target}  ${row.directUrl}`).join('\n');
}

/** 构造 TXT 导出内容（每行：邮箱\t直达链接\t提取码）。 */
export function formatRowsAsTXT(rows: ShareResultRow[], noKeyLabel: string): string {
  return rows
    .filter((row) => row.recoverable && row.directUrl)
    .map((row) => `${row.target}\t${row.directUrl}\t${row.accessKey || noKeyLabel}`)
    .join('\n');
}

/** CSV 单元格安全转义：防公式注入并正确包裹逗号/引号/换行。 */
export function escapeCSVCell(raw: string): string {
  let value = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (/^[=+\-@\t]/.test(value)) {
    value = `'${value}`;
  }
  if (/[",\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 构造 CSV 导出内容（含表头，带 Excel UTF-8 BOM）。 */
export function formatRowsAsCSV(
  rows: ShareResultRow[],
  text: ShareLinksLocale,
  isZh: boolean
): string {
  const headers = isZh
    ? ['目标邮箱', '类型', '备注', '直达链接', '纯网址', '提取码', '过期时间']
    : ['Target Email', 'Type', 'Note', 'Direct URL', 'Share URL', 'Access Key', 'Expires At'];
  const lines = [headers.map(escapeCSVCell).join(',')];
  for (const row of rows) {
    if (!row.recoverable || !row.directUrl) continue;
    const typeLabel = row.resourceType === 'remote_connection'
      ? text.shareLinks.typeRemote
      : text.shareLinks.typeMailbox;
    const expiryLabel = formatDateTime(row.expiresAt, text.shareLinks.noExpiry);
    const cells = [
      row.target,
      typeLabel,
      row.note,
      row.directUrl,
      row.pureUrl,
      row.accessKey,
      expiryLabel
    ];
    lines.push(cells.map(escapeCSVCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

export function buildExportFilename(ext: 'txt' | 'csv', now = new Date()): string {
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  return `jovemail-share-links-${stamp}.${ext}`;
}

export function downloadTextFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}
