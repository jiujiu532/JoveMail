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

  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader
          title={text.page['external-accounts']}
          description={text.placeholders.externalDesc}
        />
        <div className="flex flex-wrap gap-2">
          {REMOTE_FAMILY_ORDER.map((family) => {
            const hosted = isHostedRemoteFamily(family);
            return (
              <Button
                key={family}
                variant="secondary"
                disabled={!hosted}
                title={hosted ? undefined : text.placeholders.unhostedHint}
                onClick={() => {
                  if (!hosted) return;
                  setCreateFamily(family);
                }}
              >
                {hosted ? text.placeholders.addSelfBound : text.placeholders.unhostedFamily}
                {' · '}
                {remoteFamilyLabel(family, text)}
              </Button>
            );
          })}
        </div>
        {mineRows.length === 0 ? (
          <EmptyState label={text.placeholders.externalEmpty} />
        ) : (
          <ul className="grid gap-2">
            {mineRows.map((row) => (
              <li key={row.id} className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
                <div className="min-w-0">
                  <div className="truncate font-medium">{row.display_name || row.address}</div>
                  <div className="truncate text-sm text-[var(--muted)]">{row.address}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
        <button className="btn-ghost" type="button" onClick={() => setPage('advanced-mailboxes')}>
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
