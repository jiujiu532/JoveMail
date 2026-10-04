import { Mail, Mails } from 'lucide-react';
import { TitleWithHelp } from '../components/shared';
import { Button, PageHeader, Panel } from '../components/ui';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/automation.css';

/**
 * Legacy hash handoff for `#/remote-connections`.
 * Never silently falls back to dashboard — users must pick a provider module.
 */
export function RemoteConnectionsPage() {
  const setPage = useAppStore((state) => state.setPage);
  const text = useText();
  const rm = text.remoteMailbox;

  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader
          title={<TitleWithHelp title={rm.handoffTitle} help={rm.handoffHelp} />}
          description={rm.handoffDesc}
        />

        <div className="remote-handoff-grid">
          <div className="remote-handoff-card">
            <span className="remote-handoff-icon" aria-hidden>
              <Mail size={22} />
            </span>
            <span className="remote-handoff-title">{rm.handoffGmailTitle}</span>
            <span className="remote-handoff-desc">{rm.handoffGmailDesc}</span>
            <Button variant="primary" size="sm" onClick={() => setPage('advanced-mailboxes')}>
              {rm.handoffGmailCta}
            </Button>
          </div>

          <div className="remote-handoff-card">
            <span className="remote-handoff-icon" aria-hidden>
              <Mails size={22} />
            </span>
            <span className="remote-handoff-title">{rm.handoffOutlookTitle}</span>
            <span className="remote-handoff-desc">{rm.handoffOutlookDesc}</span>
            <Button variant="primary" size="sm" onClick={() => setPage('advanced-mailboxes')}>
              {rm.handoffOutlookCta}
            </Button>
          </div>
        </div>
      </Panel>
    </div>
  );
}
