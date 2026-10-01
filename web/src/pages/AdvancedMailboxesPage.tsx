import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState } from '../components/shared';
import { Button } from '../components/ui';
import { useAdvancedCatalog, useMailPlanes } from '../hooks/useMailPlanes';
import { isSelfBoundConnection, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { listRemoteConnections, remoteMailboxKeys } from '../features/remote-mailbox/remoteMailboxApi';
import type { RemoteConnection } from '../features/remote-mailbox/types';
import { MailPlaneLayout, PlaneClosedNotice } from './mail/MailPlaneLayout';
import '../styles/inbox.css';
import '../styles/automation.css';

export function AdvancedMailboxesPage() {
  const text = useText();
  const planes = useMailPlanes();
  const catalog = useAdvancedCatalog(planes.data?.advanced_enabled !== false);
  const [source, setSource] = useState<'site' | 'mine'>('mine');
  const [selectedFamily, setSelectedFamily] = useState<string | null>(null);
  const [selectedMineId, setSelectedMineId] = useState<number | null>(null);

  const gmailConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('gmail'),
    queryFn: () => listRemoteConnections('gmail'),
    enabled: planes.data?.advanced_enabled !== false
  });
  const outlookConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('outlook'),
    queryFn: () => listRemoteConnections('outlook'),
    enabled: planes.data?.advanced_enabled !== false
  });

  const mineRows = useMemo(() => {
    const rows: RemoteConnection[] = [];
    for (const row of gmailConnections.data ?? []) {
      if (isSelfBoundConnection(row.access_mode)) rows.push(row);
    }
    for (const row of outlookConnections.data ?? []) {
      if (isSelfBoundConnection(row.access_mode)) rows.push(row);
    }
    return rows;
  }, [gmailConnections.data, outlookConnections.data]);

  const catalogItems = catalog.data?.items ?? [];
  const siteEnabled = catalogItems.length > 0;
  const activeSource = source === 'site' && siteEnabled ? 'site' : 'mine';
  const selectedCatalog = catalogItems.find((item) => item.family === selectedFamily) ?? catalogItems[0];

  if (planes.data && !planes.data.advanced_enabled) {
    return <PlaneClosedNotice title={text.page['advanced-mailboxes']} description={text.placeholders.advancedDesc} />;
  }

  return (
    <MailPlaneLayout
      left={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2>{text.page['advanced-mailboxes']}</h2>
              <p>{text.placeholders.advancedDesc}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant={activeSource === 'site' ? 'primary' : 'secondary'}
              disabled={!siteEnabled}
              title={siteEnabled ? undefined : text.placeholders.siteNotOnSale}
              onClick={() => {
                if (!siteEnabled) return;
                setSource('site');
              }}
            >
              {text.placeholders.siteAdvanced}
            </Button>
            <Button
              variant={activeSource === 'mine' ? 'primary' : 'secondary'}
              onClick={() => setSource('mine')}
            >
              {text.placeholders.mineAdvanced}
            </Button>
          </div>
          {activeSource === 'site' ? (
            catalogItems.length === 0 ? (
              <EmptyState label={text.placeholders.siteNotOnSale} />
            ) : (
              <div className="grid gap-2">
                {catalogItems.map((item) => (
                  <div
                    key={item.family}
                    className={`mailbox-row mailbox-row-select-only ${selectedCatalog?.family === item.family ? 'mailbox-row-active' : ''}`}
                  >
                    <button type="button" className="mailbox-row-main" onClick={() => setSelectedFamily(item.family)}>
                      <span className="min-w-0 flex-1 truncate font-medium">{remoteFamilyLabel(item.family, text)}</span>
                      <span className="badge shrink-0">
                        {text.placeholders.availableCount.replace('{count}', String(item.available))}
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            )
          ) : mineRows.length === 0 ? (
            <EmptyState label={text.placeholders.advancedMineEmpty} />
          ) : (
            <div className="grid gap-2">
              {mineRows.map((row) => (
                <div
                  key={row.id}
                  className={`mailbox-row mailbox-row-select-only ${selectedMineId === row.id ? 'mailbox-row-active' : ''}`}
                >
                  <button type="button" className="mailbox-row-main" onClick={() => setSelectedMineId(row.id)}>
                    <span className="min-w-0 flex-1 truncate font-medium">{row.display_name || row.address}</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      middle={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2>{text.inbox.messages}</h2>
              <p>
                {activeSource === 'site'
                  ? selectedCatalog
                    ? remoteFamilyLabel(selectedCatalog.family, text)
                    : text.placeholders.siteNotOnSale
                  : mineRows.find((row) => row.id === selectedMineId)?.address || text.placeholders.advancedMineEmpty}
              </p>
            </div>
          </div>
          {activeSource === 'site' && selectedCatalog ? (
            <div className="grid gap-2">
              <p className="text-sm text-[var(--muted)]">
                {text.placeholders.availableCount.replace('{count}', String(selectedCatalog.available))}
              </p>
              <Button disabled title={text.placeholders.buyDisabled}>
                {text.placeholders.buyRange.replace('{max}', String(Math.max(0, selectedCatalog.available)))}
              </Button>
            </div>
          ) : (
            <EmptyState label={text.inbox.empty} />
          )}
        </>
      )}
      right={<EmptyState label={text.inbox.selectMessage} />}
    />
  );
}
