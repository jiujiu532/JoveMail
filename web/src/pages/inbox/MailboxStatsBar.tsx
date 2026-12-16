import { ShieldAlert } from 'lucide-react';
import type { MailboxStats } from '../../api';
import type { InboxText } from './types';

type MailboxStatsBarProps = {
  text: InboxText;
  stats?: MailboxStats;
  variant?: 'header' | 'inline';
};

/** 域名邮箱统计：默认作为紧凑微指标嵌入左栏标题右侧，避免挤占列表高度 */
export function MailboxStatsBar({ text, stats, variant = 'header' }: MailboxStatsBarProps) {
  if (!stats) return null;

  const publicTip = stats.public_mailbox_daily_limit > 0
    ? text.inbox.publicMailboxStats
        .replace('{today}', String(stats.public_mailbox_today))
        .replace('{dailyLimit}', String(stats.public_mailbox_daily_limit))
        .replace('{total}', String(stats.public_mailbox_created))
    : text.inbox.publicMailboxNoLimit
        .replace('{today}', String(stats.public_mailbox_today))
        .replace('{total}', String(stats.public_mailbox_created));
  const privateTip = text.inbox.privateMailboxStats.replace('{total}', String(stats.private_mailbox_created));

  if (variant === 'header') {
    const publicShort = stats.public_mailbox_daily_limit > 0
      ? `${stats.public_mailbox_today}/${stats.public_mailbox_daily_limit}`
      : String(stats.public_mailbox_created);
    return (
      <div className="mailbox-header-stats" aria-label={`${publicTip} · ${privateTip}`}>
        <span className="mailbox-header-stat-pill" title={publicTip}>
          <span className="mailbox-header-stat-label">{text.inbox.publicMailboxShortLabel}</span>
          <strong className="mailbox-header-stat-val">{publicShort}</strong>
        </span>
        <span className="mailbox-header-stat-pill" title={privateTip}>
          <span className="mailbox-header-stat-label">{text.inbox.privateMailboxShortLabel}</span>
          <strong className="mailbox-header-stat-val">{stats.private_mailbox_created}</strong>
        </span>
      </div>
    );
  }

  return (
    <div className="mailbox-stats-bar">
      <div className="mailbox-stats-row">
        <span>{publicTip}</span>
      </div>
      <div className="mailbox-stats-row">
        <span>{privateTip}</span>
      </div>
    </div>
  );
}

/** 需要先接入公开域时的轻量告警条 */
export function MailboxStatsAlert({ text, stats }: { text: InboxText; stats?: MailboxStats }) {
  if (!stats || !stats.require_public_domain || stats.has_public_domain) return null;
  return (
    <div className="mailbox-stats-alert" role="status">
      <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
      <span>{text.inbox.requirePublicDomainHint}</span>
    </div>
  );
}
