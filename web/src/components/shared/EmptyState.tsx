import { AlertCircle, CheckCircle2, Inbox } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../../lib/utils';

export type EmptyStateVariant = 'box' | 'quiet' | 'fill' | 'table';
export type EmptyStateTone = 'accent' | 'neutral' | 'ok' | 'error';

export function EmptyState({
  label,
  description,
  icon,
  action,
  variant = 'box',
  tone = 'accent',
  compact = false,
  hideIcon = false,
  className
}: {
  label: string;
  description?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  variant?: EmptyStateVariant;
  tone?: EmptyStateTone;
  compact?: boolean;
  hideIcon?: boolean;
  className?: string;
}) {
  const hasLabel = label.trim().length > 0;
  const resolvedIcon = hideIcon
    ? null
    : icon !== undefined
      ? icon
      : tone === 'error'
        ? <AlertCircle size={variant === 'quiet' ? 14 : 18} strokeWidth={1.7} />
        : tone === 'ok'
          ? <CheckCircle2 size={variant === 'quiet' ? 14 : 18} strokeWidth={1.7} />
          : <Inbox size={variant === 'quiet' ? 14 : 18} strokeWidth={1.65} />;

  // 空占位（如三栏布局空白槽）不渲染装饰徽标
  if (!hasLabel && !description && !action) {
    return (
      <div className={cn('empty-state', `empty-state-${variant}`, 'is-blank', className)} role="status" aria-live="polite" />
    );
  }

  if (variant === 'quiet') {
    return (
      <div
        className={cn('empty-state', 'empty-state-quiet', `is-tone-${tone}`, compact && 'is-compact', className)}
        role="status"
        aria-live="polite"
      >
        {resolvedIcon ? <span className="empty-state-quiet-icon" aria-hidden="true">{resolvedIcon}</span> : null}
        <span className="empty-state-quiet-copy">
          <span className="empty-state-quiet-title">{label}</span>
          {description ? <span className="empty-state-quiet-desc">{description}</span> : null}
        </span>
        {action ? <span className="empty-state-action">{action}</span> : null}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'empty-state',
        `empty-state-${variant}`,
        `is-tone-${tone}`,
        compact && 'is-compact',
        className
      )}
      role="status"
      aria-live="polite"
    >
      {resolvedIcon ? (
        <span className="empty-state-badge" aria-hidden="true">
          {resolvedIcon}
        </span>
      ) : null}
      <div className="empty-state-copy">
        {hasLabel ? <p className="empty-state-title">{label}</p> : null}
        {description ? <p className="empty-state-desc">{description}</p> : null}
      </div>
      {action ? <div className="empty-state-action">{action}</div> : null}
    </div>
  );
}
