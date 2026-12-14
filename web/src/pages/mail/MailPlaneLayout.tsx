import type { ReactNode } from 'react';
import { EmptyState } from '../../components/shared';
import { PageHeader, Panel } from '../../components/ui';
import { useText } from '../../locales';
import '../../styles/inbox.css';

export type MailPlaneMobileStep = 'mailboxes' | 'messages' | 'detail';

type MailPlaneLayoutProps = {
  left: ReactNode;
  middle?: ReactNode;
  right?: ReactNode;
  workspace?: ReactNode;
  emptyStage?: ReactNode;
  mobileStep?: MailPlaneMobileStep;
};

export function MailPlaneLayout({
  left,
  middle,
  right,
  workspace,
  emptyStage,
  mobileStep = 'mailboxes'
}: MailPlaneLayoutProps) {
  const isEmptyStage = Boolean(emptyStage);
  const layoutClass = isEmptyStage
    ? 'inbox-layout inbox-layout-empty-stage'
    : workspace
      ? 'inbox-layout inbox-layout-workspace'
      : 'inbox-layout';

  return (
    <div className={layoutClass}>
      <section
        className={`panel inbox-column inbox-mailbox-column ${!isEmptyStage && mobileStep !== 'mailboxes' ? 'inbox-drilldown-hidden' : ''}`}
      >
        {left}
      </section>
      {isEmptyStage ? (
        <section className="panel inbox-empty-stage-pane" aria-live="polite">
          {emptyStage}
        </section>
      ) : workspace ? (
        <div className={`inbox-workspace-pane ${mobileStep === 'mailboxes' ? 'inbox-drilldown-hidden' : ''}`}>
          {workspace}
        </div>
      ) : (
        <>
          <section
            className={`panel inbox-column inbox-message-column ${mobileStep !== 'messages' ? 'inbox-drilldown-hidden' : ''}`}
          >
            {middle ?? <EmptyState variant="fill" label="" />}
          </section>
          <div className={`inbox-detail-pane ${mobileStep !== 'detail' ? 'inbox-drilldown-hidden' : ''}`}>
            {right ?? <EmptyState variant="fill" label="" />}
          </div>
        </>
      )}
    </div>
  );
}

export function PlaneClosedNotice({ title, description }: { title: string; description?: string }) {
  const text = useText();
  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader title={title} description={description} />
        <EmptyState label={text.placeholders.planeClosed} />
      </Panel>
    </div>
  );
}
