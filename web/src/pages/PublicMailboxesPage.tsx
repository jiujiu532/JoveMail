import { useState } from 'react';
import { EmptyState } from '../components/shared';
import { useMailPlanes } from '../hooks/useMailPlanes';
import { useText } from '../locales';
import { MailPlaneLayout, PlaneClosedNotice } from './mail/MailPlaneLayout';
import '../styles/inbox.css';
import '../styles/automation.css';

export function PublicMailboxesPage() {
  const text = useText();
  const planes = useMailPlanes();
  const [picked, setPicked] = useState(false);

  if (planes.data && !planes.data.public_enabled) {
    return <PlaneClosedNotice title={text.page['public-mailboxes']} description={text.placeholders.publicDesc} />;
  }

  return (
    <MailPlaneLayout
      left={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2>{text.page['public-mailboxes']}</h2>
              <p>{text.placeholders.publicDesc}</p>
            </div>
          </div>
          <EmptyState label={text.placeholders.publicEmpty} />
          <button
            type="button"
            className={`mailbox-row mailbox-row-select-only ${picked ? 'mailbox-row-active' : ''}`}
            onClick={() => setPicked(true)}
          >
            <span className="mailbox-row-main">
              <span className="min-w-0 flex-1 truncate font-medium">{text.placeholders.publicPickSource}</span>
            </span>
          </button>
        </>
      )}
      middle={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2>{text.inbox.messages}</h2>
              <p>{picked ? text.placeholders.publicNeedCredential : text.placeholders.publicPickSource}</p>
            </div>
          </div>
          <EmptyState label={picked ? text.placeholders.publicNeedCredential : text.placeholders.publicPickSource} />
        </>
      )}
      right={<EmptyState label={text.inbox.selectMessage} />}
    />
  );
}
