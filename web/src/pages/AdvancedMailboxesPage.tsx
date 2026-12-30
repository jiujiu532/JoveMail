import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';
import { EmptyState, IconButton } from '../components/shared';
import { Button } from '../components/ui';
import { money, termsVersions } from '../features/billing/contracts';
import { useSessionUser } from '../hooks/useSessionUser';
import { ConnectionMessagePanel, type MobileMailStage } from '../features/remote-mailbox/ConnectionMessagePanel';
import {
  listRemoteConnections,
  purchaseAdvancedCatalog,
  remoteMailboxKeys
} from '../features/remote-mailbox/remoteMailboxApi';
import { matchesRentalQuote } from './AdvancedMailboxesPage.quote';
import type { RemoteConnection, RemoteFamily } from '../features/remote-mailbox/types';
import { useAdvancedCatalog, useMailPlanes } from '../hooks/useMailPlanes';
import { copy } from '../lib/clipboard';
import { queryKeys } from '../lib/queryKeys';
import { isSelfBoundConnection, PURCHASABLE_FAMILY, remoteFamilyLabel } from '../lib/remoteFamilies';
import { useText } from '../locales';
import { PurchaseTermsDialog } from './mail/PurchaseTerms';
import { useAppStore } from '../store';
import { MailDetailEmptyStage } from './mail/MailDetailReader';
import { MailPlaneLayout } from './mail/MailPlaneLayout';
import { MailPurchaseReceipt, type MailPurchaseReceiptState } from './mail/MailPurchaseReceipt';
import { PurchaseCountField, PurchaseNotice } from './mail/PurchaseCountField';
import { invalidatePurchaseQuery, purchaseRejection, usePurchaseCount, usePurchaseQueryIssue } from './mail/usePurchaseCount';
import { firstPurchasedMailboxId } from '../lib/walletPurchase';
import { ApiError, type AdvancedPurchaseItem } from '../api';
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

type LeaseProposal = {
  count: number;
  hours: number;
  unitCents: number;
  discount: number;
  netCents: number;
  total: number;
  requestId: string;
};

function firstConfirmedLease(items: AdvancedPurchaseItem[], count: number) {
  if (!firstPurchasedMailboxId(items, count)) return;
  const addresses = new Set<string>();
  for (const item of items) {
    if (item.family !== PURCHASABLE_FAMILY || !['microsoft_graph', 'microsoft_imap'].includes(item.provider_kind) ||
      typeof item.address !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(item.address) ||
      !item.expires_at || !(Date.parse(item.expires_at) > Date.now())) return;
    const address = item.address.toLowerCase();
    if (addresses.has(address)) return;
    addresses.add(address);
  }
  return items[0];
}

export function AdvancedMailboxesPage() {
  const user = useSessionUser();
  return <AdvancedMailboxWorkspace key={user?.id} />;
}

function AdvancedMailboxWorkspace() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const planeOpen = planes.data?.advanced_enabled !== false;
  const checkPurchase = planes.data?.advanced_enabled === true;
  const catalog = useAdvancedCatalog(checkPurchase);
  const [source, setSource] = useState<'site' | 'mine'>('mine');
  const [lease, setLease] = useState<{ id: number; expiresAt: string } | null>(null);
  const [now, setNow] = useState(Date.now);
  const [selectedMineId, setSelectedMineId] = useState<number | null>(null);
  const [mobileStage, setMobileStage] = useState<MobileMailStage>('list');
  const [receipt, setReceipt] = useState<MailPurchaseReceiptState | null>(null);
  const [proposal, setProposal] = useState<LeaseProposal | null>(null);
  const familyRules = Array.isArray(planes.data?.families)
    ? planes.data.families.filter((row) => row?.family === PURCHASABLE_FAMILY) : [];
  const rule = familyRules.length === 1 ? familyRules[0] : undefined;
  const hours = rule?.reclaim_hours ?? 0;
  const isZh = language === 'zh-CN';

  const gmailConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('gmail'),
    queryFn: ({ signal }) => listRemoteConnections('gmail', undefined, { signal })
  });
  const outlookConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('outlook'),
    queryFn: ({ signal }) => listRemoteConnections('outlook', undefined, { signal })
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
    () => allRows.filter((row) => row.access_mode === 'pool' && row.expires_at && Date.parse(row.expires_at) > now),
    [allRows, now]
  );
  // 只跟踪最近到期点，页面恢复可见时也即时撤下过期的阅读入口。
  useEffect(() => {
    if (!siteRows.length) return;
    const next = siteRows.reduce((time, row) => Math.min(time, Date.parse(row.expires_at!)), Infinity);
    const recheck = () => setNow(Date.now());
    const timer = window.setTimeout(recheck, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [siteRows]);

  const labels = text.placeholders;
  const catalogItems = Array.isArray(catalog.data?.items) ? catalog.data.items : [];
  const listings = catalogItems.filter((item) => item?.family === PURCHASABLE_FAMILY);
  const outlook = listings[0];
  const onSale = checkPurchase && rule?.sell_enabled === true && outlook?.sell_enabled === true;
  const verifiedQuote = listings.length === 1 && onSale && matchesRentalQuote(outlook, rule);
  const quantity = usePurchaseCount({
    plane: 'advanced', min: planes.data?.advanced_buy_min, max: planes.data?.advanced_buy_max, stock: outlook?.available
  }, checkPurchase);
  const catalogIncomplete = !Array.isArray(catalog.data?.items) || listings.length > 1 ||
    (onSale && (quantity.missing === 'stock' || !verifiedQuote)) ||
    catalogItems.some((item) => !item?.family || typeof item.sell_enabled !== 'boolean');
  const catalogIssue = usePurchaseQueryIssue(labels, [
    {
      query: planes, failure: labels.buyRulesFailed,
      // 明确停供时仍须定时核对开关，目录和额度等重新开售后再刷新。
      incomplete: planeOpen && (!checkPurchase || typeof rule?.sell_enabled !== 'boolean' ||
        quantity.missing === 'rules' || (onSale && outlook.lease_hours !== hours))
    },
    { query: catalog, failure: labels.catalogFailed, incomplete: catalogIncomplete }
  ], quantity.issue);
  const saleIssue = catalogIssue ?? (onSale ? undefined : {
    message: catalogItems.some((item) => item?.family !== PURCHASABLE_FAMILY && item?.sell_enabled)
      ? labels.onlyOutlookPurchasable : labels.siteNotOnSale,
    retry: () => {
      void planes.refetch({ cancelRefetch: false });
      void catalog.refetch({ cancelRefetch: false });
    }
  });
  // 仅在明确停售且用户没有已租用的本站邮箱时，才切回「我的高级」并禁用「本站高级」标签；
  // 若用户已持有租用邮箱，仍保持「本站高级」可读，仅关闭购买表单。
  const offSale = !planeOpen || (!catalogIncomplete && !onSale);
  const lockSiteTab = offSale && siteRows.length === 0 && !receipt;
  const activeSource = lockSiteTab ? 'mine' : source;
  useEffect(() => {
    if (lockSiteTab && source === 'site') setSource('mine');
  }, [lockSiteTab, source]);
  const siteTabDisabled = !onSale && siteRows.length === 0 && !receipt;
  const selectedSite = siteRows.find((row) => row.id === lease?.id && row.expires_at === lease.expiresAt) ?? null;
  const selectedSiteId = selectedSite?.id ?? null;

  function selectLease(id: number, expiresAt?: string | null) {
    if (!expiresAt || !(Date.parse(expiresAt) > Date.now())) return;
    if (lease?.id !== id || lease.expiresAt !== expiresAt) {
      // 同人再次租到同一连接也不能沿用旧租期的列表、详情和附件缓存。
      queryClient.removeQueries({ queryKey: remoteMailboxKeys.messages(id) });
      queryClient.removeQueries({ queryKey: ['remote-connection-message', id] });
      queryClient.removeQueries({ queryKey: ['remote-live-attachments', PURCHASABLE_FAMILY, id] });
      setLease({ id, expiresAt });
    }
    setMobileStage('list');
  }
  const selectedMine = mineRows.find((row) => row.id === selectedMineId) ?? null;
  const selected = activeSource === 'site' ? selectedSite : selectedMine;
  const selectedFamily: RemoteFamily | null = selected ? hostedFamilyOf(selected) : null;

  const refreshPurchase = () => Promise.all([
    invalidatePurchaseQuery(queryClient, queryKeys.advancedCatalog),
    invalidatePurchaseQuery(queryClient, queryKeys.quotaUsage),
    invalidatePurchaseQuery(queryClient, remoteMailboxKeys.connections(PURCHASABLE_FAMILY)),
    queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot }),
    queryClient.invalidateQueries({ queryKey: ['admin-remote-inventory'], refetchType: 'none' })
  ]);
  const unconfirmed = () => {
    toast.error(labels.buyUnconfirmed);
    setReceipt({ kind: 'unconfirmed' });
    return refreshPurchase();
  };
  const purchase = useMutation({
    mutationFn: (order: LeaseProposal) => purchaseAdvancedCatalog({
      family: PURCHASABLE_FAMILY, count: order.count, terms_version: termsVersions.inventory,
      request_id: order.requestId, expected_cents: order.total, expected_hours: order.hours
    }),
    networkMode: 'always',
    retry: false,
    onSuccess: async (result, order) => {
      const first = firstConfirmedLease(result?.items, order.count);
      if (!first) return unconfirmed();
      toast.success(labels.buySuccess.replace('{count}', String(order.count)));
      setReceipt({
        kind: 'batch',
        items: result.items.map((item) => ({
          id: item.id, address: item.address, badge: remoteFamilyLabel(PURCHASABLE_FAMILY, text), expiresAt: item.expires_at
        }))
      });
      selectLease(first.id, first.expires_at);
      await refreshPurchase();
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.quota) return invalidatePurchaseQuery(queryClient, queryKeys.quotaUsage);
      const message = purchaseRejection(error);
      if (!message || message === 'delivery has not been verified' || message === 'request id already used for another operation') return unconfirmed();
      if (message === 'not enough available inventory') {
        toast.error(labels.buyWholeOrderFailed);
        return invalidatePurchaseQuery(queryClient, queryKeys.advancedCatalog);
      }
      if (message === 'insufficient wallet balance') {
        toast.error(isZh ? '余额不足，本次未租入。' : 'Insufficient wallet balance. No lease created.');
        return queryClient.invalidateQueries({ queryKey: queryKeys.billing.balanceRoot });
      }
      toast.error(error instanceof ApiError && error.status === 409
        ? (isZh ? '租用条件已变化，请重新核对租金、租期和库存。' : 'Lease conditions changed. Review the price, duration and stock again.')
        : (isZh ? '租用申请被拒绝，请重新核对申请条件。' : 'Lease request declined. Review the request conditions.'));
      return Promise.all([
        invalidatePurchaseQuery(queryClient, queryKeys.mailPlanes),
        invalidatePurchaseQuery(queryClient, queryKeys.advancedCatalog)
      ]);
    }
  });
  const total = verifiedQuote && quantity.valid ? outlook.amount_cents * quantity.count : 0;
  const buyDisabled = !checkPurchase || !!saleIssue || !verifiedQuote || !Number.isSafeInteger(total) || total < 1 ||
    !quantity.valid || purchase.isPending || receipt?.kind === 'unconfirmed';
  useEffect(() => {
    if (offSale || activeSource !== 'site') setProposal(null);
  }, [offSale, activeSource]);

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
          if (activeSource === 'site') setLease(null);
          else setSelectedMineId(null);
          setMobileStage('list');
        }}
      />
    ) : undefined;

  // 始终与域名邮箱保持一致，未选中账号时也保留独立三栏。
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
          {!planeOpen ? (
            <PurchaseNotice issue={{ message: `${text.placeholders.planeClosed} ${isZh ? '暂停新租用。已有邮箱仍按原授权访问，新信可能受影响。' : 'New leases are paused. Existing access remains subject to its original terms. Delivery may be interrupted.'}` }} />
          ) : saleIssue && <PurchaseNotice issue={saleIssue} />}
          {activeSource === 'site' ? (
            <>
              {receipt ? (
                <MailPurchaseReceipt
                  receipt={receipt}
                  selectedId={selectedSiteId}
                  onSelect={(id) => {
                    const item = receipt.kind === 'batch' && receipt.items.find((row) => row.id === id);
                    if (!item || !siteRows.some((row) => row.id === id && row.expires_at === item.expiresAt)) {
                      toast.error(isZh ? '未核对到本次有效租约，请刷新持有列表。' : 'Lease unavailable. Refresh your mailbox list.');
                      void outlookConnections.refetch();
                      return;
                    }
                    selectLease(id, item.expiresAt);
                  }}
                  onClose={() => setReceipt(null)}
                  onRefresh={() => { void refreshPurchase(); }}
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
                  {!saleIssue && verifiedQuote && (
                    <div className="grid gap-1 text-xs text-[var(--muted)] tabular-nums">
                      <span>{isZh ? `随机分配 · 固定租期 ${hours} 小时` : `Random allocation · Fixed ${hours} h lease`}</span>
                      <span>{isZh ? '每只' : 'Each'} <strong className="text-[var(--foreground)]">{money(outlook.amount_cents)}</strong>
                        {outlook.discount_bps > 0 && <> · {isZh ? '会员减免' : 'Member discount'} {outlook.discount_bps / 100}%</>}
                      </span>
                    </div>
                  )}
                  <PurchaseCountField quantity={quantity} available={!saleIssue} stock={outlook?.available} />
                  <Button
                    className="w-full"
                    disabled={buyDisabled}
                    loading={purchase.isPending}
                    onClick={() => {
                      if (buyDisabled) return;
                      setProposal({ count: quantity.count, hours, unitCents: outlook.unit_cents, discount: outlook.discount_bps,
                        netCents: outlook.amount_cents, total, requestId: crypto.randomUUID() });
                    }}
                  >
                    {quantity.submitLabel}{!saleIssue && total > 0 && Number.isSafeInteger(total) && ` · ${money(total)}`}
                  </Button>
                  {proposal && (
                    <PurchaseTermsDialog category="inventory" count={proposal.count} hours={proposal.hours}
                      pendingQuote={catalog.isFetching || planes.isFetching}
                      disabled={buyDisabled || hours !== proposal.hours || quantity.count !== proposal.count ||
                        outlook?.unit_cents !== proposal.unitCents || outlook?.discount_bps !== proposal.discount ||
                        outlook?.amount_cents !== proposal.netCents || total !== proposal.total}
                      onCancel={() => setProposal(null)}
                      onAccept={() => { setProposal(null); setReceipt(null); purchase.mutate(proposal); }}>
                      <div className="mb-4 grid gap-2 border-y border-[var(--border)] py-3 text-sm tabular-nums">
                        <span>{isZh ? 'Outlook 随机分配，可能再次分到同一地址。到期不自动扣款。'
                          : 'Outlook addresses are assigned at random. You may receive a previous address. No automatic charges at expiry.'}</span>
                        <span>{isZh ? '原价' : 'List price'} {money(proposal.unitCents)} · {isZh ? '会员减免' : 'Member discount'} {proposal.discount / 100}%</span>
                        <strong>{isZh ? '本次余额支付' : 'Charge to wallet'} · {money(proposal.netCents)} × {proposal.count} = {money(proposal.total)}</strong>
                      </div>
                    </PurchaseTermsDialog>
                  )}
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
                          onClick={() => selectLease(row.id, row.expires_at)}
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
