import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState } from '../components/shared';
import { Button, PageHeader, Panel } from '../components/ui';
import { ConnectionCreateDialog, gmailFamilyConfig, outlookFamilyConfig } from '../features/remote-mailbox';
import { listRemoteConnections, remoteMailboxKeys } from '../features/remote-mailbox/remoteMailboxApi';
import type { HostedRemoteFamily } from '../lib/remoteFamilies';
import { isHostedRemoteFamily, isSelfBoundConnection, REMOTE_FAMILY_ORDER, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/automation.css';

export function ExternalAccountsPage() {
  const text = useText();
  const setPage = useAppStore((state) => state.setPage);
  const [createFamily, setCreateFamily] = useState<HostedRemoteFamily | null>(null);

  const gmailConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('gmail'),
    queryFn: () => listRemoteConnections('gmail')
  });
  const outlookConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('outlook'),
    queryFn: () => listRemoteConnections('outlook')
  });

  const mineRows = useMemo(
    () =>
      [...(gmailConnections.data ?? []), ...(outlookConnections.data ?? [])].filter((row) =>
        isSelfBoundConnection(row.access_mode)
      ),
    [gmailConnections.data, outlookConnections.data]
  );
  const hostedFamilies = REMOTE_FAMILY_ORDER.filter(isHostedRemoteFamily);
  const unhostedFamilies = REMOTE_FAMILY_ORDER.filter((family) => !isHostedRemoteFamily(family));

  return (
    <div className="automation-page external-account-page">
      <Panel className="automation-panel">
        <PageHeader
          title={text.page['external-accounts']}
          description={text.placeholders.externalDesc}
        />
        <div className="external-bind-row">
          {hostedFamilies.map((family) => (
            <Button key={family} variant="secondary" onClick={() => setCreateFamily(family)}>
              {text.placeholders.addSelfBound}
              {' · '}
              {remoteFamilyLabel(family, text)}
            </Button>
          ))}
        </div>
        {unhostedFamilies.length > 0 ? (
          <div className="external-unhosted-row">
            <span className="external-unhosted-label">{text.placeholders.unhostedFamily}</span>
            {unhostedFamilies.map((family) => (
              <span
                key={family}
                className="external-unhosted-chip"
                title={text.placeholders.unhostedHint}
              >
                {remoteFamilyLabel(family, text)}
              </span>
            ))}
          </div>
        ) : null}
        {mineRows.length === 0 ? (
          <EmptyState variant="quiet" label={text.placeholders.externalEmpty} />
        ) : (
          <ul className="external-account-list">
            {mineRows.map((row) => (
              <li key={row.id} className="external-account-item">
                <div className="min-w-0">
                  <div className="truncate font-medium">{row.display_name || row.address}</div>
                  <div className="truncate text-sm text-[var(--muted)]">{row.address}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
        <button className="btn-ghost justify-self-start" type="button" onClick={() => setPage('advanced-mailboxes')}>
          {text.placeholders.goReadAdvanced}
        </button>
      </Panel>
      <ConnectionCreateDialog
        open={createFamily === 'gmail'}
        config={gmailFamilyConfig}
        onClose={() => setCreateFamily(null)}
      />
      <ConnectionCreateDialog
        open={createFamily === 'outlook'}
        config={outlookFamilyConfig}
        onClose={() => setCreateFamily(null)}
      />
    </div>
  );
}
