import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import type { MessageDetail, MessageSummary, QuotaUsageItem } from '../api';
import { api } from '../api';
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
import type { PublicCredentialOrigin, PublicSource, PublicSourceId } from '../features/public-mailbox/types';
import { useMailPlanes } from '../hooks/useMailPlanes';
import { buildEmailSrcDoc } from '../lib/emailHtml';
import { queryKeys } from '../lib/queryKeys';
import { clampBuyCount, clampPurchasable, walletRemaining } from '../lib/walletPurchase';
import { useText } from '../locales';
import { MailPlaneLayout, PlaneClosedNotice } from './mail/MailPlaneLayout';
import '../styles/inbox.css';
import '../styles/automation.css';

const DEFAULT_BUY_MIN = 1;
const DEFAULT_BUY_MAX = 20;
const DEFAULT_TTL_MIN = 0;
const DEFAULT_TTL_MAX = 72;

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

function purchaseCredentialFor(source: PublicSource | null, choice: PublicCredentialOrigin): PublicCredentialOrigin {
  if (!source || source.credential_mode === 'none') return 'none';
  if (source.credential_mode === 'user_only') return 'user';
  return choice === 'user' ? 'user' : 'site';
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
  const quotaUsage = useQuery({
    queryKey: queryKeys.quotaUsage,
    queryFn: () => api<QuotaUsageItem[]>('/api/quota/usage'),
    staleTime: 15_000,
    enabled: planeOpen
  });
  const [selectedSourceId, setSelectedSourceId] = useState<PublicSourceId | null>(null);
  const [selectedMailboxId, setSelectedMailboxId] = useState<number | null>(null);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [buyCount, setBuyCount] = useState(DEFAULT_BUY_MIN);
  const [ttlHours, setTtlHours] = useState(DEFAULT_TTL_MIN);
  const [credentialChoice, setCredentialChoice] = useState<PublicCredentialOrigin>('site');
  const [userSecret, setUserSecret] = useState('');
  const [mobileStep, setMobileStep] = useState<'mailboxes' | 'messages' | 'detail'>('mailboxes');

  const sourcesQuery = useQuery({
    queryKey: queryKeys.publicSources,
    queryFn: listPublicSources,
    enabled: planeOpen,
    staleTime: 15_000
  });
  const boxesQuery = useQuery({
    queryKey: queryKeys.publicMailboxes,
    queryFn: listPublicMailboxes,
    enabled: planeOpen,
    staleTime: 15_000
  });

  const sources = useMemo(
    () => (sourcesQuery.data?.items ?? []).filter((row) => row.enabled),
    [sourcesQuery.data]
  );
  const selectedSource = sources.find((row) => row.source_id === selectedSourceId) ?? null;
  const buyMin = Math.max(1, sourcesQuery.data?.buy_min ?? DEFAULT_BUY_MIN);
  const buyMax = Math.max(buyMin, sourcesQuery.data?.buy_max ?? DEFAULT_BUY_MAX);
  const ttlMin = Math.max(0, sourcesQuery.data?.ttl_min_hours ?? DEFAULT_TTL_MIN);
  const ttlMax = Math.max(ttlMin, sourcesQuery.data?.ttl_max_hours ?? DEFAULT_TTL_MAX);
  const holdingRemain = walletRemaining(quotaUsage.data, 'public_box_total');
  const dailyRemain = walletRemaining(quotaUsage.data, 'public_box_daily');
  const maxPurchasable = clampPurchasable(buyMax, holdingRemain, dailyRemain);
  const boxes = boxesQuery.data ?? [];
  const selectedBox = boxes.find((row) => row.id === selectedMailboxId) ?? null;
  const credential = purchaseCredentialFor(selectedSource, credentialChoice);
  const needsUserKey = credential === 'user';
  const needsSiteKey = credential === 'site';
  const userConfigured = Boolean(selectedSource?.user_configured);
  const siteConfigured = Boolean(selectedSource?.site_configured);

  useEffect(() => {
    setBuyCount((current) => clampBuyCount(current, buyMin, maxPurchasable));
  }, [buyMin, maxPurchasable]);

  useEffect(() => {
    setTtlHours((current) => clamp(current, ttlMin, ttlMax));
  }, [ttlMin, ttlMax]);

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
      await queryClient.invalidateQueries({ queryKey: queryKeys.publicSources });
    },
    onError: (error: Error) => toast.error(publicSourceErrorMessage(error.message, text))
  });

  const purchase = useMutation({
    mutationFn: () => {
      if (!selectedSource) throw new Error(text.placeholders.publicPickSource);
      return purchasePublicCatalog({
        source_id: selectedSource.source_id,
        count: buyCount,
        ttl_hours: ttlHours,
        credential
      });
    },
    onSuccess: async (result) => {
      toast.success(text.placeholders.publicBuySuccess.replace('{count}', String(result.items.length)));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.publicMailboxes }),
        queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage })
      ]);
      const first = result.items[0];
      if (first) {
        setSelectedMailboxId(first.id);
        setMobileStep('messages');
      }
    },
    onError: (error: Error) => toast.error(publicSourceErrorMessage(error.message, text))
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
      await queryClient.invalidateQueries({ queryKey: queryKeys.publicMailboxes });
    },
    onError: (error: Error) => toast.error(publicSourceErrorMessage(error.message, text))
  });

  if (planes.data && !planes.data.public_enabled) {
    return <PlaneClosedNotice title={text.page['public-mailboxes']} description={text.placeholders.publicDesc} />;
  }

  const countValid = buyCount >= buyMin && buyCount <= maxPurchasable;
  const ttlValid = ttlHours >= ttlMin && ttlHours <= ttlMax;
  const userKeyReady = !needsUserKey || userConfigured;
  const siteKeyReady = !needsSiteKey || siteConfigured;
  const credentialReady = userKeyReady && siteKeyReady;
  const credentialHint = !userKeyReady
    ? text.placeholders.publicNeedMyCredential
    : !siteKeyReady
      ? text.placeholders.publicNeedSiteCredential
      : undefined;
  const buyDisabled =
    !selectedSource || !countValid || !ttlValid || !credentialReady || purchase.isPending;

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
            <span>{sources.length}</span>
          </div>
          {sources.length === 0 ? (
            <EmptyState variant="quiet" label={text.placeholders.publicPickSource} />
          ) : (
            <div className="grid gap-2">
              {sources.map((row) => (
                <button
                  key={row.source_id}
                  type="button"
                  className={`mailbox-row mailbox-row-select-only ${selectedSourceId === row.source_id ? 'mailbox-row-active' : ''}`}
                  onClick={() => {
                    setSelectedSourceId(row.source_id);
                    setCredentialChoice(row.credential_mode === 'user_only' ? 'user' : 'site');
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
          {selectedSource ? (
            <div className="grid gap-2">
              {selectedSource.credential_mode !== 'none' ? (
                <>
                  {selectedSource.credential_mode === 'site_or_user' ? (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant={credential === 'site' ? 'primary' : 'secondary'}
                        onClick={() => setCredentialChoice('site')}
                      >
                        {text.placeholders.publicUseSite}
                      </Button>
                      <Button
                        size="sm"
                        variant={credential === 'user' ? 'primary' : 'secondary'}
                        onClick={() => setCredentialChoice('user')}
                      >
                        {text.placeholders.publicUseMine}
                      </Button>
                    </div>
                  ) : null}
                  {needsUserKey ? (
                    <div className="grid gap-2">
                      <p className="text-sm text-[var(--muted)]">
                        {userConfigured
                          ? text.placeholders.publicCredentialConfigured
                          : text.placeholders.publicNeedMyCredential}
                      </p>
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
                        disabled={!userSecret.trim() || saveCredential.isPending}
                        loading={saveCredential.isPending}
                        onClick={() => saveCredential.mutate()}
                      >
                        {text.placeholders.publicSaveCredential}
                      </Button>
                    </div>
                  ) : null}
                </>
              ) : null}
              <label className="grid gap-1 text-sm">
                <span className="text-[var(--muted)]">{text.placeholders.buyCount}</span>
                <Input
                  controlSize="sm"
                  type="number"
                  min={Math.min(buyMin, Math.max(0, maxPurchasable))}
                  max={Math.max(0, maxPurchasable)}
                  value={String(buyCount)}
                  onChange={(event) => setBuyCount(clampBuyCount(Number(event.target.value), buyMin, maxPurchasable))}
                />
              </label>
              <label className="grid gap-1 text-sm">
                <span className="text-[var(--muted)]">{text.placeholders.publicTtlHours}</span>
                <Input
                  controlSize="sm"
                  type="number"
                  min={ttlMin}
                  max={ttlMax}
                  value={String(ttlHours)}
                  onChange={(event) => setTtlHours(clamp(Number(event.target.value), ttlMin, ttlMax))}
                />
              </label>
              <Button
                disabled={buyDisabled}
                loading={purchase.isPending}
                title={credentialHint}
                onClick={() => {
                  if (buyDisabled) return;
                  purchase.mutate();
                }}
              >
                {text.placeholders.buySubmit.replace('{count}', String(buyCount))}
              </Button>
              {credentialHint ? (
                <p className="text-xs text-[var(--muted)]">{credentialHint}</p>
              ) : null}
              <p className="text-xs text-[var(--muted)]">
                {text.placeholders.buyRange.replace('{max}', String(maxPurchasable))}
                {' · '}
                {text.placeholders.publicTtlRange
                  .replace('{min}', String(ttlMin))
                  .replace('{max}', String(ttlMax))}
              </p>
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
