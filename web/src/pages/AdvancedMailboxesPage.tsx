import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Copy, KeyRound, MailOpen, PackageOpen, ShieldCheck, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { IconButton, InfoTip } from '../components/shared';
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
  const hasSelectedWorkspace = Boolean(selected && selectedFamily);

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
    ) : undefined;

  const emptyStage = !hasSelectedWorkspace ? (
    <div className="mail-stage-canvas" role="status">
      {activeSource === 'mine' ? (
        mineRows.length > 0 ? (
          <>
            <div className="mail-stage-hero">
              <span className="mail-stage-badge" aria-hidden="true">
                <MailOpen size={22} strokeWidth={1.75} />
              </span>
              <h3 className="mail-stage-title">{text.inbox.selectMessage}</h3>
              <p className="mail-stage-desc">
                {isZh
                  ? `左侧已有 ${mineRows.length} 个自绑外部账号，点选任意账号即可同步收件箱并阅读正文。`
                  : `${mineRows.length} self-bound account(s) ready. Pick one on the left to sync and read mail.`}
              </p>
            </div>
            <div className="mail-stage-actions">
              <Button
                size="sm"
                trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
                onClick={() => {
                  setSelectedMineId(mineRows[0].id);
                  setMobileStage('list');
                }}
              >
                {isZh ? '打开首个邮箱' : 'Open first account'}
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="mail-stage-hero">
              <span className="mail-stage-badge" aria-hidden="true">
                <KeyRound size={22} strokeWidth={1.75} />
              </span>
              <h3 className="mail-stage-title">
                {isZh ? '接入你的外部邮箱开始收信' : 'Connect your own mailbox'}
              </h3>
              <p className="mail-stage-desc">{text.placeholders.advancedMineEmpty}</p>
            </div>

            <div className={`mail-stage-cards ${onSale ? '' : 'is-single'}`}>
              <div className="mail-stage-card">
                <span className="mail-stage-card-head">
                  <KeyRound size={15} aria-hidden="true" />
                  {isZh ? '导入自有 Gmail / Outlook' : 'Import Gmail / Outlook'}
                </span>
                <p>
                  {isZh
                    ? '前往「外部邮箱」绑定 OAuth 或 IMAP 凭据，绑定后回到此处统一同步读信。'
                    : 'Bind OAuth or IMAP credentials under External Accounts, then read messages here.'}
                </p>
              </div>
              {onSale ? (
                <div className="mail-stage-card">
                  <span className="mail-stage-card-head">
                    <Sparkles size={15} aria-hidden="true" />
                    {isZh ? '或租用本站号池' : 'Or use site shelf'}
                  </span>
                  <p>
                    {isZh
                      ? '无需准备自有凭据，直接切换到本站货架即可按需租用 Outlook 邮箱。'
                      : 'Switch to the site shelf to rent ready-to-use Outlook mailboxes on demand.'}
                  </p>
                </div>
              ) : null}
            </div>

            <div className="mail-stage-actions">
              <Button
                size="sm"
                trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
                onClick={() => useAppStore.getState().setPage('external-accounts')}
              >
                {text.page['external-accounts']}
              </Button>
              {onSale ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setSource('site');
                    setMobileStage('list');
                  }}
                >
                  {isZh ? '切换到本站货架' : 'Open site shelf'}
                </Button>
              ) : null}
            </div>
            {offSale ? (
              <p className="mail-stage-note">
                {isZh
                  ? '当前仅开放自绑外部账号读信，请在外部邮箱完成导入。'
                  : 'Currently self-bound accounts only—import credentials in External Accounts.'}
              </p>
            ) : null}
          </>
        )
      ) : siteRows.length > 0 ? (
        <>
          <div className="mail-stage-hero">
            <span className="mail-stage-badge" aria-hidden="true">
              <MailOpen size={22} strokeWidth={1.75} />
            </span>
            <h3 className="mail-stage-title">{text.inbox.selectMessage}</h3>
            <p className="mail-stage-desc">
              {isZh
                ? `左侧已有 ${siteRows.length} 个租用中的邮箱，点选任意邮箱即可拉取新信并查看详情。`
                : `${siteRows.length} rented mailbox(es) ready. Select one on the left to fetch and read mail.`}
            </p>
          </div>
          <div className="mail-stage-actions">
            <Button
              size="sm"
              trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
              onClick={() => {
                setSelectedSiteId(siteRows[0].id);
                setMobileStage('list');
              }}
            >
              {isZh ? '打开首个邮箱' : 'Open first mailbox'}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="mail-stage-hero">
            <span className="mail-stage-badge" aria-hidden="true">
              <PackageOpen size={22} strokeWidth={1.75} />
            </span>
            <h3 className="mail-stage-title">
              {isZh ? '从本站货架租用高级邮箱' : 'Rent a hosted Outlook mailbox'}
            </h3>
            <p className="mail-stage-desc">{text.placeholders.siteRentedEmpty}</p>
          </div>

          <ol className="mail-stage-steps">
            <li className="mail-stage-step is-current">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">01</span>
                <PackageOpen size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '确认货架数量' : 'Choose quantity'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '在左侧查看当前库存与可申请数量范围' : 'Check current stock and allowed range on the left'}
              </p>
            </li>
            <li className="mail-stage-step">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">02</span>
                <Sparkles size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '一键分配邮箱' : 'Instant assignment'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '下单后立即交付独立 Outlook 邮箱并自动选中' : 'Dedicated Outlook mailboxes are assigned right away'}
              </p>
            </li>
            <li className="mail-stage-step">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">03</span>
                <ShieldCheck size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '同屏同步读信' : 'Sync & read live'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '直接在此工作台同步最新邮件、搜索与复制验证码' : 'Sync new mail, search, and copy codes in one workspace'}
              </p>
            </li>
          </ol>

          <div className="mail-stage-actions">
            <Button
              size="sm"
              variant="secondary"
              trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
              onClick={() => useAppStore.getState().setPage('external-accounts')}
            >
              {isZh ? '或绑定自有外部邮箱' : 'Or bind external account'}
            </Button>
          </div>
        </>
      )}
    </div>
  ) : undefined;

  return (
    <MailPlaneLayout
      mobileStep={selected ? (mobileStage === 'detail' ? 'detail' : 'messages') : 'mailboxes'}
      workspace={workspace}
      emptyStage={emptyStage}
      left={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2 className="page-title-with-tip">
                <span>{text.page['advanced-mailboxes']}</span>
                <InfoTip wide text={text.placeholders.advancedDesc} />
              </h2>
            </div>
          </div>
          <div className="inbox-pane-scroll">
          <div className="mail-source-switcher" data-onboarding-target="advanced-workspace" role="group" aria-label={text.page['advanced-mailboxes']}>
            <button
              type="button"
              className={`mail-source-switcher-btn ${activeSource === 'site' ? 'is-active' : ''}`}
              disabled={!onSale}
              aria-pressed={activeSource === 'site'}
              onClick={() => {
                if (!onSale) return;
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
