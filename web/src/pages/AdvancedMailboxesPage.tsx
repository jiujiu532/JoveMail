import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { EmptyState } from '../components/shared';
import { Button, Input } from '../components/ui';
import { ConnectionMessagePanel, type MobileMailStage } from '../features/remote-mailbox/ConnectionMessagePanel';
import {
  listRemoteConnections,
  purchaseAdvancedCatalog,
  remoteMailboxKeys
} from '../features/remote-mailbox/remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from '../features/remote-mailbox/types';
import { useAdvancedCatalog, useMailPlanes } from '../hooks/useMailPlanes';
import { queryKeys } from '../lib/queryKeys';
import { clampBuyCount, clampPurchasable, walletRemaining } from '../lib/walletPurchase';
import { isSelfBoundConnection, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { MailPlaneLayout, PlaneClosedNotice } from './mail/MailPlaneLayout';
import { api, type QuotaUsageItem } from '../api';
import '../styles/inbox.css';
import '../styles/automation.css';

const PURCHASABLE_FAMILY = 'outlook' as const;
const DEFAULT_BUY_MIN = 1;
const DEFAULT_BUY_MAX = 20;

function hostedFamilyOf(connection: RemoteConnection): RemoteFamily {
  return connection.provider_kind.startsWith('gmail') || connection.provider_kind === 'generic_imap'
    ? 'gmail'
    : 'outlook';
}

function formatLease(expiresAt: string | null | undefined, noExpiry: string, expiresLabel: string) {
  if (!expiresAt) return noExpiry;
  const stamp = new Date(expiresAt);
  if (Number.isNaN(stamp.getTime())) return noExpiry;
  return expiresLabel.replace('{time}', stamp.toLocaleString());
}

export function AdvancedMailboxesPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const catalog = useAdvancedCatalog(planes.data?.advanced_enabled !== false);
  const quotaUsage = useQuery({
    queryKey: queryKeys.quotaUsage,
    queryFn: () => api<QuotaUsageItem[]>('/api/quota/usage'),
    staleTime: 15_000,
    enabled: planes.data?.advanced_enabled !== false
  });
  const [source, setSource] = useState<'site' | 'mine'>('mine');
  const [selectedSiteId, setSelectedSiteId] = useState<number | null>(null);
  const [selectedMineId, setSelectedMineId] = useState<number | null>(null);
  const [buyCount, setBuyCount] = useState(1);
  const [mobileStage, setMobileStage] = useState<MobileMailStage>('list');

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

  const allRows = useMemo(
    () => [...(gmailConnections.data ?? []), ...(outlookConnections.data ?? [])],
    [gmailConnections.data, outlookConnections.data]
  );
  const mineRows = useMemo(
    () => allRows.filter((row) => isSelfBoundConnection(row.access_mode)),
    [allRows]
  );
  const siteRows = useMemo(
    () => allRows.filter((row) => row.access_mode === 'pool'),
    [allRows]
  );

  const catalogItems = catalog.data?.items ?? [];
  const outlookCatalog = catalogItems.find((item) => item.family === PURCHASABLE_FAMILY);
  const siteEnabled = Boolean(outlookCatalog?.sell_enabled);
  const available = outlookCatalog?.available ?? 0;
  const buyMin = Math.max(1, planes.data?.advanced_buy_min ?? DEFAULT_BUY_MIN);
  const buyMax = Math.max(buyMin, planes.data?.advanced_buy_max ?? DEFAULT_BUY_MAX);
  const leaseRemain = walletRemaining(quotaUsage.data, 'advanced_lease_total');
  const dailyRemain = walletRemaining(quotaUsage.data, 'advanced_lease_daily');
  const maxPurchasable = Math.min(buyMax, available, clampPurchasable(buyMax, leaseRemain, dailyRemain));
  const activeSource = source === 'site' && siteEnabled ? 'site' : 'mine';
  const selectedSite = siteRows.find((row) => row.id === selectedSiteId) ?? null;
  const selectedMine = mineRows.find((row) => row.id === selectedMineId) ?? null;
  const selected = activeSource === 'site' ? selectedSite : selectedMine;
  const selectedFamily: RemoteFamily | null = selected ? hostedFamilyOf(selected) : null;

  useEffect(() => {
    setBuyCount((current) => clampBuyCount(current, buyMin, maxPurchasable));
  }, [buyMin, maxPurchasable]);

  const countValid = buyCount >= buyMin && buyCount <= maxPurchasable && available > 0;

  const purchase = useMutation({
    mutationFn: (count: number) => purchaseAdvancedCatalog({ family: PURCHASABLE_FAMILY, count }),
    onSuccess: async (result) => {
      toast.success(text.placeholders.buySuccess.replace('{count}', String(result.items.length)));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog }),
        queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage }),
        queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.connections('outlook') })
      ]);
      const first = result.items[0];
      if (first) {
        setSelectedSiteId(first.id);
        setSource('site');
        setMobileStage('list');
      }
    },
    onError: (error: Error) => {
      toast.error(error.message || text.placeholders.buyWholeOrderFailed);
    }
  });
  const buyDisabled = !siteEnabled || available <= 0 || !countValid || purchase.isPending;

  if (planes.data && !planes.data.advanced_enabled) {
    return <PlaneClosedNotice title={text.page['advanced-mailboxes']} description={text.placeholders.advancedDesc} />;
  }

  const workspace =
    selected && selectedFamily ? (
      <ConnectionMessagePanel
        key={`${activeSource}-${selected.id}`}
        connection={selected}
        family={selectedFamily}
        mobileStage={mobileStage}
        onMobileStageChange={setMobileStage}
        onBackToAccounts={() => {
          if (activeSource === 'site') setSelectedSiteId(null);
          else setSelectedMineId(null);
          setMobileStage('list');
        }}
      />
    ) : (
      <div className="remote-pane-empty remote-pane-empty-main" role="status">
        <p className="remote-pane-empty-title">{text.inbox.selectMessage}</p>
        <p className="remote-pane-empty-text">
          {activeSource === 'site' ? text.placeholders.siteRentedEmpty : text.placeholders.advancedMineEmpty}
        </p>
      </div>
    );

  return (
    <MailPlaneLayout
      mobileStep={selected ? (mobileStage === 'detail' ? 'detail' : 'messages') : 'mailboxes'}
      workspace={workspace}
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
                setMobileStage('list');
              }}
            >
              {text.placeholders.siteAdvanced}
            </Button>
            <Button
              variant={activeSource === 'mine' ? 'primary' : 'secondary'}
              onClick={() => {
                setSource('mine');
                setMobileStage('list');
              }}
            >
              {text.placeholders.mineAdvanced}
            </Button>
          </div>
          {activeSource === 'site' ? (
            <>
              <div className="inbox-section-heading">
                <p>{text.placeholders.siteRented}</p>
                <span>{siteRows.length}</span>
              </div>
              {siteRows.length === 0 ? (
                <EmptyState variant="quiet" label={text.placeholders.siteRentedEmpty} />
              ) : (
                <div className="grid gap-2">
                  {siteRows.map((row) => (
                    <div
                      key={row.id}
                      className={`mailbox-row mailbox-row-select-only ${selectedSiteId === row.id ? 'mailbox-row-active' : ''}`}
                    >
                      <button
                        type="button"
                        className="mailbox-row-main"
                        onClick={() => {
                          setSelectedSiteId(row.id);
                          setMobileStage('list');
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate font-medium">{row.display_name || row.address}</span>
                        <span className="badge shrink-0">
                          {formatLease(row.expires_at, text.placeholders.leaseNoExpiry, text.placeholders.leaseExpires)}
                        </span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="inbox-section-heading">
                <p>{text.placeholders.siteShelf}</p>
                <span>{remoteFamilyLabel(PURCHASABLE_FAMILY, text)}</span>
              </div>
              <div className="grid gap-2">
                <p className="text-sm text-[var(--muted)]">
                  {text.placeholders.availableCount.replace('{count}', String(available))}
                </p>
                <label className="grid gap-1 text-sm">
                  <span className="text-[var(--muted)]">{text.placeholders.buyCount}</span>
                  <Input
                    controlSize="sm"
                    type="number"
                    min={Math.min(buyMin, Math.max(0, maxPurchasable))}
                    max={Math.max(0, maxPurchasable)}
                    value={String(buyCount)}
                    onChange={(event) => {
                      const next = Number(event.target.value);
                      setBuyCount(clampBuyCount(next, buyMin, maxPurchasable));
                    }}
                  />
                </label>
                <Button
                  disabled={buyDisabled}
                  loading={purchase.isPending}
                  title={
                    !siteEnabled
                      ? text.placeholders.siteNotOnSale
                      : available <= 0
                        ? text.placeholders.buyWholeOrderFailed
                        : !countValid
                          ? text.placeholders.countOutOfRange
                              .replace('{min}', String(buyMin))
                              .replace('{max}', String(maxPurchasable))
                          : undefined
                  }
                  onClick={() => {
                    if (buyDisabled) return;
                    purchase.mutate(buyCount);
                  }}
                >
                  {text.placeholders.buySubmit.replace('{count}', String(buyCount))}
                </Button>
                <p className="text-xs text-[var(--muted)]">
                  {text.placeholders.buyRange.replace('{max}', String(maxPurchasable))}
                </p>
              </div>
            </>
          ) : mineRows.length === 0 ? (
            <EmptyState variant="quiet" label={text.placeholders.advancedMineEmpty} />
          ) : (
            <div className="grid gap-2">
              {mineRows.map((row) => (
                <div
                  key={row.id}
                  className={`mailbox-row mailbox-row-select-only ${selectedMineId === row.id ? 'mailbox-row-active' : ''}`}
                >
                  <button
                    type="button"
                    className="mailbox-row-main"
                    onClick={() => {
                      setSelectedMineId(row.id);
                      setMobileStage('list');
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">{row.display_name || row.address}</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    />
  );
}
