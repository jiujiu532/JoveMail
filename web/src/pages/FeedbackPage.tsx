import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, MessageSquare, MessageSquarePlus, MessagesSquare, RefreshCw, SearchX, Send } from 'lucide-react';
import {
  DEFAULT_STANDARD_PAGE_SIZE,
  EmptyState,
  IconButton,
  LoadingState,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown
} from '../components/shared';
import { Button, Input, PageHeader, Panel } from '../components/ui';
import { createFeedbackTicket, getFeedbackTicket, listFeedbackTickets, replyFeedbackTicket } from '../features/feedback/feedbackApi';
import type { FeedbackTicket } from '../features/feedback/types';
import { useMutationFeedback } from '../hooks/useMutationFeedback';
import { useHashSearchState, useTableUrlState } from '../hooks/useTableUrlState';
import { relativeTime } from '../lib/display';
import { queryKeys } from '../lib/queryKeys';
import { normalizePathname } from '../lib/routeCatalog';
import { useText } from '../locales';
import '../styles/automation.css';

type TicketFilter = 'all' | 'open' | 'closed';

const TICKET_FILTER_OPTIONS = ['all', 'open', 'closed'] as const;
const DEFAULT_TICKET_FILTERS: { status: TicketFilter } = { status: 'all' };

function positiveNumber(value: string | null) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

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
  const [composerOpen, setComposerOpen] = useState(false);
  const { params, setParams } = useHashSearchState();
  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    filters,
    setFilter,
    clampPage,
  } = useTableUrlState<{ status: TicketFilter }>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultFilters: DEFAULT_TICKET_FILTERS,
    filterOptions: { status: TICKET_FILTER_OPTIONS },
  });
  const statusFilter: TicketFilter = filters.status;
  const selectedId = positiveNumber(params.get('ticket'));
  const [draft, setDraft] = useState<{ id: number; body: string } | null>(null);
  const reply = draft && draft.id === selectedId ? draft.body : '';

  function filterTickets(next: TicketFilter) {
    setFilter('status', next);
    setParams((search) => {
      search.delete('ticket');
    });
  }

  const tickets = useQuery({
    queryKey: [...queryKeys.feedback.tickets, statusFilter, page, pageSize],
    queryFn: ({ signal }) => listFeedbackTickets({ page, per_page: pageSize, status: statusFilter }, { signal }),
    retry: false
  });
  const detail = useQuery({
    queryKey: queryKeys.feedback.ticket(selectedId ?? 0),
    queryFn: ({ signal }) => getFeedbackTicket(selectedId!, { signal }),
    enabled: selectedId != null,
    retry: false
  });

  useEffect(() => {
    if (tickets.isSuccess && tickets.data) {
      clampPage(tickets.data.total_pages || 1);
    }
  }, [clampPage, tickets.data, tickets.isSuccess]);

  const create = useMutationFeedback({
    mutationFn: createFeedbackTicket,
    successMessage: text.feedback.submitted,
    mapError: (error) => feedbackErrorMessage(error, text),
    invalidateQueries: [queryKeys.feedback.tickets],
    onSuccess: (ticket) => {
      setSubject('');
      setBody('');
      setComposerOpen(false);
      if (normalizePathname(window.location.pathname) !== '/app/feedback') {
        return;
      }
      setParams((search) => {
        search.delete('status');
        search.delete('page');
        search.set('ticket', String(ticket.id));
      });
    }
  });
  const sendReply = useMutationFeedback({
    mutationFn: ({ id, body: value }: { id: number; body: string }) => replyFeedbackTicket(id, { body: value }),
    successMessage: text.feedback.replied,
    mapError: (error) => feedbackErrorMessage(error, text),
    invalidateQueries: [queryKeys.feedback.tickets, queryKeys.feedback.ticket(selectedId ?? 0)],
    onSuccess: (_, sent) => setDraft(current => current?.id === sent.id && current.body.trim() === sent.body ? null : current)
  });

  const list = tickets.data?.items ?? [];
  // 切回「全部」等待响应期间不因上一筛选的 0 条占位数据误闪新建工单表单
  const showComposer =
    composerOpen ||
    (tickets.isSuccess && !tickets.isPlaceholderData && statusFilter === 'all' && tickets.data.total === 0);
  const thread = detail.isError ? undefined : detail.data;

  return (
    <div className="automation-page">
      <PageHeader
        title={text.page.feedback}
        hint={text.placeholders.feedbackDesc}
        actions={(
          <Button
            variant={showComposer ? 'secondary' : 'primary'}
            size="sm"
            leadingIcon={<MessageSquarePlus size={14} />}
            onClick={() => setComposerOpen((current) => !current)}
          >
            {text.feedback.newTicket}
          </Button>
        )}
      />

      {/* 仅在展开工单表单或空态引导时渲染，避免关闭状态出现空面板占位 */}
      {showComposer ? (
        <Panel className="automation-panel">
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
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-[var(--foreground)]">
                {text.feedback.newTicket}
              </h3>
            </div>
            <label className="grid gap-1 text-sm">
              <span className="text-xs font-medium text-[var(--muted)]">{text.placeholders.feedbackSubject}</span>
              <Input
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                placeholder={text.placeholders.feedbackSubject}
                maxLength={200}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span className="flex items-center justify-between text-xs font-medium text-[var(--muted)]">
                <span>{text.placeholders.feedbackBody}</span>
                <span className="tabular-nums">
                  {text.feedback.charCount.replace('{used}', String(body.length)).replace('{max}', '5000')}
                </span>
              </span>
              <textarea
                className="ui-input ui-input-md min-h-24"
                value={body}
                onChange={(event) => setBody(event.target.value)}
                placeholder={text.placeholders.feedbackBody}
                maxLength={5000}
              />
            </label>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {list.length > 0 ? (
                <Button variant="ghost" size="sm" type="button" onClick={() => setComposerOpen(false)}>
                  {text.common.cancel}
                </Button>
              ) : null}
              <Button
                type="submit"
                size="sm"
                loading={create.isPending}
                disabled={create.isPending || !subject.trim() || !body.trim()}
              >
                {text.placeholders.feedbackSubmit}
              </Button>
            </div>
          </form>
        </Panel>
      ) : null}

      <div className="feedback-workspace" data-mobile-view={selectedId != null ? 'detail' : 'list'}>
        <Panel className="automation-panel feedback-list-panel">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--foreground)]">{text.feedback.myTickets}</h2>
            {/* 状态筛选下拉与刷新按钮收口到工单列表工具栏 */}
            <div className="flex items-center gap-2">
              <SelectDropdown
                size="sm"
                className={`console-toolbar-select${statusFilter !== 'all' ? ' is-active' : ''}`}
                value={statusFilter}
                ariaLabel={text.feedback.myTickets}
                options={[
                  { value: 'all', label: text.feedback.filterAll },
                  { value: 'open', label: text.feedback.open },
                  { value: 'closed', label: text.feedback.closed }
                ]}
                onChange={(next) => filterTickets(next as TicketFilter)}
              />
              <IconButton
                title={text.common.refresh}
                onClick={() => {
                  void tickets.refetch();
                  if (selectedId != null) void detail.refetch();
                }}
                disabled={tickets.isFetching}
                className={tickets.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={15} />
              </IconButton>
            </div>
          </div>

          {tickets.isLoading ? (
            <LoadingState label={text.common.loading} />
          ) : tickets.isError ? (
            <EmptyState
              variant="box"
              tone="error"
              label={tickets.error.message}
              action={<Button type="button" size="sm" onClick={() => tickets.refetch()}>{text.common.retry}</Button>}
            />
          ) : list.length === 0 ? (
            statusFilter !== 'all' ? (
              <EmptyState
                variant="box"
                compact
                tone="neutral"
                icon={<SearchX size={18} strokeWidth={1.65} />}
                label={text.feedback.empty}
                action={(
                  <Button type="button" size="sm" variant="secondary" onClick={() => filterTickets('all')}>
                    {text.feedback.filterAll}
                  </Button>
                )}
              />
            ) : (
              <EmptyState
                variant="box"
                compact
                icon={<MessageSquare size={18} strokeWidth={1.65} />}
                label={text.feedback.empty}
              />
            )
          ) : (
            <ul className="feedback-ticket-list">
              {list.map((ticket) => (
                <li key={ticket.id}>
                  <button
                    type="button"
                    className={`feedback-ticket-btn ${selectedId === ticket.id ? 'is-active' : ''}`}
                    onClick={() => setParams(search => search.set('ticket', String(ticket.id)))}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <b className="min-w-0 flex-1 truncate text-sm font-semibold">{ticket.subject}</b>
                      <span className={`status-pill shrink-0 ${ticket.status === 'open' ? 'status-ok' : 'status-bad'}`}>
                        {ticket.status === 'open' ? text.feedback.open : text.feedback.closed}
                      </span>
                    </div>
                    <small className="text-xs text-[var(--muted)]">
                      {text.feedback.ticketId.replace('{id}', String(ticket.id))}
                      {' · '}
                      {ticket.status === 'open' && ticket.last_author_role === 'user' ? `${text.feedback.waitingAdmin} · ` : null}
                      {ticket.status === 'open' && ticket.last_author_role === 'admin' ? `${text.feedback.waitingUser} · ` : null}
                      {relativeTime(ticket.last_message_at || ticket.created_at)}
                    </small>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {tickets.data && (
            <PaginationControls
              page={tickets.data.page}
              totalPages={tickets.data.total_pages}
              totalItems={tickets.data.total}
              totalLabel={statusFilter === 'all' ? text.feedback.filterAll : text.feedback[statusFilter]}
              disabled={tickets.isError}
              rowsPerPage={pageSize}
              rowsPerPageOptions={STANDARD_PAGE_SIZE_OPTIONS}
              onRowsPerPageChange={(nextSize) => {
                setPageSize(nextSize);
                setParams((search) => search.delete('ticket'));
              }}
              onPageChange={(next) => {
                setPage(next);
                setParams((search) => search.delete('ticket'));
              }}
            />
          )}
        </Panel>

        <Panel className="automation-panel feedback-detail-panel">
          {selectedId == null ? (
            <EmptyState
              variant="fill"
              tone="neutral"
              icon={<MessagesSquare size={18} strokeWidth={1.65} />}
              label={text.feedback.pickTicket}
            />
          ) : (
            <>
              <button
                type="button"
                className="btn-ghost feedback-mobile-back"
                onClick={() => setParams(search => search.delete('ticket'))}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                {text.feedback.backToTickets}
              </button>
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--border)] pb-3">
                <div className="min-w-0">
                  <h2 className="truncate text-base font-semibold text-[var(--foreground)]">
                    {thread?.subject || text.feedback.threadTitle}
                  </h2>
                  <p className="mt-0.5 text-xs text-[var(--muted)]">
                    {text.feedback.ticketId.replace('{id}', String(selectedId))}
                    {thread?.messages ? ` · ${text.feedback.messageCount.replace('{count}', String(thread.messages.length))}` : ''}
                  </p>
                </div>
                {thread ? (
                  <span className={`status-pill ${thread.status === 'open' ? 'status-ok' : 'status-bad'}`}>
                    {thread.status === 'open' ? text.feedback.open : text.feedback.closed}
                  </span>
                ) : null}
              </div>

              {detail.isLoading ? (
                <LoadingState label={text.common.loading} />
              ) : detail.isError ? (
                <EmptyState variant="quiet" tone="error" label={detail.error.message} />
              ) : thread ? (
                <FeedbackThread
                  ticket={thread}
                  youLabel={text.feedback.you}
                  adminLabel={text.feedback.admin}
                />
              ) : (
                <EmptyState
                  variant="quiet"
                  tone="neutral"
                  icon={<MessageSquare size={14} strokeWidth={1.65} />}
                  label={text.feedback.empty}
                />
              )}

              {thread?.status === 'open' ? (
                <form
                  className="grid gap-2.5 border-t border-[var(--border)] pt-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const next = reply.trim();
                    if (!next || sendReply.isPending) return;
                    sendReply.mutate({ id: thread.id, body: next });
                  }}
                >
                  <label className="grid gap-1 text-sm">
                    <span className="flex items-center justify-between text-xs font-medium text-[var(--muted)]">
                      <span>{text.feedback.reply}</span>
                      <span className="tabular-nums">
                        {text.feedback.charCount.replace('{used}', String(reply.length)).replace('{max}', '5000')}
                      </span>
                    </span>
                    <textarea
                      className="ui-input ui-input-md min-h-20"
                      value={reply}
                      onChange={(event) => setDraft({ id: thread.id, body: event.target.value })}
                      placeholder={text.feedback.replyPlaceholder}
                      maxLength={5000}
                    />
                  </label>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      leadingIcon={<Send size={14} />}
                      loading={sendReply.isPending}
                      disabled={sendReply.isPending || !reply.trim()}
                    >
                      {text.feedback.sendReply}
                    </Button>
                  </div>
                </form>
              ) : thread?.status === 'closed' ? (
                <p className="border-t border-[var(--border)] pt-3 text-xs text-[var(--muted)]">
                  {text.feedback.closedHint}
                </p>
              ) : null}
            </>
          )}
        </Panel>
      </div>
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
    <ol className="feedback-thread-list">
      {(ticket.messages ?? []).map((message) => {
        const isAdmin = message.author_role === 'admin';
        return (
          <li key={message.id} className={`feedback-bubble ${isAdmin ? 'feedback-bubble-admin' : ''}`}>
            <div className="feedback-bubble-meta">
              <span className="feedback-bubble-author">{isAdmin ? adminLabel : youLabel}</span>
              <span>{relativeTime(message.created_at)}</span>
            </div>
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-[var(--foreground)]">{message.body}</p>
          </li>
        );
      })}
    </ol>
  );
}
