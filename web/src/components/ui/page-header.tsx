import { forwardRef, useContext } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../lib/utils';
import { ConsoleHubContext } from '../layout/ConsoleHubContext';

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  eyebrow?: ReactNode;
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}

export const PageHeader = forwardRef<HTMLDivElement, PageHeaderProps>(function PageHeader(
  { className, eyebrow, title, description, actions, children, ...props },
  ref
) {
  const Heading = useContext(ConsoleHubContext) ? 'h2' : 'h1';
  return (
    <div ref={ref} className={cn('ui-page-header', className)} {...props}>
      <div className="ui-page-header-copy">
        {eyebrow ? <div className="ui-page-header-eyebrow">{eyebrow}</div> : null}
        {title ? <Heading className="ui-page-header-title">{title}</Heading> : null}
        {description ? <p className="ui-page-header-description">{description}</p> : null}
        {children}
      </div>
      {actions ? <div className="ui-page-header-actions">{actions}</div> : null}
    </div>
  );
});
