import { cn } from '../../lib/utils';

export type EmptyStateVariant = 'box' | 'quiet' | 'fill';

export function EmptyState({
  label,
  variant = 'box',
  className
}: {
  label: string;
  variant?: EmptyStateVariant;
  className?: string;
}) {
  return (
    <div className={cn('empty-state', `empty-state-${variant}`, className)} role="status" aria-live="polite">
      {label}
    </div>
  );
}
