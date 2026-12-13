import { useEffect, useId, useRef } from 'react';
import { Check, Copy, RefreshCw, X } from 'lucide-react';
import { IconButton } from '../../components/shared';
import { Button } from '../../components/ui';
import { copy } from '../../lib/clipboard';
import { useText } from '../../locales';
import { useAppStore } from '../../store';

export type DeliveredMailboxItem = {
  id: number;
  address: string;
  label?: string;
  badge?: string;
  expiresAt?: string | null;
};

export type MailPurchaseReceiptState =
  | { kind: 'batch'; items: DeliveredMailboxItem[] }
  | { kind: 'unconfirmed' };

type Props = {
  receipt: MailPurchaseReceiptState;
  selectedId: number | null;
  onSelect: (id: number) => void;
  onClose: () => void;
  onRefresh: () => void;
  refreshing: boolean;
};

function formatCompactLease(expiresAt: string | null | undefined, language: string, noExpiry: string, expiresLabel: string) {
  if (!expiresAt) return noExpiry;
  const stamp = new Date(expiresAt);
  if (Number.isNaN(stamp.getTime())) return noExpiry;
  const formatted = stamp.toLocaleString(language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
  return expiresLabel.replace('{time}', formatted);
}

export function MailPurchaseReceipt({
  receipt,
  selectedId,
  onSelect,
  onClose,
  onRefresh,
  refreshing
}: Props) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const headingId = useId();
  const headerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    headerRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [receipt]);

  return (
    <section
      aria-labelledby={headingId}
      className="mail-purchase-receipt"
    >
      <div ref={headerRef} className="mail-purchase-receipt-head">
        <div className="min-w-0 flex items-center gap-1.5">
          {receipt.kind === 'batch' ? (
            <span className="mail-receipt-dot" aria-hidden="true">
              <Check size={11} />
            </span>
          ) : null}
          <h3 id={headingId} className="text-xs font-semibold leading-snug text-[var(--foreground)]">
            <span role="status" aria-atomic="true">
              {receipt.kind === 'batch'
                ? text.placeholders.batchDelivered.replace('{count}', String(receipt.items.length))
                : text.placeholders.buyUnconfirmed}
            </span>
          </h3>
        </div>
        <IconButton title={text.common.close} onClick={onClose} className="shrink-0">
          <X size={14} aria-hidden="true" />
        </IconButton>
      </div>

      {receipt.kind === 'batch' ? (
        <ul className="mail-purchase-receipt-list">
          {receipt.items.map((item) => {
            const active = item.id === selectedId;
            return (
              <li
                key={item.id}
                className={`mailbox-row mailbox-row-compact ${active ? 'mailbox-row-active' : ''}`}
              >
                <button
                  type="button"
                  className="mailbox-row-main"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelect(item.id)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-[var(--foreground)]">
                      {item.label || item.address}
                    </span>
                    <span className="mail-row-submeta">
                      {item.badge ? <span className="mail-inline-chip">{item.badge}</span> : null}
                      <span>
                        {formatCompactLease(
                          item.expiresAt,
                          language,
                          text.placeholders.leaseNoExpiry,
                          text.placeholders.leaseExpires
                        )}
                      </span>
                    </span>
                  </span>
                </button>
                {item.address ? (
                  <IconButton
                    title={text.placeholders.copyAddress}
                    className="shrink-0"
                    onClick={(event) => {
                      event.stopPropagation();
                      void copy(item.address, {
                        event,
                        toastMessage: text.placeholders.addressCopied
                      });
                    }}
                  >
                    <Copy size={13} aria-hidden="true" />
                  </IconButton>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="grid gap-2">
          <p className="text-xs leading-relaxed text-[var(--muted)]">{text.placeholders.receiptCheckBoxes}</p>
          <Button
            variant="secondary"
            size="sm"
            leadingIcon={<RefreshCw size={13} />}
            loading={refreshing}
            onClick={onRefresh}
          >
            {text.placeholders.refreshBoxes}
          </Button>
        </div>
      )}
    </section>
  );
}
