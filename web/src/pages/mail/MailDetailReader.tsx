import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, ClipboardCopy, Download, MailOpen, Paperclip, Trash2 } from 'lucide-react';
import { EmptyState, IconButton, SenderBrandAvatar } from '../../components/shared';
import { copy } from '../../lib/clipboard';
import { buildEmailSrcDoc } from '../../lib/emailHtml';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { VerificationCodeCopyButton } from '../../lib/VerificationCodeCopyButton';

export type MailDetailAttachment = {
  id: string;
  name: string;
  sizeBytes?: number;
  href?: string;
};

export type MailDetailReaderProps = {
  id: string;
  subject?: string;
  fromName?: string;
  fromAddress?: string;
  recipient?: string;
  timestamp?: string;
  htmlContent?: string;
  textContent?: string;
  code?: string;
  extractions?: ReactNode;
  /** 仅在非收件箱等需要区分的场景展示轻量文件夹标签，避免重复协议徽章 */
  folderBadge?: { label: string; tone: 'inbox' | 'junk' | 'muted' } | null;
  downloadEmlHref?: string;
  attachments?: MailDetailAttachment[];
  attachmentsLoading?: boolean;
  attachmentsZipHref?: string;
  hasAttachmentsFallbackLabel?: string;
  onDelete?: () => void;
  deleteTitle?: string;
  deleteDisabled?: boolean;
  onBack?: () => void;
  backLabel?: string;
  emptyBodyLabel?: string;
  extraEmpty?: ReactNode;
};

function formatBytes(value?: number) {
  if (!value || !Number.isFinite(value) || value <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let next = value;
  let unit = 0;
  while (next >= 1024 && unit < units.length - 1) {
    next /= 1024;
    unit += 1;
  }
  return `${next >= 10 || unit === 0 ? next.toFixed(0) : next.toFixed(1)} ${units[unit]}`;
}

function formatStamp(iso: string | undefined, language: string) {
  if (!iso) return '';
  const stamp = new Date(iso);
  if (Number.isNaN(stamp.getTime())) return iso;
  return stamp.toLocaleString(language);
}

/**
 * 域名邮箱和高级邮箱共用的邮件详情阅读器，
 * 保证头栏操作组、收件元信息、HTML/纯文本切换、验证码条、附件栏与正文版心完全一致。
 */
export function MailDetailReader({
  id,
  subject,
  fromName,
  fromAddress,
  recipient,
  timestamp,
  htmlContent,
  textContent,
  code,
  extractions,
  folderBadge,
  downloadEmlHref,
  attachments,
  attachmentsLoading,
  attachmentsZipHref,
  hasAttachmentsFallbackLabel,
  onDelete,
  deleteTitle,
  deleteDisabled,
  onBack,
  backLabel,
  emptyBodyLabel
}: MailDetailReaderProps) {
  const text = useText();
  const language = useAppStore((s) => s.language);
  const isZh = language === 'zh-CN';
  const [bodyMode, setBodyMode] = useState<'html' | 'text'>('html');

  useEffect(() => {
    setBodyMode('html');
  }, [id]);

  const resolvedSubject = subject?.trim() || text.common.noSubject;
  const fromLine =
    fromName && fromAddress && fromName !== fromAddress
      ? `${fromName} <${fromAddress}>`
      : (fromName || fromAddress || 'unknown');
  const hasHtml = Boolean(htmlContent?.trim());
  const hasText = Boolean(textContent?.trim());
  const showHtml = hasHtml && (bodyMode === 'html' || !hasText);
  const copySource = (textContent || '').trim();
  const formattedTime = formatStamp(timestamp, language);
  const showAttachmentsBar = Boolean(
    attachmentsLoading ||
    (attachments && attachments.length > 0) ||
    hasAttachmentsFallbackLabel
  );

  return (
    <>
      {onBack ? (
        <button className="btn-ghost inbox-mobile-back" type="button" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          {backLabel || text.inbox.backToMessages}
        </button>
      ) : null}

      <div className="panel-header">
        <div className="mail-detail-title-row min-w-0 flex-1">
          <SenderBrandAvatar
            fromAddress={fromAddress}
            fromName={fromName}
            size="lg"
            className="mail-detail-avatar"
          />
          <div className="min-w-0 flex-1">
            <h2 className="mail-detail-subject truncate" title={resolvedSubject}>
              {resolvedSubject}
            </h2>
            <p className="truncate" title={fromLine}>
              {fromLine}
            </p>
          </div>
        </div>

        <div className="mail-detail-header-actions">
          {copySource ? (
            <IconButton
              title={isZh ? '复制邮件正文' : 'Copy message text'}
              onClick={(event) => {
                void copy(copySource, { event, toastMessage: text.common.copied });
              }}
            >
              <ClipboardCopy size={15} aria-hidden="true" />
            </IconButton>
          ) : null}
          {downloadEmlHref ? (
            <span className="message-download-row inline-flex items-center">
              <a
                className="icon-btn"
                href={downloadEmlHref}
                target="_blank"
                rel="noreferrer"
                title={text.inbox.downloadEml}
                aria-label={text.inbox.downloadEml}
              >
                <Download size={15} aria-hidden="true" />
                <span className="sr-only">{text.inbox.downloadEml}</span>
              </a>
            </span>
          ) : null}
          {onDelete ? (
            <IconButton
              title={deleteTitle || text.common.delete}
              disabled={deleteDisabled}
              onClick={onDelete}
            >
              <Trash2 size={15} aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
      </div>

      <div className="mail-detail-meta-bar">
        <div className="mail-detail-meta-row">
          <span className="mail-detail-meta-chip truncate" title={recipient}>
            <span className="truncate">
              {text.shared.to}: {recipient || '—'}
            </span>
          </span>
          <span className="mail-detail-meta-badges">
            {hasHtml && hasText ? (
              <span className="mail-mode-switch" role="group" aria-label={isZh ? '正文视图' : 'Body view'}>
                <button
                  type="button"
                  className={showHtml ? 'is-active' : ''}
                  onClick={() => setBodyMode('html')}
                >
                  {text.placeholders.viewHtml}
                </button>
                <button
                  type="button"
                  className={!showHtml ? 'is-active' : ''}
                  onClick={() => setBodyMode('text')}
                >
                  {text.placeholders.viewText}
                </button>
              </span>
            ) : null}
            {folderBadge ? (
              <span className={`remote-folder-pill is-${folderBadge.tone}`}>{folderBadge.label}</span>
            ) : null}
            {formattedTime ? <time className="mail-detail-meta-time">{formattedTime}</time> : null}
          </span>
        </div>

        {code ? (
          <div className="mail-detail-code-banner">
            <span className="mail-detail-code-label">
              {isZh ? '识别验证码' : 'Verification code'}
            </span>
            <VerificationCodeCopyButton code={code} />
          </div>
        ) : null}
        {extractions}
      </div>

      {showAttachmentsBar ? (
        <div className="mail-detail-attachments" aria-label={text.shared.attachments}>
          {attachmentsLoading ? (
            <span className="text-xs text-[var(--muted)]">{text.common.loading}</span>
          ) : attachments && attachments.length > 0 ? (
            <>
              {attachments.map((att) => {
                const sizeText = formatBytes(att.sizeBytes);
                return att.href ? (
                  <a
                    key={att.id}
                    className="mail-attachment-chip"
                    href={att.href}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Paperclip size={13} aria-hidden="true" />
                    <span className="truncate">{att.name}</span>
                    {sizeText ? <span className="mail-attachment-size">{sizeText}</span> : null}
                  </a>
                ) : (
                  <span key={att.id} className="mail-attachment-chip is-static">
                    <Paperclip size={13} aria-hidden="true" />
                    <span className="truncate">{att.name}</span>
                    {sizeText ? <span className="mail-attachment-size">{sizeText}</span> : null}
                  </span>
                );
              })}
              {attachmentsZipHref && attachments.length > 1 ? (
                <a
                  className="mail-attachment-chip is-zip"
                  href={attachmentsZipHref}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Download size={13} aria-hidden="true" />
                  <span>{isZh ? '全部下载' : 'Download all'}</span>
                </a>
              ) : null}
            </>
          ) : hasAttachmentsFallbackLabel ? (
            <span className="mail-attachment-chip is-static">
              <Paperclip size={13} aria-hidden="true" />
              <span>{hasAttachmentsFallbackLabel}</span>
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="mail-detail-body-wrap">
        {showHtml ? (
          <iframe
            className="message-frame"
            title={`${text.inbox.messages}: ${resolvedSubject}`}
            aria-label={`${text.inbox.messages}: ${resolvedSubject}`}
            sandbox="allow-downloads"
            referrerPolicy="no-referrer"
            srcDoc={buildEmailSrcDoc(htmlContent || '')}
          />
        ) : hasText ? (
          <div className="message-rendered-text">{textContent}</div>
        ) : (
          <EmptyState variant="fill" label={emptyBodyLabel || text.inbox.empty} />
        )}
      </div>
    </>
  );
}

/** 共享空态右栏 */
export function MailDetailEmptyStage({ title }: { title: string }) {
  return (
    <div className="mail-empty-stage" role="status">
      <span className="mail-empty-stage-icon" aria-hidden="true">
        <MailOpen size={20} strokeWidth={1.75} />
      </span>
      <p className="mail-empty-stage-title">{title}</p>
    </div>
  );
}
