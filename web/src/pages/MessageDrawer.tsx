import type { MessageDetail } from '../api';
import { extractCode } from '../lib/display';
import { useText } from '../locales';
import { EmptyState } from '../components/shared';
import { MessageExtractions } from './ExtractorRulesPage';
import { MailDetailEmptyStage, MailDetailReader } from './mail/MailDetailReader';

export function MessageDrawer({
  message,
  loading,
  error,
  onBack,
  onRetry,
  onDelete,
  deleting
}: {
  message?: MessageDetail;
  loading: boolean;
  error?: unknown;
  onBack?: () => void;
  onRetry?: () => void;
  onDelete?: (id: string) => void;
  deleting?: boolean;
}) {
  const text = useText();

  if (loading) return <MessageDetailSkeleton label={text.common.loading} />;
  if (error) return <MessageDetailError label={readErrorMessage(error)} actionLabel={text.common.retry} onRetry={onRetry} />;
  if (!message) {
    return (
      <aside className="panel mail-detail-panel mail-detail-empty">
        <MailDetailEmptyStage title={text.inbox.selectMessage} />
      </aside>
    );
  }

  const code = extractCode(message);
  const attachments = (message.attachments || []).map((att) => ({
    id: att.id,
    name: att.filename || `${text.shared.attachment} ${att.sequence}`,
    sizeBytes: att.size_bytes,
    href: att.download_url || (att.downloadable ? `/api/email/${att.message_id}/attachments/${att.id}` : '')
  }));

  return (
    <aside className="panel mail-detail-panel">
      <MailDetailReader
        id={message.id}
        subject={message.subject}
        fromName={message.from_name}
        fromAddress={message.from_address}
        recipient={message.recipient}
        timestamp={message.created_at}
        htmlContent={message.html_content}
        textContent={message.text_content}
        code={code}
        extractions={<MessageExtractions messageId={message.id} />}
        downloadEmlHref={`/api/email/${message.id}/raw`}
        attachments={attachments}
        onDelete={onDelete ? () => onDelete(message.id) : undefined}
        deleteTitle={text.common.delete}
        deleteDisabled={deleting}
        onBack={onBack}
        backLabel={text.inbox.backToMessages}
      />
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
