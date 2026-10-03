import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { EmptyState } from '../components/shared';
import { Button, Input, PageHeader, Panel } from '../components/ui';
import { createFeedbackTicket, getFeedbackTicket, listFeedbackTickets, replyFeedbackTicket } from '../features/feedback/feedbackApi';
import type { FeedbackTicket } from '../features/feedback/types';
import { useMutationFeedback } from '../hooks/useMutationFeedback';
import { relativeTime } from '../lib/display';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import '../styles/automation.css';

export function feedbackErrorMessage(error: unknown, text: ReturnType<typeof useText>) {
  const message = error instanceof Error ? error.message : '';
  if (message === 'subject is required') return text.feedback.subjectRequired;
  if (message === 'body is required') return text.feedback.bodyRequired;
  if (message === 'subject too long') return text.feedback.subjectTooLong;
  if (message === 'body too long') return text.feedback.bodyTooLong;
  return message || text.feedback.submitFailed;
}

export function FeedbackPage() {
  const text = useText();
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [reply, setReply] = useState('');
  const tickets = useQuery({
    queryKey: queryKeys.feedback.tickets,
    queryFn: () => listFeedbackTickets({ page: 1, per_page: 50 }),
    retry: false
  });
  const detail = useQuery({
    queryKey: queryKeys.feedback.ticket(selectedId ?? 0),
    queryFn: () => getFeedbackTicket(selectedId!),
    enabled: selectedId != null,
    retry: false
  });
  const create = useMutationFeedback({
    mutationFn: createFeedbackTicket,
    successMessage: text.feedback.submitted,
    mapError: (error) => feedbackErrorMessage(error, text),
    invalidateQueries: [queryKeys.feedback.tickets],
    onSuccess: (ticket) => {
      setSubject('');
      setBody('');
      setSelectedId(ticket.id);
      setReply('');
    }
  });
  const sendReply = useMutationFeedback({
    mutationFn: ({ id, body: value }: { id: number; body: string }) => replyFeedbackTicket(id, { body: value }),
    successMessage: text.feedback.replied,
    mapError: (error) => feedbackErrorMessage(error, text),
    invalidateQueries: [queryKeys.feedback.tickets, queryKeys.feedback.ticket(selectedId ?? 0)],
    onSuccess: () => setReply('')
  });
  const list = tickets.data?.items ?? [];
  const thread = detail.data;

  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader title={text.page.feedback} description={text.placeholders.feedbackDesc} />
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const nextSubject = subject.trim();
            const nextBody = body.trim();
            if (!nextSubject || !nextBody || create.isPending) return;
            create.mutate({ subject: nextSubject, body: nextBody });
          }}
        >
          <label className="grid gap-1 text-sm">
            <span>{text.placeholders.feedbackSubject}</span>
            <Input
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
              placeholder={text.placeholders.feedbackSubject}
              maxLength={200}
            />
          </label>
          <label className="grid gap-1 text-sm">
            <span>{text.placeholders.feedbackBody}</span>
            <textarea
              className="ui-input ui-input-md min-h-24"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder={text.placeholders.feedbackBody}
              maxLength={5000}
            />
          </label>
          <Button type="submit" disabled={create.isPending || !subject.trim() || !body.trim()}>
            {text.placeholders.feedbackSubmit}
          </Button>
        </form>
      </Panel>

      <Panel className="automation-panel">
        <PageHeader title={text.feedback.myTickets} />
        {tickets.isLoading ? (
          <p className="text-sm text-[var(--muted)]">{text.common.loading}</p>
        ) : list.length === 0 ? (
          <EmptyState label={text.feedback.empty} />
        ) : (
          <ul className="grid gap-2">
            {list.map((ticket) => (
              <li key={ticket.id}>
                <button
                  type="button"
                  className={`w-full rounded-lg border px-3 py-2 text-left ${selectedId === ticket.id ? 'border-[var(--accent)]' : 'border-[var(--line)]'}`}
                  onClick={() => {
                    setSelectedId(ticket.id);
                    setReply('');
                  }}
                >
                  <div className="flex items-center justify-between gap-3">
                    <b>{ticket.subject}</b>
                    <span className={`status-pill ${ticket.status === 'open' ? 'status-ok' : 'status-bad'}`}>
                      {ticket.status === 'open' ? text.feedback.open : text.feedback.closed}
                    </span>
                  </div>
                  <small className="text-[var(--muted)]">
                    {ticket.status === 'open' && ticket.last_author_role === 'user' ? `${text.feedback.waitingAdmin} · ` : null}
                    {ticket.status === 'open' && ticket.last_author_role === 'admin' ? `${text.feedback.waitingUser} · ` : null}
                    {relativeTime(ticket.last_message_at || ticket.created_at)}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {selectedId != null && (
        <Panel className="automation-panel">
          <PageHeader title={thread?.subject || text.feedback.threadTitle} />
          {detail.isLoading ? (
            <p className="text-sm text-[var(--muted)]">{text.common.loading}</p>
          ) : thread ? (
            <FeedbackThread
              ticket={thread}
              youLabel={text.feedback.you}
              adminLabel={text.feedback.admin}
            />
          ) : (
            <EmptyState label={text.feedback.empty} />
          )}
          {thread?.status === 'open' ? (
            <form
              className="mt-4 grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                const next = reply.trim();
                if (!next || sendReply.isPending) return;
                sendReply.mutate({ id: thread.id, body: next });
              }}
            >
              <label className="grid gap-1 text-sm">
                <span>{text.feedback.reply}</span>
                <textarea
                  className="ui-input ui-input-md min-h-20"
                  value={reply}
                  onChange={(event) => setReply(event.target.value)}
                  placeholder={text.feedback.replyPlaceholder}
                  maxLength={5000}
                />
              </label>
              <Button type="submit" disabled={sendReply.isPending || !reply.trim()}>
                {text.feedback.sendReply}
              </Button>
            </form>
          ) : thread?.status === 'closed' ? (
            <p className="mt-4 text-sm text-[var(--muted)]">{text.feedback.closedHint}</p>
          ) : null}
        </Panel>
      )}
    </div>
  );
}

function FeedbackThread({
  ticket,
  youLabel,
  adminLabel
}: {
  ticket: FeedbackTicket;
  youLabel: string;
  adminLabel: string;
}) {
  return (
    <ol className="grid gap-3">
      {(ticket.messages ?? []).map((message) => (
        <li key={message.id} className="rounded-lg border border-[var(--line)] px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-3 text-xs text-[var(--muted)]">
            <span>{message.author_role === 'admin' ? adminLabel : youLabel}</span>
            <span>{relativeTime(message.created_at)}</span>
          </div>
          <p className="whitespace-pre-wrap text-sm">{message.body}</p>
        </li>
      ))}
    </ol>
  );
}
