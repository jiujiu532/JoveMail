import type { useText } from '../../locales';
import type { MailboxStats } from './types';

type Text = ReturnType<typeof useText>;

type ApiKeyMailboxNotice = {
  key: 'public-domain-requirement' | 'domain-mailbox-quota';
  tone: 'info' | 'warning';
  message: string;
};

export function buildApiKeyCreatedNotices(text: Text, stats: MailboxStats | undefined, en: boolean): ApiKeyMailboxNotice[] {
  if (!stats) return [];
  const notices: ApiKeyMailboxNotice[] = [];
  if (stats.require_public_domain) {
    notices.push({
      key: 'public-domain-requirement',
      tone: stats.has_public_domain ? 'info' : 'warning',
      message: stats.has_public_domain ? text.apiKeys.requirePublicDomainReady : text.apiKeys.requirePublicDomainMissing
    });
  }
  const limit = stats.domain_mailbox_daily_limit;
  const today = stats.domain_mailbox_today;
  const remaining = stats.domain_mailbox_remaining;
  if (limit != null && limit > 0 && today != null && remaining != null) {
    notices.push({
      key: 'domain-mailbox-quota',
      tone: remaining === 0 ? 'warning' : 'info',
      message: en ? `Domain mailboxes today · ${today} / ${limit} · ${remaining} left` : `公共与私有域名今日共建箱 ${today} / ${limit}，剩余 ${remaining}`
    });
  }
  return notices;
}
