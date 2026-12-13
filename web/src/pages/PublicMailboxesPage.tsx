import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, type MessageDetail, type MessageSummary } from '../api';
import { EmptyState, IconButton } from '../components/shared';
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
import { buildEmailSrcDoc } from '../lib/emailHtml';
import { queryKeys } from '../lib/queryKeys';
import { firstPurchasedMailboxId, validRange } from '../lib/walletPurchase';
import { useText } from '../locales';
import { MailPlaneLayout } from './mail/MailPlaneLayout';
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

function formatLease(expiresAt: string | null | undefined, noExpiry: string, expiresLabel: string) {
  if (!expiresAt) return noExpiry;
  const stamp = new Date(expiresAt);
  if (Number.isNaN(stamp.getTime())) return noExpiry;
  return expiresLabel.replace('{time}', stamp.toLocaleString());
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
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const planeOpen = planes.data?.public_enabled !== false;
  const [selectedSourceId, setSelectedSourceId] = useState<PublicSourceId | null>(null);
  const [selectedMailboxId, setSelectedMailboxId] = useState<number | null>(null);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [enteredTtl, setTtlHours] = useState<number>();
  const [credential, setCredentialChoice] = useState<PublicCredentialOrigin>('site');
  const [userSecret, setUserSecret] = useState('');
  const [mobileStep, setMobileStep] = useState<'mailboxes' | 'messages' | 'detail'>('mailboxes');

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
      if (firstId) toast.success(labels.publicBuySuccess.replace('{count}', String(request.count)));
      else toast.error(labels.buyUnconfirmed);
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
      if (!message) return refreshBoxes();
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

  return (
    <MailPlaneLayout
      mobileStep={selectedBox ? (selectedMessageId ? 'detail' : 'messages') : mobileStep}
      left={(
        <>
          <div className="panel-header inbox-column-header">
            <div>
              <h2>{text.page['public-mailboxes']}</h2>
              <p>{text.placeholders.publicPageDesc}</p>
            </div>
          </div>
          <div className="inbox-section-heading">
            <p>{text.placeholders.publicSources}</p>
            {!sourceIssue && <span>{sources.length}</span>}
          </div>
          {sourceIssue && <PurchaseNotice issue={sourceIssue} />}
          {!sourceIssue && sources.length === 0 && (
            <PurchaseNotice issue={{ message: labels.publicSourcesEmpty, retry: () => sourcesQuery.refetch({ cancelRefetch: false }) }} />
          )}
          {/* 核对中保留键盘焦点，但不允许按过期的来源选项切换凭证方式。 */}
          {!sourceIssue?.retry && sources.length > 0 && (
            <div className="grid gap-2">
              {sources.map((row) => (
                <button
                  key={row.source_id}
                  type="button"
                  aria-disabled={!!sourceIssue}
                  className={`mailbox-row mailbox-row-select-only ${selectedSourceId === row.source_id ? 'mailbox-row-active' : ''}`}
                  onClick={() => {
                    if (sourceIssue) return;
                    setSelectedSourceId(row.source_id);
                    setCredentialChoice(row.credential_mode === 'none' ? 'none' : row.credential_mode === 'user_only' ? 'user' : 'site');
                    setUserSecret('');
                    setMobileStep('mailboxes');
                  }}
                >
                  <span className="mailbox-row-main">
                    <span className="min-w-0 flex-1 truncate font-medium">{sourceLabel(row.source_id, text)}</span>
                    <span className="badge shrink-0">
                      {row.credential_mode === 'none'
                        ? text.adminPlaceholders.credentialModeNone
                        : row.credential_mode === 'user_only'
                          ? text.adminPlaceholders.credentialModeUserOnly
                          : text.adminPlaceholders.credentialModeSiteOrUser}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {!sourceIssue && selectedSourceId && !selectedSource && sources.length > 0 && (
            <p role="status" className="text-xs text-[var(--muted)]">{labels.publicSourceGone}</p>
          )}
          {selectedSource ? (
            <div className="grid min-w-0 gap-2">
              {selectedSource.credential_mode !== 'none' ? (
                <>
                  {selectedSource.credential_mode === 'site_or_user' ? (
                    <div className="flex flex-wrap gap-2">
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
                    <div className="grid gap-2">
                      {!sourceIssue && (
                        <p className="text-sm text-[var(--muted)]" role="status">
                          {userConfigured ? labels.publicCredentialConfigured : labels.publicNeedMyCredential}
                        </p>
                      )}
                      <label className="grid gap-1 text-sm">
                        <span className="text-[var(--muted)]">{text.placeholders.publicMyCredential}</span>
                        <Input
                          controlSize="sm"
                          type="password"
                          autoComplete="off"
                          value={userSecret}
                          placeholder={text.placeholders.publicCredentialPlaceholder}
                          onChange={(event) => setUserSecret(event.target.value)}
                        />
                      </label>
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
                  ) : null}
                </>
              ) : null}
              {!sourceIssue && needsSiteKey && !siteConfigured && (
                <p role="status" className="text-xs text-[var(--muted)]">{labels.publicNeedSiteCredential}</p>
              )}
              <PurchaseCountField quantity={quantity} available={!sourceIssue && credentialReady} />
              <label className="grid gap-1 text-sm">
                <span className="text-[var(--muted)]">{labels.publicTtlHours}</span>
                <Input
                  controlSize="sm"
                  type="number"
                  min={sourceIssue ? undefined : ttlMin}
                  max={sourceIssue ? undefined : ttlMax}
                  invalid={!sourceIssue && !ttlValid}
                  value={String(ttlHours)}
                  onChange={(event) => setTtlHours(clamp(Number(event.target.value), ttlMin, ttlMax))}
                />
              </label>
              {!sourceIssue && <p className="text-xs text-[var(--muted)]">
                {labels.publicTtlRange.replace('{min}', String(ttlMin)).replace('{max}', String(ttlMax))}
              </p>}
              <Button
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
          <div className="inbox-section-heading">
            <p>{text.placeholders.publicBoxes}</p>
            <span>{boxes.length}</span>
          </div>
          {boxes.length === 0 ? (
            <EmptyState variant="quiet" label={text.placeholders.publicNoBoxes} />
          ) : (
            <div className="grid gap-2">
              {boxes.map((row) => (
                <div
                  key={row.id}
                  className={`mailbox-row mailbox-row-select-only ${selectedMailboxId === row.id ? 'mailbox-row-active' : ''}`}
                >
                  <button
                    type="button"
                    className="mailbox-row-main"
                    onClick={() => {
                      setSelectedMailboxId(row.id);
                      setMobileStep('messages');
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">{row.address}</span>
                    <span className="badge shrink-0">
                      {formatLease(row.expires_at, text.placeholders.leaseNoExpiry, text.placeholders.leaseExpires)}
                    </span>
                  </button>
                  <IconButton
                    title={text.common.delete}
                    className="shrink-0"
                    onClick={() => removeBox.mutate(row.id)}
                    disabled={removeBox.isPending}
                  >
                    <Trash2 size={14} />
                  </IconButton>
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
              <p>{selectedBox ? selectedBox.address : text.placeholders.publicPickBox}</p>
            </div>
            {selectedBox ? (
              <IconButton
                title={text.common.refresh}
                className={mailQuery.isFetching ? 'is-refetching' : ''}
                onClick={() => mailQuery.refetch()}
              >
                <RefreshCw size={16} />
              </IconButton>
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
                  <span className="mailbox-row-main">
                    <span className="min-w-0 flex-1 truncate font-medium">{message.subject || text.common.noSubject}</span>
                    <span className="text-xs text-[var(--muted)]">{message.from_address}</span>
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
        />
      )}
    />
  );
}

function PublicMessageDetail({
  message,
  loading,
  error,
  onRetry
}: {
  message?: MessageDetail;
  loading: boolean;
  error?: unknown;
  onRetry?: () => void;
}) {
  const text = useText();
  if (loading) return <EmptyState variant="fill" label={text.common.loading} />;
  if (error) {
    return (
      <div className="grid gap-3">
        <EmptyState variant="fill" label={error instanceof Error ? error.message : text.common.retry} />
        {onRetry ? (
          <Button size="sm" variant="secondary" onClick={onRetry}>
            {text.common.retry}
          </Button>
        ) : null}
      </div>
    );
  }
  if (!message) return <EmptyState variant="fill" label={text.inbox.selectMessage} />;
  const hasHtml = Boolean(message.html_content?.trim());
  return (
    <aside className="panel mail-detail-panel min-h-96">
      <div className="panel-header">
        <div>
          <h2 className="truncate">{message.subject || text.common.noSubject}</h2>
          <p className="truncate">{message.from_name || message.from_address}</p>
        </div>
      </div>
      <div className="mb-3 grid gap-1 text-xs text-[var(--muted)]">
        <div>To: {message.recipient}</div>
        <div>{new Date(message.created_at).toLocaleString()}</div>
      </div>
      {hasHtml ? (
        <iframe
          className="message-frame"
          title={`${text.inbox.messages}: ${message.subject || text.common.noSubject}`}
          sandbox="allow-downloads"
          referrerPolicy="no-referrer"
          srcDoc={buildEmailSrcDoc(message.html_content || '')}
        />
      ) : message.text_content ? (
        <div className="message-rendered-text">{message.text_content}</div>
      ) : (
        <EmptyState variant="quiet" label={text.inbox.empty} />
      )}
    </aside>
  );
}
