import { useEffect, useState } from 'react';
import { ArrowLeft, Copy, Download, MailOpen, Paperclip } from 'lucide-react';
import type { AttachmentMetadata, MessageDetail } from '../api';
import { copy } from '../lib/clipboard';
import { extractCode } from '../lib/display';
import { VerificationCodeCopyButton } from '../lib/VerificationCodeCopyButton';
import { buildEmailSrcDoc } from '../lib/emailHtml';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { EmptyState, IconButton, SenderBrandAvatar } from '../components/shared';

export function MessageDrawer({
  message,
  loading,
  error,
  onBack,
  onRetry
}: {
  message?: MessageDetail;
  loading: boolean;
  error?: unknown;
  onBack?: () => void;
  onRetry?: () => void;
}) {
  const text = useText();
  const language = useAppStore((s) => s.language);
  const [bodyMode, setBodyMode] = useState<'html' | 'text'>('html');

  useEffect(() => {
    setBodyMode('html');
  }, [message?.id]);

  if (loading) return <MessageDetailSkeleton label={text.common.loading} />;
  if (error) return <MessageDetailError label={readErrorMessage(error)} actionLabel={text.common.retry} onRetry={onRetry} />;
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
  const plainCopySource = (message.text_content || '').trim();
  const fromLine = message.from_name && message.from_address && message.from_name !== message.from_address
    ? `${message.from_name} <${message.from_address}>`
    : (message.from_name || message.from_address || 'unknown');

  return (
    <aside className="panel mail-detail-panel">
      {onBack && (
        <button className="btn-ghost inbox-mobile-back" type="button" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          {text.inbox.backToMessages}
        </button>
      )}
      <div className="panel-header">
        <div className="mail-detail-title-row min-w-0 flex-1">
          <SenderBrandAvatar fromAddress={message.from_address} fromName={message.from_name} size="lg" className="mail-detail-avatar" />
          <div className="min-w-0 flex-1">
            <h2 className="mail-detail-subject truncate" title={message.subject || text.common.noSubject}>
              {message.subject || text.common.noSubject}
            </h2>
            <p className="truncate" title={fromLine}>{fromLine}</p>
          </div>
        </div>
        <div className="mail-detail-header-actions">
          {plainCopySource ? (
            <IconButton
              title={language === 'zh-CN' ? '复制正文' : 'Copy text'}
              onClick={(event) => {
                void copy(plainCopySource, { event, toastMessage: text.common.copied });
              }}
            >
              <Copy size={15} aria-hidden="true" />
            </IconButton>
          ) : null}
          <span className="message-download-row inline-flex items-center">
            <a
              className="btn-secondary btn-sm mail-detail-eml-btn"
              href={`/api/email/${message.id}/raw`}
              target="_blank"
              rel="noreferrer"
              title={text.inbox.downloadEml}
            >
              <Download size={13} aria-hidden="true" />
              {text.inbox.downloadEml}
            </a>
          </span>
        </div>
      </div>

      <div className="mail-detail-meta-bar">
        <div className="mail-detail-meta-row">
          <span className="mail-detail-meta-chip truncate" title={message.recipient}>
            <span className="truncate">{text.shared.to}: {message.recipient}</span>
          </span>
          <span className="mail-detail-meta-badges">
            {hasHtml && hasText ? (
              <span className="mail-mode-switch" role="group" aria-label={language === 'zh-CN' ? '正文视图' : 'Body view'}>
                <button
                  type="button"
                  className={showHtml ? 'is-active' : ''}
                  onClick={() => setBodyMode('html')}
                >
                  HTML
                </button>
                <button
                  type="button"
                  className={!showHtml ? 'is-active' : ''}
                  onClick={() => setBodyMode('text')}
                >
                  {language === 'zh-CN' ? '纯文本' : 'Text'}
                </button>
              </span>
            ) : null}
            <time className="mail-detail-meta-time">{new Date(message.created_at).toLocaleString(language)}</time>
          </span>
        </div>
        {code ? (
          <div className="mail-detail-code-banner">
            <span className="mail-detail-code-label">{language === 'zh-CN' ? '识别验证码' : 'Verification code'}</span>
            <VerificationCodeCopyButton code={code} />
          </div>
        ) : null}
      </div>

      {message.attachments && message.attachments.length > 0 && <MessageAttachmentList attachments={message.attachments} />}

      <div className="mail-detail-body-wrap">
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
          <EmptyState variant="fill" label={text.inbox.empty} />
        )}
      </div>
    </aside>
  );
}

function MessageDetailSkeleton({ label }: { label: string }) {
  return (
    <aside className="panel mail-detail-panel min-h-96" aria-busy="true">
      <span className="sr-only" role="status" aria-live="polite">{label}</span>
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
          <span className="mail-skeleton-line mail-detail-skeleton-body-line" />
          <span className="mail-skeleton-line mail-detail-skeleton-body-line mail-detail-skeleton-body-line-short" />
        </div>
      </div>
    </aside>
  );
}

function MessageDetailError({ label, actionLabel, onRetry }: { label: string; actionLabel: string; onRetry?: () => void }) {
  return (
    <aside className="panel mail-detail-panel mail-detail-empty">
      <div className="grid gap-3 place-items-center text-center">
        <EmptyState label={label} />
        {onRetry && (
          <button className="btn-secondary btn-sm" type="button" onClick={onRetry}>
            {actionLabel}
          </button>
        )}
      </div>
    </aside>
  );
}

function readErrorMessage(error: unknown) {
  return error instanceof Error && error.message ? error.message : 'Request failed';
}

function MessageAttachmentList({ attachments }: { attachments: AttachmentMetadata[] }) {
  const text = useText();
  return (
    <div className="attachment-list mb-3" aria-label={text.shared.attachments}>
      {attachments.map((attachment) => {
        const href = attachment.download_url || (attachment.downloadable ? `/api/email/${attachment.message_id}/attachments/${attachment.id}` : '');
        return (
          <div className="attachment-row" key={attachment.id}>
            <span className="attachment-name">
              <Paperclip size={14} />
              {href ? (
                <a href={href} target="_blank" rel="noreferrer">
                  {attachment.filename || `${text.shared.attachment} ${attachment.sequence}`}
                </a>
              ) : (
                <span>{attachment.filename || `${text.shared.attachment} ${attachment.sequence}`}</span>
              )}
            </span>
            <span className="text-xs text-[var(--muted)]">
              {formatBytes(attachment.size_bytes)}
              {href ? ` · ${text.shared.downloadable}` : ` · ${text.shared.metadataOnly}`}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let next = value;
  let unit = 0;
  while (next >= 1024 && unit < units.length - 1) {
    next /= 1024;
    unit += 1;
  }
  return `${next >= 10 || unit === 0 ? next.toFixed(0) : next.toFixed(1)} ${units[unit]}`;
}
