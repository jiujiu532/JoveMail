import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { EmptyState } from '../components/shared';
import { Button } from '../components/ui';
import { ConnectionMessagePanel, type MobileMailStage } from '../features/remote-mailbox/ConnectionMessagePanel';
import {
  listRemoteConnections,
  purchaseAdvancedCatalog,
  remoteMailboxKeys
} from '../features/remote-mailbox/remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from '../features/remote-mailbox/types';
import { useAdvancedCatalog, useMailPlanes } from '../hooks/useMailPlanes';
import { queryKeys } from '../lib/queryKeys';
import { isSelfBoundConnection, PURCHASABLE_FAMILY, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { MailPlaneLayout } from './mail/MailPlaneLayout';
import { PurchaseCountField, PurchaseNotice, PurchasePlaneStatus } from './mail/PurchaseCountField';
import { invalidatePurchaseQuery, purchaseRejection, usePurchaseCount, usePurchaseQueryIssue } from './mail/usePurchaseCount';
import { firstPurchasedMailboxId } from '../lib/walletPurchase';
import { ApiError } from '../api';
import '../styles/inbox.css';
import '../styles/automation.css';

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
  const planeOpen = planes.data?.advanced_enabled !== false;
  const checkPurchase = planes.data?.advanced_enabled === true;
  const catalog = useAdvancedCatalog(checkPurchase);
  const [source, setSource] = useState<'site' | 'mine'>('mine');
  const [selectedSiteId, setSelectedSiteId] = useState<number | null>(null);
  const [selectedMineId, setSelectedMineId] = useState<number | null>(null);
  const [mobileStage, setMobileStage] = useState<MobileMailStage>('list');

  const gmailConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('gmail'),
    queryFn: () => listRemoteConnections('gmail'),
    enabled: planeOpen
  });
  const outlookConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('outlook'),
    queryFn: () => listRemoteConnections('outlook'),
    enabled: planeOpen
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

  const labels = text.placeholders;
  const catalogItems = Array.isArray(catalog.data?.items) ? catalog.data.items : [];
  const outlook = catalogItems.find((item) => item?.family === PURCHASABLE_FAMILY);
  const onSale = outlook?.sell_enabled === true;
  const quantity = usePurchaseCount({
    plane: 'advanced', min: planes.data?.advanced_buy_min, max: planes.data?.advanced_buy_max, stock: outlook?.available
  }, checkPurchase);
  const catalogIncomplete = !Array.isArray(catalog.data?.items) || (onSale && quantity.missing === 'stock')
    || catalogItems.some((item) => !item?.family || typeof item.sell_enabled !== 'boolean');
  const catalogIssue = usePurchaseQueryIssue(labels, [
    {
      query: planes, failure: labels.buyRulesFailed,
      incomplete: !checkPurchase || quantity.missing === 'rules'
    },
    { query: catalog, failure: labels.catalogFailed, incomplete: catalogIncomplete }
  ], quantity.issue);
  const saleIssue = catalogIssue ?? (onSale ? undefined : {
    message: catalogItems.some((item) => item.sell_enabled) ? labels.onlyOutlookPurchasable : labels.siteNotOnSale,
    retry: () => catalog.refetch({ cancelRefetch: false })
  });
  // 目录不完整时保留原选项供读信，但不能恢复上次明确停售时已撤下的来源。
  const offSale = !catalogIncomplete && !onSale;
  const activeSource = offSale ? 'mine' : source;
  useEffect(() => {
    if (offSale && source === 'site') setSource('mine');
  }, [offSale, source]);
  const selectedSite = siteRows.find((row) => row.id === selectedSiteId) ?? null;
  const selectedMine = mineRows.find((row) => row.id === selectedMineId) ?? null;
  const selected = activeSource === 'site' ? selectedSite : selectedMine;
  const selectedFamily: RemoteFamily | null = selected ? hostedFamilyOf(selected) : null;

  const refreshPurchase = () => Promise.all([
    invalidatePurchaseQuery(queryClient, queryKeys.advancedCatalog),
    invalidatePurchaseQuery(queryClient, queryKeys.quotaUsage),
    queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.connections('outlook') })
  ]);
  const purchase = useMutation({
    mutationFn: (count: number) => purchaseAdvancedCatalog({ family: PURCHASABLE_FAMILY, count }),
    networkMode: 'always',
    retry: false,
    onSuccess: async (result, count) => {
      const firstId = firstPurchasedMailboxId(result?.items, count);
      if (firstId) toast.success(labels.buySuccess.replace('{count}', String(count)));
      else toast.error(labels.buyUnconfirmed);
      await refreshPurchase();
      if (firstId) {
        setSelectedSiteId(firstId);
        setSource('site');
        setMobileStage('list');
      }
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.quota) {
        void invalidatePurchaseQuery(queryClient, queryKeys.quotaUsage);
        return;
      }
      const message = purchaseRejection(error);
      if (message === 'not enough available inventory') {
        toast.error(labels.buyWholeOrderFailed);
        void invalidatePurchaseQuery(queryClient, queryKeys.advancedCatalog);
        return;
      }
      toast.error(message || labels.buyUnconfirmed);
      if (!message) return refreshPurchase();
    }
  });
  const buyDisabled = !!saleIssue || !quantity.valid || purchase.isPending;

  if (!planeOpen) {
    return <PurchasePlaneStatus planes={planes} title={text.page['advanced-mailboxes']} description={text.placeholders.advancedDesc} />;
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
              disabled={!onSale}
              aria-pressed={activeSource === 'site'}
              onClick={() => {
                if (!onSale) return;
                setSource('site');
                setMobileStage('list');
              }}
            >
              {text.placeholders.siteAdvanced}
            </Button>
            <Button
              variant={activeSource === 'mine' ? 'primary' : 'secondary'}
              aria-pressed={activeSource === 'mine'}
              onClick={() => {
                setSource('mine');
                setMobileStage('list');
              }}
            >
              {text.placeholders.mineAdvanced}
            </Button>
          </div>
          {saleIssue && <PurchaseNotice issue={saleIssue} />}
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
              <div className="grid min-w-0 gap-2">
                {!saleIssue && <p className="text-sm text-[var(--muted)]">
                  {labels.availableCount.replace('{count}', String(outlook?.available))}
                </p>}
                <PurchaseCountField quantity={quantity} available={!saleIssue} stock={outlook?.available} />
                <Button
                  disabled={buyDisabled}
                  loading={purchase.isPending}
                  onClick={() => {
                    if (!buyDisabled) purchase.mutate(quantity.count);
                  }}
                >
                  {quantity.submitLabel}
                </Button>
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
