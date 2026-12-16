import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';
import { EmptyState, IconButton } from '../components/shared';
import { Button } from '../components/ui';
import { ConnectionMessagePanel, type MobileMailStage } from '../features/remote-mailbox/ConnectionMessagePanel';
import {
  listRemoteConnections,
  purchaseAdvancedCatalog,
  remoteMailboxKeys
} from '../features/remote-mailbox/remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from '../features/remote-mailbox/types';
import { useAdvancedCatalog, useMailPlanes } from '../hooks/useMailPlanes';
import { copy } from '../lib/clipboard';
import { queryKeys } from '../lib/queryKeys';
import { isSelfBoundConnection, PURCHASABLE_FAMILY, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { MailDetailEmptyStage } from './mail/MailDetailReader';
import { MailPlaneLayout } from './mail/MailPlaneLayout';
import { MailPurchaseReceipt, type MailPurchaseReceiptState } from './mail/MailPurchaseReceipt';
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

function formatCompactLease(expiresAt: string | null | undefined, language: string, noExpiry: string, expiresLabel: string) {
  if (!expiresAt) return { short: noExpiry, full: noExpiry };
  const stamp = new Date(expiresAt);
  if (Number.isNaN(stamp.getTime())) return { short: noExpiry, full: noExpiry };
  const shortTime = stamp.toLocaleString(language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
  return {
    short: expiresLabel.replace('{time}', shortTime),
    full: expiresLabel.replace('{time}', stamp.toLocaleString(language))
  };
}

export function AdvancedMailboxesPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const planeOpen = planes.data?.advanced_enabled !== false;
  const checkPurchase = planes.data?.advanced_enabled === true;
  const catalog = useAdvancedCatalog(checkPurchase);
  const [source, setSource] = useState<'site' | 'mine'>('mine');
  const [selectedSiteId, setSelectedSiteId] = useState<number | null>(null);
  const [selectedMineId, setSelectedMineId] = useState<number | null>(null);
  const [mobileStage, setMobileStage] = useState<MobileMailStage>('list');
  const [receipt, setReceipt] = useState<MailPurchaseReceiptState | null>(null);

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
  // 仅在明确停售且用户没有已租用的本站邮箱时，才切回「我的高级」并禁用「本站高级」标签；
  // 若用户已持有租用邮箱，仍保持「本站高级」可读，仅关闭购买表单。
  const offSale = !catalogIncomplete && !onSale;
  const lockSiteTab = offSale && siteRows.length === 0;
  const activeSource = lockSiteTab ? 'mine' : source;
  useEffect(() => {
    if (lockSiteTab && source === 'site') setSource('mine');
  }, [lockSiteTab, source]);
  const siteTabDisabled = !onSale && siteRows.length === 0;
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
      if (firstId && Array.isArray(result?.items)) {
        toast.success(labels.buySuccess.replace('{count}', String(count)));
        setReceipt({
          kind: 'batch',
          items: result.items.map((item) => ({
            id: item.id,
            address: item.address || '',
            label: item.address || `#${item.id}`,
            badge: remoteFamilyLabel(PURCHASABLE_FAMILY, text),
            expiresAt: item.expires_at
          }))
        });
      } else {
        toast.error(labels.buyUnconfirmed);
        setReceipt({ kind: 'unconfirmed' });
      }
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
      if (!message) {
        setReceipt({ kind: 'unconfirmed' });
        return refreshPurchase();
      }
    }
  });
  const buyDisabled = !!saleIssue || !quantity.valid || purchase.isPending;

  if (!planeOpen) {
    return <PurchasePlaneStatus planes={planes} title={text.page['advanced-mailboxes']} description={text.placeholders.advancedDesc} />;
  }

  const isZh = language === 'zh-CN';

  // 不使用 key 强行卸载重挂 ConnectionMessagePanel，避免切换左侧账号时中右两栏整块销毁重建引发严重闪烁抖动
  const workspace =
    selected && selectedFamily ? (
      <ConnectionMessagePanel
        connection={selected}
        family={selectedFamily}
        triPane
        mobileStage={mobileStage}
        onMobileStageChange={setMobileStage}
        onBackToAccounts={() => {
          if (activeSource === 'site') setSelectedSiteId(null);
          else setSelectedMineId(null);
          setMobileStage('list');
        }}
      />
    ) : undefined;

  // 始终保持与域名邮箱、公共邮箱一致的独立三栏，不再在未选中账号时退化为 2 栏合并舞台
  const unselectedMiddle = !workspace ? (
    <>
      <div className="panel-header inbox-column-header">
        <div className="min-w-0 flex-1">
          <div className="inbox-header-title-row">
            <h2>{text.inbox.messages}</h2>
          </div>
        </div>
      </div>
      <EmptyState
        variant="fill"
        tone="neutral"
        label={
          activeSource === 'mine'
            ? (mineRows.length > 0
                ? (isZh ? '在左侧选择账号查看邮件' : 'Select an account on the left to read mail')
                : text.placeholders.advancedMineEmpty)
            : (siteRows.length > 0
                ? (isZh ? '在左侧选择邮箱查看邮件' : 'Select a mailbox on the left to read mail')
                : text.placeholders.siteRentedEmpty)
        }
      />
    </>
  ) : undefined;

  const unselectedRight = !workspace ? (
    <aside className="panel mail-detail-panel mail-detail-empty">
      <MailDetailEmptyStage title={text.inbox.selectMessage} />
    </aside>
  ) : undefined;

  return (
    <MailPlaneLayout
      mobileStep={selected ? (mobileStage === 'detail' ? 'detail' : 'messages') : 'mailboxes'}
      workspace={workspace}
      middle={unselectedMiddle}
      right={unselectedRight}
      left={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2>{text.page['advanced-mailboxes']}</h2>
            </div>
          </div>
          <div className="inbox-pane-scroll">
          <div className="mail-source-switcher" data-onboarding-target="advanced-workspace" role="group" aria-label={text.page['advanced-mailboxes']}>
            <button
              type="button"
              className={`mail-source-switcher-btn ${activeSource === 'site' ? 'is-active' : ''}`}
              disabled={siteTabDisabled}
              aria-pressed={activeSource === 'site'}
              onClick={() => {
                if (siteTabDisabled) return;
                setSource('site');
                setMobileStage('list');
              }}
            >
              <span className="truncate">{text.placeholders.siteAdvanced}</span>
              <span className="mail-source-count">{siteRows.length}</span>
            </button>
            <button
              type="button"
              className={`mail-source-switcher-btn ${activeSource === 'mine' ? 'is-active' : ''}`}
              aria-pressed={activeSource === 'mine'}
              onClick={() => {
                setSource('mine');
                setMobileStage('list');
              }}
            >
              <span className="truncate">{text.placeholders.mineAdvanced}</span>
              <span className="mail-source-count">{mineRows.length}</span>
            </button>
          </div>
          {saleIssue && <PurchaseNotice issue={saleIssue} />}
          {activeSource === 'site' ? (
            <>
              {receipt ? (
                <MailPurchaseReceipt
                  receipt={receipt}
                  selectedId={selectedSiteId}
                  onSelect={(id) => {
                    setSelectedSiteId(id);
                    setMobileStage('list');
                  }}
                  onClose={() => setReceipt(null)}
                  onRefresh={() => { void outlookConnections.refetch(); }}
                  refreshing={outlookConnections.isFetching}
                />
              ) : null}

              {!offSale && (
                <div className="mail-shelf-panel">
                  <div className="mail-shelf-head">
                    <span className="text-xs font-semibold text-[var(--foreground)]">
                      {text.placeholders.siteShelf} · {remoteFamilyLabel(PURCHASABLE_FAMILY, text)}
                    </span>
                    {!saleIssue && (
                      <span className={`mail-shelf-stock-pill ${(outlook?.available ?? 0) === 0 ? 'is-empty' : ''}`}>
                        {labels.availableCount.replace('{count}', String(outlook?.available))}
                      </span>
                    )}
                  </div>
                  <PurchaseCountField quantity={quantity} available={!saleIssue} stock={outlook?.available} />
                  <Button
                    className="w-full"
                    disabled={buyDisabled}
                    loading={purchase.isPending}
                    onClick={() => {
                      if (!buyDisabled) purchase.mutate(quantity.count);
                    }}
                  >
                    {quantity.submitLabel}
                  </Button>
                </div>
              )}

              <div className="inbox-section-heading">
                <p>{text.placeholders.siteRented}</p>
                <span>{siteRows.length}</span>
              </div>
              {siteRows.length === 0 ? (
                <div className="mail-left-compact-empty" role="status">
                  <span>{isZh ? '暂未租用邮箱 · 在上方货架申请' : 'No rented mailboxes · Request above'}</span>
                </div>
              ) : (
                <div className="grid gap-1.5">
                  {siteRows.map((row) => {
                    const lease = formatCompactLease(
                      row.expires_at,
                      language,
                      text.placeholders.leaseNoExpiry,
                      text.placeholders.leaseExpires
                    );
                    const fam = hostedFamilyOf(row);
                    return (
                      <div
                        key={row.id}
                        className={`mailbox-row mailbox-row-compact ${selectedSiteId === row.id ? 'mailbox-row-active' : ''}`}
                      >
                        <button
                          type="button"
                          className="mailbox-row-main"
                          onClick={() => {
                            setSelectedSiteId(row.id);
                            setMobileStage('list');
                          }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">{row.display_name || row.address}</span>
                            <span className="mail-row-submeta" title={lease.full}>
                              <span className="mail-inline-chip">{remoteFamilyLabel(fam, text)}</span>
                              <span>{lease.short}</span>
                            </span>
                          </span>
                        </button>
                        <IconButton
                          title={labels.copyAddress}
                          className="shrink-0"
                          onClick={(event) => {
                            event.stopPropagation();
                            void copy(row.address, {
                              event,
                              toastMessage: labels.addressCopied
                            });
                          }}
                        >
                          <Copy size={13} aria-hidden="true" />
                        </IconButton>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : mineRows.length === 0 ? (
            <div className="mail-left-compact-empty" role="status">
              <span>{isZh ? '自绑账号 0 个 · 去外部邮箱导入' : '0 self-bound · Import in External Accounts'}</span>
            </div>
          ) : (
            <div className="grid gap-1.5">
              {mineRows.map((row) => {
                const fam = hostedFamilyOf(row);
                return (
                  <div
                    key={row.id}
                    className={`mailbox-row mailbox-row-compact ${selectedMineId === row.id ? 'mailbox-row-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="mailbox-row-main"
                      onClick={() => {
                        setSelectedMineId(row.id);
                        setMobileStage('list');
                      }}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{row.display_name || row.address}</span>
                        <span className="mail-row-submeta">
                          <span className="mail-inline-chip">{remoteFamilyLabel(fam, text)}</span>
                          {row.display_name && row.display_name !== row.address ? (
                            <span className="truncate">{row.address}</span>
                          ) : null}
                        </span>
                      </span>
                    </button>
                    <IconButton
                      title={labels.copyAddress}
                      className="shrink-0"
                      onClick={(event) => {
                        event.stopPropagation();
                        void copy(row.address, {
                          event,
                          toastMessage: labels.addressCopied
                        });
                      }}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </IconButton>
                  </div>
                );
              })}
            </div>
          )}
          </div>
        </>
      )}
    />
  );
}
