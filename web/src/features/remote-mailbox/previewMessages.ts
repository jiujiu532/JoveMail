import type { MessageDetail, MessageSummary } from '../../api';
import type { LiveRemoteMessage } from './remoteMailboxApi';

/** UI-only sample mail. Never posted to /api/remote-* and never written to the mail store. */
export const PREVIEW_MESSAGE_PREFIX = 'preview-';

const SAMPLE_RECIPIENT = 'qa1@gmail.com';
const EXPIRES = '2026-12-31T16:00:00.000Z';

export const PREVIEW_IMPORTED_MESSAGES: MessageSummary[] = [
  {
    id: 'preview-imported-1',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'security@accounts.google.com',
    from_name: 'Google',
    subject: '新设备登录提醒',
    seen: false,
    preview: '我们检测到一次来自 Chrome on Windows 的登录。若不是你本人操作，请立即检查账号。',
    attachment_count: 0,
    created_at: '2026-10-05T04:18:00.000Z',
    expires_at: EXPIRES
  },
  {
    id: 'preview-imported-2',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'noreply@github.com',
    from_name: 'GitHub',
    subject: 'Your verification code is 482193',
    verification_code: '482193',
    seen: false,
    preview: 'Enter 482193 to finish signing in. This code expires in 10 minutes.',
    attachment_count: 0,
    created_at: '2026-10-05T03:41:00.000Z',
    expires_at: EXPIRES
  },
  {
    id: 'preview-imported-3',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'receipts@stripe.com',
    from_name: 'Stripe',
    subject: 'Receipt for JoveMail Pro — $12.00',
    seen: true,
    preview: 'Payment of $12.00 USD succeeded. Invoice INV-10428 is attached for your records.',
    attachment_count: 1,
    created_at: '2026-10-04T11:05:00.000Z',
    expires_at: EXPIRES
  },
  {
    id: 'preview-imported-4',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'billing@cloudflare.com',
    from_name: 'Cloudflare',
    subject: 'Your MX records finished propagating',
    seen: true,
    preview: 'mail.example.com now answers on the published MX. TTL remaining: 42 minutes.',
    attachment_count: 0,
    created_at: '2026-10-04T02:12:00.000Z',
    expires_at: EXPIRES
  },
  {
    id: 'preview-imported-5',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'notifications@linear.app',
    from_name: 'Linear',
    subject: '[JoveMail] 高级邮箱工作区发丝线对比',
    seen: true,
    preview: 'Issue JOV-204 moved to In Review. Assignee unchanged.',
    attachment_count: 0,
    created_at: '2026-10-03T09:44:00.000Z',
    expires_at: EXPIRES
  },
  {
    id: 'preview-imported-6',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'support@notion.so',
    from_name: 'Notion',
    subject: 'Weekly digest: 3 pages shared with you',
    seen: true,
    preview: 'Ops console, DNS runbook, and the remote-mail plane notes were shared this week.',
    attachment_count: 0,
    created_at: '2026-10-01T08:00:00.000Z',
    expires_at: EXPIRES
  }
];

export const PREVIEW_IMPORTED_DETAILS: Record<string, MessageDetail> = {
  'preview-imported-1': {
    id: 'preview-imported-1',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'security@accounts.google.com',
    from_name: 'Google',
    subject: '新设备登录提醒',
    seen: false,
    html_content:
      '<div style="font-family:system-ui,sans-serif;line-height:1.55;color:#111">' +
      '<p>我们检测到一次新的登录：</p>' +
      '<p><strong>Chrome on Windows</strong> · 约 4 分钟前</p>' +
      '<p>若不是你本人操作，请立刻检查账号安全设置。这封信只用于控制台布局预览，不会写入连接。</p>' +
      '</div>',
    text_content:
      '我们检测到一次新的登录：Chrome on Windows。若不是你本人操作，请立刻检查账号安全设置。',
    created_at: '2026-10-05T04:18:00.000Z',
    expires_at: EXPIRES
  },
  'preview-imported-2': {
    id: 'preview-imported-2',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'noreply@github.com',
    from_name: 'GitHub',
    subject: 'Your verification code is 482193',
    verification_code: '482193',
    seen: false,
    text_content: 'Enter 482193 to finish signing in.\n\nThis code expires in 10 minutes.\nIf you did not request it, you can ignore this message.',
    created_at: '2026-10-05T03:41:00.000Z',
    expires_at: EXPIRES
  },
  'preview-imported-3': {
    id: 'preview-imported-3',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'receipts@stripe.com',
    from_name: 'Stripe',
    subject: 'Receipt for JoveMail Pro — $12.00',
    seen: true,
    html_content:
      '<div style="font-family:system-ui,sans-serif;line-height:1.55;color:#111">' +
      '<p>Payment of <strong>$12.00 USD</strong> succeeded.</p>' +
      '<p>Invoice <code>INV-10428</code> is attached for your records.</p>' +
      '<p style="color:#666;font-size:13px">Sample preview only. Not a real charge.</p>' +
      '</div>',
    attachment_count: 1,
    created_at: '2026-10-04T11:05:00.000Z',
    expires_at: EXPIRES
  },
  'preview-imported-4': {
    id: 'preview-imported-4',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'billing@cloudflare.com',
    from_name: 'Cloudflare',
    subject: 'Your MX records finished propagating',
    seen: true,
    text_content:
      'mail.example.com now answers on the published MX.\nTTL remaining: 42 minutes.\n\nThis is sample copy for the advanced-mailbox workspace.',
    created_at: '2026-10-04T02:12:00.000Z',
    expires_at: EXPIRES
  },
  'preview-imported-5': {
    id: 'preview-imported-5',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'notifications@linear.app',
    from_name: 'Linear',
    subject: '[JoveMail] 高级邮箱工作区发丝线对比',
    seen: true,
    html_content:
      '<div style="font-family:system-ui,sans-serif;line-height:1.55;color:#111">' +
      '<p>Issue <strong>JOV-204</strong> moved to In Review.</p>' +
      '<p>Assignee unchanged. This row exists so the filled list has mixed read/unread density.</p>' +
      '</div>',
    created_at: '2026-10-03T09:44:00.000Z',
    expires_at: EXPIRES
  },
  'preview-imported-6': {
    id: 'preview-imported-6',
    recipient: SAMPLE_RECIPIENT,
    from_address: 'support@notion.so',
    from_name: 'Notion',
    subject: 'Weekly digest: 3 pages shared with you',
    seen: true,
    text_content:
      'Ops console, DNS runbook, and the remote-mail plane notes were shared this week.\nOpen the workspace to compare list and detail density.',
    created_at: '2026-10-01T08:00:00.000Z',
    expires_at: EXPIRES
  }
};

export const PREVIEW_LIVE_MESSAGES: LiveRemoteMessage[] = [
  {
    provider_message_id: 'preview-live-1',
    subject: 'Microsoft account security code',
    from_address: 'account-security-noreply@accountprotection.microsoft.com',
    from_name: 'Microsoft account team',
    preview: 'Your security code is 917204. It expires in 15 minutes.',
    received_at: '2026-10-05T05:02:00.000Z',
    is_read: false,
    folder: 'inbox',
    has_attachments: false,
    body_text: 'Your security code is 917204.\n\nIt expires in 15 minutes.\nSample live snapshot — not fetched from Graph.',
    source: 'graph'
  },
  {
    provider_message_id: 'preview-live-2',
    subject: 'Your package is out for delivery',
    from_address: 'shipment-tracking@notify.amazon.com',
    from_name: 'Amazon',
    preview: 'Arriving today, 14:00–18:00. Track package 1Z999AA10123456784.',
    received_at: '2026-10-05T01:20:00.000Z',
    is_read: true,
    folder: 'inbox',
    has_attachments: false,
    body_html:
      '<div style="font-family:system-ui,sans-serif;line-height:1.55;color:#111">' +
      '<p>Arriving today, <strong>14:00–18:00</strong>.</p>' +
      '<p>Track package <code>1Z999AA10123456784</code>.</p>' +
      '</div>',
    source: 'graph'
  },
  {
    provider_message_id: 'preview-live-3',
    subject: 'Calendar: standup moved to 10:30',
    from_address: 'calendar-notification@google.com',
    from_name: 'Google Calendar',
    preview: 'Daily standup was moved from 10:00 to 10:30. Room unchanged.',
    received_at: '2026-10-04T23:11:00.000Z',
    is_read: true,
    folder: 'inbox',
    has_attachments: false,
    body_text: 'Daily standup was moved from 10:00 to 10:30.\nRoom unchanged.',
    source: 'graph'
  }
];

export function isPreviewMessageId(id: string | null | undefined): boolean {
  return Boolean(id && id.startsWith(PREVIEW_MESSAGE_PREFIX));
}

export function previewImportedDetail(id: string): MessageDetail | undefined {
  return PREVIEW_IMPORTED_DETAILS[id];
}

export function filterPreviewImported(query: string): MessageSummary[] {
  return filterByQuery(PREVIEW_IMPORTED_MESSAGES, query);
}

export function filterPreviewLive(query: string): LiveRemoteMessage[] {
  return filterByQuery(PREVIEW_LIVE_MESSAGES, query);
}

function filterByQuery<T extends { subject: string; from_address: string; preview: string; from_name?: string }>(
  items: T[],
  query: string
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  return items.filter((item) => {
    const haystack = `${item.subject} ${item.from_address} ${item.from_name ?? ''} ${item.preview}`.toLowerCase();
    return haystack.includes(needle);
  });
}
