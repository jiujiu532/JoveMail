import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { IconButton } from '../../components/shared';
import { Button } from '../../components/ui';
import type { Language } from '../../store';
import type { InboxText } from './types';
import type { MailboxReceipt } from './useMailboxGeneration';
import { formatCount } from './utils';

type Props = {
  text: InboxText;
  language: Language;
  receipt: MailboxReceipt;
  selectedEmail: string;
  onSelect: (item: { email: string }) => void;
  onClose: () => void;
  onRefresh: () => void;
  refreshing: boolean;
};

export function MailboxGenerationReceipt({
  text, language, receipt, selectedEmail, onSelect, onClose, onRefresh, refreshing
}: Props) {
  const heading = useId();
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    header.current?.scrollIntoView?.({ block: 'nearest' });
  }, [receipt]);

  return (
    <section aria-labelledby={heading} className="inbox-generation-receipt min-w-0 border-b border-[var(--border)] pb-3 text-sm">
      <div ref={header} className="flex items-center justify-between gap-2">
        <h3 id={heading} className="font-semibold">
          <span role="status" aria-atomic="true">
            {receipt.kind === 'batch' ? formatCount(text.inbox.batchGenerated, receipt.items.length) : text.inbox.generationUnconfirmed}
          </span>
        </h3>
        <IconButton title={text.common.close} onClick={onClose} className="shrink-0">
          <X size={16} aria-hidden="true" />
        </IconButton>
      </div>
      {receipt.kind === 'batch' ? (
        <ul>
          {receipt.items.map((item) => (
            <li
              key={item.id}
              className={`mailbox-row mailbox-row-select-only focus-within:inset-ring-2 focus-within:inset-ring-[var(--focus)] ${item.email === selectedEmail ? 'mailbox-row-active' : ''}`}
            >
              <button
                type="button"
                className="mailbox-row-main"
                aria-current={item.email === selectedEmail ? 'true' : undefined}
                onClick={() => onSelect(item)}
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="block font-medium">{item.email}</span>
                  <span className="block text-xs text-[var(--muted)]">
                    {item.expires_at ? (
                      <time dateTime={item.expires_at}>
                        {text.placeholders.leaseExpires.replace('{time}', new Date(item.expires_at).toLocaleString(language))}
                      </time>
                    ) : text.placeholders.leaseNoExpiry}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <>
          <p className="mb-2 text-[var(--muted)]">{text.inbox.checkMailboxes}</p>
          <Button variant="secondary" size="sm" onClick={onRefresh} loading={refreshing}>{text.inbox.refreshMailboxes}</Button>
        </>
      )}
    </section>
  );
}
