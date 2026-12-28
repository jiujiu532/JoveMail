import { forwardRef, memo, useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { ChevronDown, Inbox, Mail, MailOpen } from 'lucide-react';
import type { MessageSummary } from '../../api';
import { EmptyState, SenderBrandAvatar } from '../../components/shared';
import { extractCode, relativeTime } from '../../lib/display';
import { VerificationCodeCopyButton } from '../../lib/VerificationCodeCopyButton';
import { mailListVariants, mailRowVariants } from './utils';
import type { InboxText } from './types';

type MessageListProps = {
  text: InboxText;
  email: string;
  items: MessageSummary[];
  total: number;
  selectedID: string;
  pulseIds: Set<string>;
  isLoading: boolean;
  isFetching: boolean;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  emptyLabel?: string;
  error: unknown;
  onRetry: () => void;
  shouldReduceMotion: boolean;
  onSelectMessage: (id: string) => void;
  onLoadMore?: () => void;
};

export const MessageList = forwardRef<HTMLDivElement, MessageListProps>(function MessageList({
  text,
  email,
  items,
  total: _total,
  selectedID,
  pulseIds,
  isLoading,
  isFetching,
  hasMore = false,
  isLoadingMore = false,
  emptyLabel = text.inbox.empty,
  error,
  onRetry,
  shouldReduceMotion,
  onSelectMessage,
  onLoadMore
}, ref) {
  const showInitialSkeleton = Boolean(email && !error && isLoading && items.length === 0);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const canLoadMore = hasMore && !error && !isFetching && !isLoadingMore;

  // 纯滚轮连续加载：滚近底部哨兵自动拉取后续邮件，无页码分页条
  useEffect(() => {
    if (!canLoadMore || !onLoadMore) return undefined;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries.some((entry) => entry.isIntersecting)) {
          onLoadMore();
        }
      },
      { rootMargin: '120px' }
    );
    observer.observe(node);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [canLoadMore, onLoadMore, items.length]);

  const handleScroll = (event: React.UIEvent<HTMLDivElement>) => {
    if (!canLoadMore || !onLoadMore) return;
    const el = event.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      onLoadMore();
    }
  };

  return (
    <div className="inbox-list-section inbox-message-list-section">
      <motion.div
        ref={ref}
        className="mail-list inbox-scroll-list"
        variants={mailListVariants(shouldReduceMotion, items.length)}
        initial="hidden"
        animate="show"
        role="list"
        aria-busy={isFetching || showInitialSkeleton || undefined}
        onScroll={handleScroll}
      >
        {items.map((message) => (
          <MessageRow
            key={message.id}
            text={text}
            message={message}
            expanded={selectedID === message.id}
            pulsing={pulseIds.has(message.id)}
            shouldReduceMotion={shouldReduceMotion}
            onSelect={() => onSelectMessage(selectedID === message.id ? '' : message.id)}
          />
        ))}
        {email && Boolean(error) && (
          <InboxListError
            label={error === 'changed' ? text.common.loadFailed : readErrorMessage(error)}
            actionLabel={items.length && error !== 'changed' ? text.common.retry : text.common.refresh}
            onRetry={onRetry}
          />
        )}
        {showInitialSkeleton && <MessageListSkeleton label={text.common.loading} />}
        {email && !error && !isLoading && items.length === 0 && (
          <EmptyState
            variant="fill"
            tone="neutral"
            icon={<Mail size={18} strokeWidth={1.65} />}
            label={emptyLabel}
          />
        )}
        {!email && (
          <EmptyState
            variant="fill"
            tone="neutral"
            icon={<Inbox size={18} strokeWidth={1.65} />}
            label={text.inbox.start}
          />
        )}
        {email && hasMore && !error && (
          <div ref={sentinelRef} className="mail-scroll-sentinel" aria-live="polite">
            {isLoadingMore ? <span>{text.common.loading}</span> : null}
          </div>
        )}
      </motion.div>
    </div>
  );
});

const MESSAGE_LIST_SKELETON_ROWS = [
  { title: '68%', sender: '46%', time: '3.7rem' },
  { title: '78%', sender: '58%', time: '3.1rem' },
  { title: '52%', sender: '40%', time: '4.2rem' },
  { title: '72%', sender: '50%', time: '3.4rem' },
  { title: '60%', sender: '44%', time: '3.9rem' },
  { title: '82%', sender: '56%', time: '3.2rem' }
] as const;

function MessageListSkeleton({ label }: { label: string }) {
  return (
    <div className="mail-list-skeleton">
      <span className="sr-only" role="status" aria-live="polite">{label}</span>
      <div className="mail-list-skeleton-rows" aria-hidden="true">
        {MESSAGE_LIST_SKELETON_ROWS.map((row, index) => (
          <div className="mail-row-card mail-row-skeleton-card" key={`mail-row-skeleton-${index}`}>
            <div className="mail-row mail-row-skeleton">
              <div className="mail-row-summary">
                <span className="mail-skeleton-line mail-skeleton-avatar" />
                <span className="mail-skeleton-stack">
                  <span className="mail-skeleton-line mail-skeleton-title" style={{ width: row.title }} />
                  <span className="mail-skeleton-line mail-skeleton-subtitle" style={{ width: row.sender }} />
                </span>
              </div>
              <div className="mail-row-side mail-row-skeleton-side">
                <span className="mail-skeleton-line mail-skeleton-time" style={{ width: row.time }} />
                <span className="mail-skeleton-line mail-skeleton-icon" />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

type MessageRowProps = {
  text: InboxText;
  message: MessageSummary;
  expanded: boolean;
  pulsing: boolean;
  shouldReduceMotion: boolean;
  onSelect: () => void;
};

export const MessageRow = memo(function MessageRow({
  text,
  message,
  expanded,
  pulsing,
  shouldReduceMotion,
  onSelect
}: MessageRowProps) {
  const code = extractCode(message);

  return (
    <motion.div
      variants={mailRowVariants(shouldReduceMotion)}
      className="mail-row-card"
      data-row-key={message.id}
      style={pulsing ? { animation: 'mail-pulse 2.5s ease-out both' } : undefined}
      role="listitem"
    >
      <div className={`mail-row ${expanded ? 'mail-row-active' : ''}`}>
        <button
          type="button"
          className="mail-row-select"
          onClick={onSelect}
          aria-current={expanded ? 'true' : undefined}
        >
          <div className="mail-row-summary">
            <SenderBrandAvatar fromAddress={message.from_address} fromName={message.from_name} size="sm" className="mail-row-avatar" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                {expanded ? <MailOpen size={15} className="shrink-0 text-[var(--focus)]" /> : null}
                <span className="truncate text-sm font-medium">{message.subject || text.common.noSubject}</span>
              </div>
              <div className="truncate text-xs text-[var(--muted)]">
                {message.from_name || message.from_address || 'unknown'}
              </div>
            </div>
          </div>
          <div className="mail-row-side">
            <time className="text-xs text-[var(--muted)]">{relativeTime(message.created_at)}</time>
            <ChevronDown size={14} className={`mail-row-mobile-chevron ${expanded ? 'rotate-180' : ''}`} />
          </div>
        </button>
        {code && <VerificationCodeCopyButton code={code} compact className="mail-code-pill" />}
      </div>
      {expanded && (
        <motion.div
          className="mail-row-details"
          initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
          animate={shouldReduceMotion ? { opacity: 1 } : { opacity: 1, height: 'auto' }}
          transition={{ duration: shouldReduceMotion ? 0.08 : 0.18, ease: 'easeOut' }}
        >
          <div className="truncate">{message.recipient}</div>
          {message.preview && <p>{message.preview}</p>}
        </motion.div>
      )}
    </motion.div>
  );
});

function InboxListError({ label, actionLabel, onRetry }: { label: string; actionLabel: string; onRetry: () => void }) {
  return (
    <div className="inbox-list-error" role="alert">
      <span>{label}</span>
      <button className="btn-secondary btn-sm" type="button" onClick={onRetry}>
        {actionLabel}
      </button>
    </div>
  );
}

function readErrorMessage(error: unknown) {
  return error instanceof Error && error.message ? error.message : 'Request failed';
}
