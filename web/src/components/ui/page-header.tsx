import { forwardRef, useContext } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../lib/utils';
import { ConsoleHubContext } from '../layout/ConsoleHubContext';
import { InfoTip } from '../shared/InfoTip';

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  eyebrow?: ReactNode;
  title?: ReactNode;
  /** 悬停提示文案：渲染为标题右侧圆形 ? 按钮，取代冗余长段副标题 */
  hint?: string;
  description?: ReactNode;
  actions?: ReactNode;
}

export const PageHeader = forwardRef<HTMLDivElement, PageHeaderProps>(function PageHeader(
  { className, eyebrow, title, hint, description, actions, children, ...props },
  ref
) {
  const Heading = useContext(ConsoleHubContext) ? 'h2' : 'h1';
  return (
    <div ref={ref} className={cn('ui-page-header', className)} {...props}>
      <div className="ui-page-header-copy">
        {eyebrow ? <div className="ui-page-header-eyebrow">{eyebrow}</div> : null}
        {title ? (
          <Heading className="ui-page-header-title">
            {hint ? (
              <span className="page-title-with-tip">
                <span>{title}</span>
                <InfoTip wide text={hint} />
              </span>
            ) : (
              title
            )}
          </Heading>
        ) : null}
        {description ? <p className="ui-page-header-description">{description}</p> : null}
        {children}
      </div>
      {actions ? <div className="ui-page-header-actions">{actions}</div> : null}
    </div>
  );
});
