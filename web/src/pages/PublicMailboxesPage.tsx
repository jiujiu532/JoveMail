import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, CheckCircle2, Clock, Copy, Layers, MailOpen, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, type MessageDetail, type MessageSummary } from '../api';
import { EmptyState, IconButton, SenderBrandAvatar } from '../components/shared';
import { Button, Input } from '../components/ui';
import {
  deletePublicMailbox,
  getPublicMailMessage,
  listPublicMail,
  listPublicMailboxes,
  listPublicSources,
  purchasePublicCatalog,
  putPublicSourceCredential
} from '../features/public-mailbox/publicMailboxApi';
import type { PublicCredentialOrigin, PublicPurchaseRequest, PublicSource, PublicSourceId } from '../features/public-mailbox/types';
import { useMailPlanes } from '../hooks/useMailPlanes';
import { copy } from '../lib/clipboard';
import { extractCode, relativeTime } from '../lib/display';
import { buildEmailSrcDoc } from '../lib/emailHtml';
import { queryKeys } from '../lib/queryKeys';
import { VerificationCodeCopyButton } from '../lib/VerificationCodeCopyButton';
import { firstPurchasedMailboxId, validRange } from '../lib/walletPurchase';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { MailPlaneLayout } from './mail/MailPlaneLayout';
import { MailPurchaseReceipt, type MailPurchaseReceiptState } from './mail/MailPurchaseReceipt';
import { PurchaseCountField, PurchaseNotice, PurchasePlaneStatus } from './mail/PurchaseCountField';
import { invalidatePurchaseQuery, purchaseRejection, usePurchaseCount, usePurchaseQueryIssue } from './mail/usePurchaseCount';
import '../styles/inbox.css';
import '../styles/automation.css';

function sourceLabel(sourceId: PublicSourceId, text: ReturnType<typeof useText>) {
  switch (sourceId) {
    case 'gptmail':
      return text.placeholders.publicSourceGptmail;
    case 'yyds':
      return text.placeholders.publicSourceYyds;
    case 'mailtm':
      return text.placeholders.publicSourceMailtm;
    case 'guerrilla':
      return text.placeholders.publicSourceGuerrilla;
    case 'tempmaillol':
      return text.placeholders.publicSourceTempmaillol;
    default:
      return sourceId;
  }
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

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function supportsOrigin(source: PublicSource, origin: PublicCredentialOrigin) {
  if (source.credential_mode === 'none') return origin === 'none';
  if (source.credential_mode === 'user_only') return origin === 'user';
  return source.credential_mode === 'site_or_user' && origin !== 'none';
}

export function publicSourceErrorMessage(message: string, text: ReturnType<typeof useText>) {
  switch (message) {
    case 'source credential rejected':
      return text.placeholders.publicErrCredentialRejected;
    case 'captcha required':
      return text.placeholders.publicErrCaptcha;
    case 'source busy':
      return text.placeholders.publicErrBusy;
    case 'source is not supported':
      return text.placeholders.publicErrUnsupported;
    case 'source request failed':
      return text.placeholders.publicErrRequestFailed;
    case 'site credential is not configured':
      return text.placeholders.publicNeedSiteCredential;
    case 'user credential is not configured':
      return text.placeholders.publicNeedMyCredential;
    default:
      return message;
  }
}

export function PublicMailboxesPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const planeOpen = planes.data?.public_enabled !== false;
  const [selectedSourceId, setSelectedSourceId] = useState<PublicSourceId | null>(null);
  const [selectedMailboxId, setSelectedMailboxId] = useState<number | null>(null);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [enteredTtl, setTtlHours] = useState<number>();
  const [credential, setCredentialChoice] = useState<PublicCredentialOrigin>('site');
  const [userSecret, setUserSecret] = useState('');
  const [editingCredential, setEditingCredential] = useState(false);
  const [mobileStep, setMobileStep] = useState<'mailboxes' | 'messages' | 'detail'>('mailboxes');
  const [receipt, setReceipt] = useState<MailPurchaseReceiptState | null>(null);

  const checkPurchase = planes.data?.public_enabled === true;
  const sourcesQuery = useQuery({
    queryKey: queryKeys.publicSources,
    queryFn: listPublicSources,
    enabled: checkPurchase,
    staleTime: 15_000
  });
  const boxesQuery = useQuery({
    queryKey: queryKeys.publicMailboxes,
    queryFn: listPublicMailboxes,
    enabled: planeOpen,
    staleTime: 15_000
  });

  const sourceData = sourcesQuery.data;
  const sourceItems = sourceData?.items;
  const validSources = Array.isArray(sourceItems) && sourceItems.every((row) =>
    typeof row?.source_id === 'string' && row.source_id.trim().length > 0 && typeof row.enabled === 'boolean'
  );
  const sources = useMemo(() => validSources ? sourceItems.filter((row) => row.enabled) : [], [sourceItems, validSources]);
  // 刷新后若原凭证来源不再适用，要求用户重选，不能默默改走另一种密钥。
  const selectedSource = sources.find((row) => row.source_id === selectedSourceId && supportsOrigin(row, credential));
  const quantity = usePurchaseCount({ plane: 'public', min: sourceData?.buy_min, max: sourceData?.buy_max }, checkPurchase);
  const ttlMin = sourceData?.ttl_min_hours ?? 0;
  const ttlMax = sourceData?.ttl_max_hours ?? 0;
  const ttlHours = enteredTtl ?? ttlMin;
  const labels = text.placeholders;
  const sourceIssue = usePurchaseQueryIssue(labels, [
    { query: planes, failure: labels.buyRulesFailed, incomplete: !checkPurchase },
    {
      query: sourcesQuery, failure: labels.publicSourcesFailed,
      incomplete: !validSources || quantity.missing === 'rules'
        || !validRange(sourceData?.ttl_min_hours, sourceData?.ttl_max_hours, 0)
        || sources.some((row) => !['none', 'user_only', 'site_or_user'].includes(row.credential_mode))
        || (selectedSource && credential !== 'none' && typeof selectedSource[`${credential}_configured`] !== 'boolean')
    }
  ], quantity.issue);
  const boxes = boxesQuery.data ?? [];
  const selectedBox = boxes.find((row) => row.id === selectedMailboxId) ?? null;
  const needsUserKey = credential === 'user';
  const needsSiteKey = credential === 'site';
  const userConfigured = selectedSource?.user_configured === true;
  const siteConfigured = selectedSource?.site_configured === true;

  useEffect(() => {
    setSelectedMessageId(null);
  }, [selectedMailboxId]);

  const mailQuery = useQuery({
    queryKey: queryKeys.publicMail(selectedMailboxId ?? 0),
    queryFn: () => listPublicMail(selectedMailboxId ?? 0),
    enabled: planeOpen && Boolean(selectedMailboxId)
  });
  const messages: MessageSummary[] = mailQuery.data ?? [];

  const detailQuery = useQuery({
    queryKey: queryKeys.publicMailMessage(selectedMailboxId ?? 0, selectedMessageId ?? ''),
    queryFn: () => getPublicMailMessage(selectedMessageId ?? ''),
    enabled: planeOpen && Boolean(selectedMailboxId) && Boolean(selectedMessageId)
  });
  const selectedMessage: MessageDetail | undefined = detailQuery.data;

  const saveCredential = useMutation({
    mutationFn: () => {
      if (!selectedSource) throw new Error(text.placeholders.publicPickSource);
      return putPublicSourceCredential(selectedSource.source_id, userSecret);
    },
    onSuccess: async () => {
      setUserSecret('');
      setEditingCredential(false);
      toast.success(text.placeholders.publicCredentialConfigured);
      await invalidatePurchaseQuery(queryClient, queryKeys.publicSources);
    },
    onError: (error: Error) => toast.error(publicSourceErrorMessage(error.message, text))
  });

  const refreshBoxes = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.publicMailboxes }),
    invalidatePurchaseQuery(queryClient, queryKeys.quotaUsage)
  ]);
  const purchase = useMutation({
    mutationFn: (request: PublicPurchaseRequest) => purchasePublicCatalog(request),
    networkMode: 'always',
    retry: false,
    onSuccess: async (result, request) => {
      const firstId = firstPurchasedMailboxId(result?.items, request.count);
      if (firstId && Array.isArray(result?.items)) {
        toast.success(labels.publicBuySuccess.replace('{count}', String(request.count)));
        setReceipt({
          kind: 'batch',
          items: result.items.map((item) => ({
            id: item.id,
            address: item.address || '',
            label: item.address || `#${item.id}`,
            badge: sourceLabel(item.source_id || request.source_id, text),
            expiresAt: item.expires_at
          }))
        });
      } else {
        toast.error(labels.buyUnconfirmed);
        setReceipt({ kind: 'unconfirmed' });
      }
      await refreshBoxes();
      if (firstId) {
        setSelectedMailboxId(firstId);
        setMobileStep('messages');
      }
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.quota) {
        void invalidatePurchaseQuery(queryClient, queryKeys.quotaUsage);
        return;
      }
      const message = purchaseRejection(error);
      toast.error(message ? publicSourceErrorMessage(message, text) : labels.buyUnconfirmed);
      if (!message) {
        setReceipt({ kind: 'unconfirmed' });
        return refreshBoxes();
      }
    }
  });

  const removeBox = useMutation({
    mutationFn: (id: number) => deletePublicMailbox(id),
    onSuccess: async (_data, id) => {
      toast.success(text.placeholders.publicBoxDeleted);
      if (selectedMailboxId === id) {
        setSelectedMailboxId(null);
        setSelectedMessageId(null);
        setMobileStep('mailboxes');
      }
      await refreshBoxes();
    },
    onError: (error: Error) => toast.error(publicSourceErrorMessage(error.message, text))
  });

  if (!planeOpen) {
    return <PurchasePlaneStatus planes={planes} title={text.page['public-mailboxes']} description={text.placeholders.publicDesc} />;
  }

  const ttlValid = Number.isInteger(ttlHours) && ttlHours >= ttlMin && ttlHours <= ttlMax;
  const credentialReady = (!needsUserKey || userConfigured) && (!needsSiteKey || siteConfigured);
  const buyDisabled =
    !!sourceIssue || !selectedSource || !quantity.valid || !ttlValid || !credentialReady || purchase.isPending;
  const isZh = language === 'zh-CN';

  const emptyStage = !selectedBox ? (
    <div className="mail-stage-canvas" role="status">
      {boxes.length > 0 ? (
        <>
          <div className="mail-stage-hero">
            <span className="mail-stage-badge" aria-hidden="true">
              <MailOpen size={22} strokeWidth={1.75} />
            </span>
            <h3 className="mail-stage-title">{text.placeholders.publicPickBox}</h3>
            <p className="mail-stage-desc">
              {isZh
                ? `左侧已有 ${boxes.length} 只公共箱，点选任意一只即可查看实时来信与邮件正文。`
                : `${boxes.length} public mailbox(es) ready on the left. Select one to read incoming messages.`}
            </p>
          </div>
          <div className="mail-stage-actions">
            <Button
              size="sm"
              trailingIcon={<ArrowRight size={14} aria-hidden="true" />}
              onClick={() => {
                setSelectedMailboxId(boxes[0].id);
                setMobileStep('messages');
              }}
            >
              {isZh ? '打开首只公共箱' : 'Open first box'}
            </Button>
          </div>
        </>
      ) : selectedSource ? (
        <>
          <div className="mail-stage-hero">
            <span className="mail-stage-badge" aria-hidden="true">
              <Sparkles size={22} strokeWidth={1.75} />
            </span>
            <span className="mail-stage-eyebrow">{text.placeholders.publicPickBox}</span>
            <h3 className="mail-stage-title">
              {isZh
                ? `已选公共源：${sourceLabel(selectedSource.source_id, text)}`
                : `Selected source: ${sourceLabel(selectedSource.source_id, text)}`}
            </h3>
            <p className="mail-stage-desc">
              {!credentialReady
                ? (isZh
                  ? '请先在左侧完成该公共源的密钥配置，再确认数量与有效时长领取公共箱。'
                  : 'Complete the key setup on the left, then set count and lifetime to claim a box.')
                : (isZh
                  ? '在左侧确认数量与有效时长后领取公共箱，完成后会自动进入三栏收信工作台。'
                  : 'Confirm count and lifetime on the left to claim—your 3-pane inbox opens right away.')}
            </p>
          </div>

          <ol className="mail-stage-steps">
            <li className="mail-stage-step is-done">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">01</span>
                <CheckCircle2 size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '已选公共源' : 'Source selected'}</p>
              <p className="mail-stage-step-copy">{sourceLabel(selectedSource.source_id, text)}</p>
            </li>
            <li className="mail-stage-step is-current">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">02</span>
                <Clock size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '设定数量与时长' : 'Set count & TTL'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '在左侧核对参数并下单领取临时公共箱' : 'Review parameters on the left and claim your box'}
              </p>
            </li>
            <li className="mail-stage-step">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">03</span>
                <MailOpen size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '三栏即时读信' : 'Read in 3 panes'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '领取后自动切换至收件列表与正文预览' : 'Switches directly to message list and detail reader'}
              </p>
            </li>
          </ol>
        </>
      ) : (
        <>
          <div className="mail-stage-hero">
            <span className="mail-stage-badge" aria-hidden="true">
              <Layers size={22} strokeWidth={1.75} />
            </span>
            <span className="mail-stage-eyebrow">{text.placeholders.publicPickBox}</span>
            <h3 className="mail-stage-title">
              {isZh ? '在左侧选一个公共源开始' : 'Pick a public source on the left'}
            </h3>
            <p className="mail-stage-desc">
              {isZh
                ? '公共邮箱即领即用、随时销毁。从左侧挑选任意可用公共源，按需领取一次性收件箱。'
                : 'Disposable public mailboxes ready on demand. Pick an enabled source on the left to claim one.'}
            </p>
          </div>

          <ol className="mail-stage-steps">
            <li className="mail-stage-step is-current">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">01</span>
                <Layers size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '挑选公共源' : 'Pick a source'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '点击左侧公共源瓷砖，免密钥源可直接领取' : 'Select a source tile on the left—no-key sources work instantly'}
              </p>
            </li>
            <li className="mail-stage-step">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">02</span>
                <Clock size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '设定数量与时长' : 'Set count & TTL'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '按需选择领取数量与本站保留有效小时数' : 'Choose how many boxes and how long to keep them'}
              </p>
            </li>
            <li className="mail-stage-step">
              <div className="mail-stage-step-head">
                <span className="mail-stage-step-num">03</span>
                <MailOpen size={14} className="mail-stage-step-icon" aria-hidden="true" />
              </div>
              <p className="mail-stage-step-title">{isZh ? '三栏即时读信' : 'Read in 3 panes'}</p>
              <p className="mail-stage-step-copy">
                {isZh ? '领取并选中邮箱后立即进入收件列表与正文预览' : 'Once claimed and selected, read mail in the 3-pane workspace'}
              </p>
            </li>
          </ol>
        </>
      )}
    </div>
  ) : undefined;

  return (
    <MailPlaneLayout
      mobileStep={selectedBox ? (selectedMessageId ? 'detail' : 'messages') : mobileStep}
      emptyStage={emptyStage}
      left={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2>{text.page['public-mailboxes']}</h2>
            </div>
          </div>

          <div className="inbox-pane-scroll">
          {receipt ? (
            <MailPurchaseReceipt
              receipt={receipt}
              selectedId={selectedMailboxId}
              onSelect={(id) => {
                setSelectedMailboxId(id);
                setMobileStep('messages');
              }}
              onClose={() => setReceipt(null)}
              onRefresh={() => { void boxesQuery.refetch(); }}
              refreshing={boxesQuery.isFetching}
            />
          ) : null}

          <div className="public-source-section">
            <div className="inbox-section-heading">
              <p>{text.placeholders.publicSources}</p>
              {!sourceIssue && <span className="mail-source-count">{sources.length}</span>}
            </div>
            {sourceIssue && <PurchaseNotice issue={sourceIssue} />}
            {!sourceIssue && sources.length === 0 && (
              <PurchaseNotice issue={{ message: labels.publicSourcesEmpty, retry: () => sourcesQuery.refetch({ cancelRefetch: false }) }} />
            )}
            {/* 核对中保留键盘焦点，但不允许按过期的来源选项切换凭证方式。 */}
            {!sourceIssue?.retry && sources.length > 0 && (
              <div className="public-source-grid">
                {sources.map((row) => {
                  const isSelected = selectedSourceId === row.source_id;
                  const modeLabel = row.credential_mode === 'none'
                    ? text.adminPlaceholders.credentialModeNone
                    : row.credential_mode === 'user_only'
                      ? text.adminPlaceholders.credentialModeUserOnly
                      : text.adminPlaceholders.credentialModeSiteOrUser;
                  return (
                    <button
                      key={row.source_id}
                      type="button"
                      aria-pressed={isSelected}
                      aria-disabled={!!sourceIssue}
                      className={`public-source-card ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => {
                        if (sourceIssue) return;
                        setSelectedSourceId(row.source_id);
                        setCredentialChoice(row.credential_mode === 'none' ? 'none' : row.credential_mode === 'user_only' ? 'user' : 'site');
                        setUserSecret('');
                        setEditingCredential(false);
                        setMobileStep('mailboxes');
                      }}
                    >
                      <span className="public-source-name">{sourceLabel(row.source_id, text)}</span>
                      <span className="public-source-mode">{modeLabel}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {!sourceIssue && selectedSourceId && !selectedSource && sources.length > 0 && (
              <p role="status" className="text-xs text-[var(--muted)]">{labels.publicSourceGone}</p>
            )}
            {selectedSource ? (
              <div className="public-order-grid">
                {selectedSource.credential_mode !== 'none' ? (
                  <div className="public-cred-box">
                    {selectedSource.credential_mode === 'site_or_user' ? (
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          size="sm"
                          variant={needsSiteKey ? 'primary' : 'secondary'}
                          aria-pressed={needsSiteKey}
                          disabled={!!sourceIssue}
                          onClick={() => setCredentialChoice('site')}
                        >
                          {text.placeholders.publicUseSite}
                        </Button>
                        <Button
                          size="sm"
                          variant={needsUserKey ? 'primary' : 'secondary'}
                          aria-pressed={needsUserKey}
                          disabled={!!sourceIssue}
                          onClick={() => setCredentialChoice('user')}
                        >
                          {text.placeholders.publicUseMine}
                        </Button>
                      </div>
                    ) : null}
                    {needsUserKey ? (
                      userConfigured && !editingCredential ? (
                        <div className="public-cred-configured-row" role="status">
                          <span className="public-cred-configured-copy">
                            <CheckCircle2 size={13} className="shrink-0 text-[var(--good)]" aria-hidden="true" />
                            <span>{labels.publicCredentialConfigured}</span>
                          </span>
                          <button
                            type="button"
                            className="public-cred-edit-link"
                            disabled={!!sourceIssue}
                            onClick={() => setEditingCredential(true)}
                          >
                            {isZh ? '更换密钥' : 'Update key'}
                          </button>
                        </div>
                      ) : (
                        <div className="grid gap-1.5">
                          {!sourceIssue && (
                            <p className="text-[11px] text-[var(--muted)]" role="status">
                              {userConfigured ? labels.publicCredentialConfigured : labels.publicNeedMyCredential}
                            </p>
                          )}
                          <div className="public-cred-inline-form">
                            <Input
                              controlSize="sm"
                              type="password"
                              autoComplete="off"
                              value={userSecret}
                              aria-label={text.placeholders.publicMyCredential}
                              placeholder={text.placeholders.publicCredentialPlaceholder}
                              onChange={(event) => setUserSecret(event.target.value)}
                            />
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={!!sourceIssue || !userSecret.trim() || saveCredential.isPending}
                              loading={saveCredential.isPending}
                              onClick={() => saveCredential.mutate()}
                            >
                              {text.placeholders.publicSaveCredential}
                            </Button>
                          </div>
                        </div>
                      )
                    ) : null}
                    {!sourceIssue && needsSiteKey && !siteConfigured && (
                      <p role="status" className="text-xs text-[var(--warn)]">{labels.publicNeedSiteCredential}</p>
                    )}
                  </div>
                ) : null}
                <PurchaseCountField
                  quantity={quantity}
                  available={!sourceIssue && credentialReady}
                  pairField={(
                    <label className="grid min-w-0 gap-1" title={labels.publicTtlHours}>
                      <span className="inbox-metric-label">
                        {isZh ? `有效小时 (${ttlMin}–${ttlMax})` : `TTL (${ttlMin}–${ttlMax}h)`}
                      </span>
                      <Input
                        controlSize="sm"
                        type="number"
                        min={sourceIssue ? undefined : ttlMin}
                        max={sourceIssue ? undefined : ttlMax}
                        invalid={!sourceIssue && !ttlValid}
                        aria-label={labels.publicTtlHours}
                        value={String(ttlHours)}
                        onChange={(event) => setTtlHours(clamp(Number(event.target.value), ttlMin, ttlMax))}
                      />
                    </label>
                  )}
                />
                {!sourceIssue && (
                  <p className="text-[11px] text-[var(--muted)]">
                    {labels.publicTtlRange.replace('{min}', String(ttlMin)).replace('{max}', String(ttlMax))}
                  </p>
                )}
                <Button
                  className="w-full"
                  disabled={buyDisabled}
                  loading={purchase.isPending}
                  onClick={() => {
                    if (buyDisabled) return;
                    purchase.mutate({ source_id: selectedSource.source_id, count: quantity.count, ttl_hours: ttlHours, credential });
                  }}
                >
                  {quantity.submitLabel}
                </Button>
              </div>
            ) : null}
          </div>

          <div className="public-boxes-section">
          <div className="inbox-section-heading">
            <p>{text.placeholders.publicBoxes}</p>
            <span>{boxes.length}</span>
          </div>
          {boxes.length === 0 ? (
            <div className="mail-left-compact-empty" role="status">{text.placeholders.publicNoBoxes}</div>
          ) : (
            <div className="grid gap-1.5">
              {boxes.map((row) => {
                const lease = formatCompactLease(
                  row.expires_at,
                  language,
                  text.placeholders.leaseNoExpiry,
                  text.placeholders.leaseExpires
                );
                return (
                  <div
                    key={row.id}
                    className={`mailbox-row mailbox-row-compact ${selectedMailboxId === row.id ? 'mailbox-row-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="mailbox-row-main"
                      onClick={() => {
                        setSelectedMailboxId(row.id);
                        setMobileStep('messages');
                      }}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{row.address}</span>
                        <span className="mail-row-submeta" title={lease.full}>
                          {row.source_id ? (
                            <span className="mail-inline-chip">{sourceLabel(row.source_id, text)}</span>
                          ) : null}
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
                    <IconButton
                      title={text.common.delete}
                      className="shrink-0"
                      onClick={() => removeBox.mutate(row.id)}
                      disabled={removeBox.isPending}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </IconButton>
                  </div>
                );
              })}
            </div>
          )}
          </div>
          </div>
        </>
      )}
      middle={(
        <>
          <div className="panel-header inbox-column-header">
            <div className="min-w-0 flex-1">
              {selectedBox ? (
                <button
                  type="button"
                  className="btn-ghost inbox-mobile-back mb-1"
                  onClick={() => {
                    setSelectedMailboxId(null);
                    setSelectedMessageId(null);
                    setMobileStep('mailboxes');
                  }}
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  {labels.backToBoxes}
                </button>
              ) : null}
              <div className="inbox-header-title-row">
                <h2>{text.inbox.messages}</h2>
                {selectedBox ? (
                  <span className="inbox-header-count">{messages.length}</span>
                ) : null}
              </div>
              {selectedBox ? <p className="truncate">{selectedBox.address}</p> : null}
            </div>
            {selectedBox ? (
              <div className="flex shrink-0 items-center gap-1">
                <IconButton
                  title={labels.copyAddress}
                  onClick={(event) => {
                    void copy(selectedBox.address, {
                      event,
                      toastMessage: labels.addressCopied
                    });
                  }}
                >
                  <Copy size={15} aria-hidden="true" />
                </IconButton>
                <IconButton
                  title={text.common.refresh}
                  className={mailQuery.isFetching ? 'is-refetching' : ''}
                  onClick={() => mailQuery.refetch()}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                </IconButton>
              </div>
            ) : null}
          </div>
          {!selectedBox ? (
            <EmptyState variant="fill" label={text.placeholders.publicPickBox} />
          ) : mailQuery.isError ? (
            <EmptyState variant="fill" label={mailQuery.error instanceof Error ? mailQuery.error.message : text.common.retry} />
          ) : messages.length === 0 ? (
            <EmptyState variant="fill" label={text.inbox.empty} />
          ) : (
            <div className="mail-list inbox-scroll-list" role="list">
              {messages.map((message) => (
                <button
                  key={message.id}
                  type="button"
                  className={`mail-row ${selectedMessageId === message.id ? 'mail-row-active' : ''}`}
                  onClick={() => {
                    setSelectedMessageId(message.id);
                    setMobileStep('detail');
                  }}
                >
                  <span className="public-msg-row">
                    <SenderBrandAvatar
                      fromAddress={message.from_address}
                      fromName={message.from_name}
                      size="sm"
                    />
                    <span className="grid min-w-0 gap-0.5">
                      <span className="public-msg-top">
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--foreground)]">
                          {message.subject || text.common.noSubject}
                        </span>
                        {message.created_at ? (
                          <span className="public-msg-time">{relativeTime(message.created_at)}</span>
                        ) : null}
                      </span>
                      <span className="public-msg-from">{message.from_name || message.from_address}</span>
                      {message.preview ? <span className="public-msg-snippet">{message.preview}</span> : null}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
      right={(
        <PublicMessageDetail
          message={selectedMessage}
          loading={Boolean(selectedMessageId) && detailQuery.isLoading}
          error={detailQuery.error}
          onRetry={() => detailQuery.refetch()}
          onBack={() => {
            setSelectedMessageId(null);
            setMobileStep('messages');
          }}
        />
      )}
    />
  );
}

function PublicMessageDetail({
  message,
  loading,
  error,
  onRetry,
  onBack
}: {
  message?: MessageDetail;
  loading: boolean;
  error?: unknown;
  onRetry?: () => void;
  onBack?: () => void;
}) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const [bodyMode, setBodyMode] = useState<'html' | 'text'>('html');

  useEffect(() => {
    setBodyMode('html');
  }, [message?.id]);

  if (loading) {
    return (
      <aside className="panel mail-detail-panel min-h-96" aria-busy="true">
        <span className="sr-only" role="status" aria-live="polite">{text.common.loading}</span>
        <div className="mail-detail-skeleton" aria-hidden="true">
          <div className="panel-header mail-detail-skeleton-header">
            <div className="mail-detail-title-row">
              <span className="mail-skeleton-line mail-detail-skeleton-avatar" />
              <span className="mail-skeleton-stack mail-detail-skeleton-title-stack">
                <span className="mail-skeleton-line mail-detail-skeleton-subject" />
                <span className="mail-skeleton-line mail-detail-skeleton-from" />
              </span>
            </div>
          </div>
          <div className="mail-detail-skeleton-meta">
            <span className="mail-skeleton-line mail-detail-skeleton-meta-line" />
            <span className="mail-skeleton-line mail-detail-skeleton-meta-line mail-detail-skeleton-meta-line-short" />
          </div>
          <div className="mail-detail-skeleton-body">
            <span className="mail-skeleton-line mail-detail-skeleton-body-line" />
            <span className="mail-skeleton-line mail-detail-skeleton-body-line mail-detail-skeleton-body-line-wide" />
            <span className="mail-skeleton-line mail-detail-skeleton-body-line mail-detail-skeleton-body-line-medium" />
          </div>
        </div>
      </aside>
    );
  }
  if (error) {
    return (
      <aside className="panel mail-detail-panel mail-detail-empty">
        <div className="grid gap-3 place-items-center text-center">
          <EmptyState label={error instanceof Error ? error.message : text.common.retry} />
          {onRetry ? (
            <Button size="sm" variant="secondary" onClick={onRetry}>
              {text.common.retry}
            </Button>
          ) : null}
        </div>
      </aside>
    );
  }
  if (!message) {
    return (
      <aside className="panel mail-detail-panel mail-detail-empty">
        <div className="mail-empty-stage">
          <span className="mail-empty-stage-icon" aria-hidden="true">
            <MailOpen size={20} strokeWidth={1.75} />
          </span>
          <p className="mail-empty-stage-title">{text.inbox.selectMessage}</p>
        </div>
      </aside>
    );
  }

  const code = extractCode(message);
  const hasHtml = Boolean(message.html_content?.trim());
  const hasText = Boolean(message.text_content?.trim());
  const showHtml = hasHtml && (bodyMode === 'html' || !hasText);

  return (
    <aside className="panel mail-detail-panel">
      {onBack ? (
        <button className="btn-ghost inbox-mobile-back" type="button" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          {text.placeholders.backToMessages}
        </button>
      ) : null}
      <div className="panel-header">
        <div className="mail-detail-title-row">
          <SenderBrandAvatar
            fromAddress={message.from_address}
            fromName={message.from_name}
            size="lg"
            className="mail-detail-avatar"
          />
          <div className="min-w-0">
            <h2 className="truncate">{message.subject || text.common.noSubject}</h2>
            <p className="truncate">{message.from_name || message.from_address}</p>
          </div>
        </div>
      </div>
      <div className="mb-3 grid gap-1 text-xs text-[var(--muted)]">
        <div>{text.shared.to}: {message.recipient}</div>
        <div>{new Date(message.created_at).toLocaleString(language)}</div>
      </div>
      {code ? (
        <div className="message-code-row">
          <VerificationCodeCopyButton code={code} />
        </div>
      ) : null}
      {hasHtml && hasText ? (
        <div className="public-detail-toolbar">
          <div className="inline-flex gap-1 rounded-md border border-[var(--border)] bg-[var(--soft)] p-0.5">
            <button
              type="button"
              className={`rounded px-2.5 py-1 text-xs font-medium ${showHtml ? 'bg-[var(--panel)] text-[var(--foreground)] shadow-xs' : 'text-[var(--muted)]'}`}
              onClick={() => setBodyMode('html')}
            >
              {text.placeholders.viewHtml}
            </button>
            <button
              type="button"
              className={`rounded px-2.5 py-1 text-xs font-medium ${!showHtml ? 'bg-[var(--panel)] text-[var(--foreground)] shadow-xs' : 'text-[var(--muted)]'}`}
              onClick={() => setBodyMode('text')}
            >
              {text.placeholders.viewText}
            </button>
          </div>
        </div>
      ) : null}
      {showHtml ? (
        <iframe
          className="message-frame"
          title={`${text.inbox.messages}: ${message.subject || text.common.noSubject}`}
          aria-label={`${text.inbox.messages}: ${message.subject || text.common.noSubject}`}
          sandbox="allow-downloads"
          referrerPolicy="no-referrer"
          srcDoc={buildEmailSrcDoc(message.html_content || '')}
        />
      ) : hasText ? (
        <div className="message-rendered-text">{message.text_content}</div>
      ) : (
        <EmptyState variant="quiet" label={text.inbox.empty} />
      )}
    </aside>
  );
}
