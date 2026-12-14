import { Inbox, ShieldAlert } from 'lucide-react';
import type { MailboxStats } from '../../api';
import type { InboxText } from './types';

type MailboxStatsBarProps = {
  text: InboxText;
  stats?: MailboxStats;
};

export function MailboxStatsBar({ text, stats }: MailboxStatsBarProps) {
  if (!stats) return null;

  return (
    <div className="mailbox-stats-bar">
      <div className="mailbox-stats-row">
        <Inbox size={14} className="shrink-0 text-[var(--muted)]" aria-hidden="true" />
        <span>
          {stats.public_mailbox_daily_limit > 0
            ? text.inbox.publicMailboxStats
                .replace('{today}', String(stats.public_mailbox_today))
                .replace('{dailyLimit}', String(stats.public_mailbox_daily_limit))
                .replace('{total}', String(stats.public_mailbox_created))
            : text.inbox.publicMailboxNoLimit
                .replace('{today}', String(stats.public_mailbox_today))
                .replace('{total}', String(stats.public_mailbox_created))
          }
        </span>
      </div>
      <div className="mailbox-stats-row">
        <Inbox size={14} className="shrink-0 text-[var(--muted)]" aria-hidden="true" />
        <span>{text.inbox.privateMailboxStats.replace('{total}', String(stats.private_mailbox_created))}</span>
      </div>
      {stats.require_public_domain && !stats.has_public_domain && (
        <div className="mailbox-stats-row text-[var(--bad)]">
          <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
          <span>{text.inbox.requirePublicDomainHint}</span>
        </div>
      )}
    </div>
  );
}
