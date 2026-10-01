import type { ReactNode } from 'react';
import { EmptyState } from '../../components/shared';
import { PageHeader, Panel } from '../../components/ui';
import { useText } from '../../locales';
import '../../styles/inbox.css';

export type MailPlaneMobileStep = 'mailboxes' | 'messages' | 'detail';

type MailPlaneLayoutProps = {
  left: ReactNode;
  middle: ReactNode;
  right: ReactNode;
  mobileStep?: MailPlaneMobileStep;
};

export function MailPlaneLayout({
  left,
  middle,
  right,
  mobileStep = 'mailboxes'
}: MailPlaneLayoutProps) {
  return (
    <div className="inbox-layout">
      <section
        className={`panel inbox-column inbox-mailbox-column ${mobileStep !== 'mailboxes' ? 'inbox-drilldown-hidden' : ''}`}
      >
        {left}
      </section>
      <section
        className={`panel inbox-column inbox-message-column ${mobileStep !== 'messages' ? 'inbox-drilldown-hidden' : ''}`}
      >
        {middle}
      </section>
      <div className={`inbox-detail-pane ${mobileStep !== 'detail' ? 'inbox-drilldown-hidden' : ''}`}>
        {right}
      </div>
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
