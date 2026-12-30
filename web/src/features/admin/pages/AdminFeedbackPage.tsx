import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  CheckCircle2,
  Loader2,
  MessageSquare,
  SearchX,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  ConfirmModal,
  DEFAULT_STANDARD_PAGE_SIZE,
  DataTable,
  DataTableViewOptions,
  DataWorkbenchToolbar,
  DateTimeRangePicker,
  DialogShell,
  IconButton,
  InfoTip,
  PaginationControls,
  STANDARD_PAGE_SIZE_OPTIONS,
  SelectDropdown,
} from '../../../components/shared';
import type {
  DataTableColumn,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../../../components/shared';
import { Button } from '../../../components/ui';
import {
  closeAdminFeedbackTicket,
  getAdminFeedbackTicket,
  listAdminFeedbackTickets,
  replyAdminFeedbackTicket,
} from '../../feedback/feedbackApi';
import type { AdminFeedbackTicket } from '../../feedback/types';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { useTableViewPreferences } from '../../../hooks/useTableViewPreferences';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/data-workspace.css';

const ADMIN_FEEDBACK_STATUS_OPTIONS = ['all', 'open', 'closed'] as const;
const ADMIN_FEEDBACK_WAITING_OPTIONS = ['all', 'admin', 'user'] as const;
const ADMIN_FEEDBACK_SORT_KEYS = ['last_message_at', 'created_at', 'status', 'id'] as const;

type AdminFeedbackSortKey = (typeof ADMIN_FEEDBACK_SORT_KEYS)[number];

type AdminFeedbackFilters = {
  status: (typeof ADMIN_FEEDBACK_STATUS_OPTIONS)[number];
  waiting: (typeof ADMIN_FEEDBACK_WAITING_OPTIONS)[number];
};

const DEFAULT_ADMIN_FEEDBACK_FILTERS: AdminFeedbackFilters = {
  status: 'all',
  waiting: 'all',
};

const SORT_KEY_TO_COLUMN_KEY: Record<AdminFeedbackSortKey, string> = {
  last_message_at: 'updated',
  created_at: 'created',
  status: 'status',
  id: 'subject',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, AdminFeedbackSortKey> = {
  updated: 'last_message_at',
  created: 'created_at',
  status: 'status',
};

function defaultFeedbackSortDirection(sortKey: AdminFeedbackSortKey): 'asc' | 'desc' {
  if (sortKey === 'status') return 'asc';
  return 'desc';
}

export function AdminFeedbackPage() {
  const text = useText();
  return (
    <AdminPageFrame title={text.page['admin-feedback']}>
      <AdminFeedbackPanel />
    </AdminPageFrame>
  );
}

function AdminFeedbackPanel() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const sessionUser = useSessionUser();
  const accountScope = sessionUser?.id != null ? `u${sessionUser.id}` : 'anon';

  const [detailId, setDetailId] = useState<number | null>(null);
  const [closeTarget, setCloseTarget] = useState<AdminFeedbackTicket | null>(null);
  const [resetVersion, setResetVersion] = useState(0);

  const urlState = useTableUrlState<AdminFeedbackFilters>({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultSearch: '',
    searchParam: 'q',
    defaultFilters: DEFAULT_ADMIN_FEEDBACK_FILTERS,
    filterOptions: {
      status: ADMIN_FEEDBACK_STATUS_OPTIONS,
      waiting: ADMIN_FEEDBACK_WAITING_OPTIONS,
    },
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'last_message_at',
    defaultDirection: 'desc',
    sortOptions: ADMIN_FEEDBACK_SORT_KEYS,
  });

  const { page, pageSize, search, filters } = urlState;
  const sortKey: AdminFeedbackSortKey = ADMIN_FEEDBACK_SORT_KEYS.includes(
    urlState.sort as AdminFeedbackSortKey
  )
    ? (urlState.sort as AdminFeedbackSortKey)
    : 'last_message_at';

  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const hasActiveFeedbackQuery =
    Boolean(search.trim()) ||
    filters.status !== DEFAULT_ADMIN_FEEDBACK_FILTERS.status ||
    filters.waiting !== DEFAULT_ADMIN_FEEDBACK_FILTERS.waiting ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const tickets = useQuery({
    queryKey: [
      ...queryKeys.admin.feedbackTicketsRoot,
      accountScope,
      page,
      pageSize,
      search.trim(),
      filters.status,
      filters.waiting,
      urlState.createdFrom,
      urlState.createdBefore,
      sortKey,
      urlState.direction,
    ],
    queryFn: ({ signal }) =>
      listAdminFeedbackTickets(
        {
          page,
          per_page: pageSize,
          q: search.trim() || undefined,
          status: filters.status,
          waiting: filters.waiting,
          created_from: urlState.createdFrom || undefined,
          created_before: urlState.createdBefore || undefined,
          sort: sortKey,
          direction: urlState.direction,
        },
        { signal }
      ),
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (tickets.isFetching || tickets.isError || !tickets.data) return;
    const lastValidPage = Math.max(1, tickets.data.total_pages || 1);
    if (page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [page, tickets.data, tickets.isError, tickets.isFetching, urlState]);

  const list = tickets.data?.items || [];
  const summary = tickets.data?.summary;
  const statsUnavailable = tickets.isError || (tickets.isLoading && !tickets.data);
  const isRefreshing = tickets.isFetching && !tickets.isLoading && Boolean(tickets.data);

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'subject',
        header: text.admin.feedback.colSubject,
        minWidth: '14rem',
        hideable: false,
        mobileTitle: true,
      },
      { key: 'user', header: text.admin.feedback.colUser, minWidth: '13rem', mobileSubtitle: true },
      {
        key: 'status',
        header: text.admin.feedback.colStatus,
        align: 'center',
        width: '7rem',
        sortable: true,
        mobileBadge: true,
      },
      { key: 'waiting', header: text.admin.feedback.colWaiting, width: '8rem', mobilePriority: 1 },
      {
        key: 'updated',
        header: text.admin.feedback.colUpdated,
        width: '8rem',
        sortable: true,
        mobilePriority: 2,
      },
      {
        key: 'created',
        header: text.common.createdAt,
        width: '8rem',
        sortable: true,
      },
      {
        key: 'actions',
        role: 'actions',
        header: text.shareLinks.actions,
        align: 'right',
        width: '7rem',
        hideable: false,
      },
    ],
    [text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-feedback-tickets',
    mode: 'admin',
    userId: sessionUser?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'default',
  });

  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '总工单' : 'Total',
        value: statsUnavailable ? null : (summary?.total ?? tickets.data?.total ?? null),
        tone: 'neutral',
      },
      {
        key: 'open',
        label: text.admin.feedback.statusOpen,
        value: statsUnavailable || !summary ? null : summary.open,
        tone: 'primary',
      },
      {
        key: 'waiting_admin',
        label: text.admin.feedback.waitingAdmin,
        value: statsUnavailable || !summary ? null : summary.waiting_admin,
        tone: 'warn',
      },
      {
        key: 'waiting_user',
        label: text.admin.feedback.waitingUser,
        value: statsUnavailable || !summary ? null : summary.waiting_user,
        tone: 'neutral',
      },
      {
        key: 'closed',
        label: text.admin.feedback.statusClosed,
        value: statsUnavailable || !summary ? null : summary.closed,
        tone: 'good',
      },
    ],
    [
      isZh,
      statsUnavailable,
      summary,
      text.admin.feedback.statusClosed,
      text.admin.feedback.statusOpen,
      text.admin.feedback.waitingAdmin,
      text.admin.feedback.waitingUser,
      tickets.data?.total,
    ]
  );

  const handleSortSelect = (next: string) => {
    const nextKey: AdminFeedbackSortKey = ADMIN_FEEDBACK_SORT_KEYS.includes(
      next as AdminFeedbackSortKey
    )
      ? (next as AdminFeedbackSortKey)
      : 'last_message_at';
    urlState.setSort(nextKey, defaultFeedbackSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(sortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortKey !== 'last_message_at' || urlState.direction !== 'desc';
  const effectivePage = tickets.isError ? 1 : tickets.data?.page || page;
  const effectiveTotalPages = tickets.isError ? 1 : Math.max(1, tickets.data?.total_pages || 1);
  const effectiveTotalItems = tickets.isError ? undefined : summary?.total ?? tickets.data?.total;

  return (
    <>
      <div className="admin-ledger-stack dwb-workspace" id="admin-feedback">
        <DataWorkbenchToolbar
          ariaLabel={text.admin.feedback.title}
          scopeNotice={{
            missingSearchKeyword: urlState.missingSearchKeyword,
            queryScopeDegraded: urlState.queryScopeDegraded,
            onConfirmBroadenedScope: urlState.confirmBroadenedScope,
          }}
          timeRange={
            <DateTimeRangePicker
              value={urlState.timeRange}
              onChange={(nextRange) => urlState.setTimeRange(nextRange)}
              ariaLabel={isZh ? '按工单创建时间筛选' : 'Filter by ticket creation time'}
            />
          }
          search={{
            value: search,
            onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
            resetVersion,
            placeholder: isZh
              ? '搜索工单主题、用户邮箱或工单 ID...'
              : 'Search subject, user email, or ticket ID...',
            ariaLabel: text.admin.feedback.search,
          }}
          filters={
            <>
              <SelectDropdown
                size="sm"
                className={
                  filters.status !== DEFAULT_ADMIN_FEEDBACK_FILTERS.status
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={filters.status}
                ariaLabel={text.admin.feedback.filterStatus}
                onChange={(value) =>
                  urlState.setFilter('status', value as AdminFeedbackFilters['status'])
                }
                options={[
                  { value: 'all', label: text.admin.feedback.filterStatusAll },
                  { value: 'open', label: text.admin.feedback.statusOpen },
                  { value: 'closed', label: text.admin.feedback.statusClosed },
                ]}
              />
              <SelectDropdown
                size="sm"
                className={
                  filters.waiting !== DEFAULT_ADMIN_FEEDBACK_FILTERS.waiting
                    ? 'console-toolbar-select is-active'
                    : 'console-toolbar-select'
                }
                value={filters.waiting}
                ariaLabel={text.admin.feedback.filterWaiting}
                onChange={(value) =>
                  urlState.setFilter('waiting', value as AdminFeedbackFilters['waiting'])
                }
                options={[
                  { value: 'all', label: text.admin.feedback.filterWaitingAll },
                  { value: 'admin', label: text.admin.feedback.waitingAdmin },
                  { value: 'user', label: text.admin.feedback.waitingUser },
                ]}
              />
            </>
          }
          hasActiveFilters={hasActiveFeedbackQuery}
          onReset={handleResetAll}
          resetLabel={text.common.reset}
          stats={statItems}
          statsAriaLabel={isZh ? '工单统计摘要' : 'Feedback ticket summary'}
          statsUnavailable={statsUnavailable}
          statsUnavailableLabel={isZh ? '工单统计不可用' : 'Feedback stats unavailable'}
          statsExtra={<InfoTip wide text={text.admin.feedback.desc} />}
          refreshing={isRefreshing}
          sortControl={
            <div className="inline-flex items-center gap-1">
              <SelectDropdown
                size="sm"
                align="end"
                className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
                value={sortKey}
                ariaLabel={isZh ? '工单排序方式' : 'Sort feedback tickets'}
                onChange={handleSortSelect}
                options={[
                  { value: 'last_message_at', label: isZh ? '按最近回复' : 'By last reply' },
                  { value: 'created_at', label: isZh ? '按创建时间' : 'By created time' },
                  { value: 'status', label: isZh ? '按状态' : 'By status' },
                  { value: 'id', label: isZh ? '按工单 ID' : 'By ticket ID' },
                ]}
              />
              <button
                type="button"
                data-sort-direction-toggle="true"
                data-direction={urlState.direction}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-[0.45rem] border bg-[var(--panel)] transition-colors hover:text-[var(--foreground)] ${
                  isNonDefaultSort
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-[var(--border)] text-[var(--muted)]'
                }`}
                title={
                  urlState.direction === 'asc'
                    ? isZh
                      ? '当前升序，点击切换为降序'
                      : 'Ascending — switch to descending'
                    : isZh
                      ? '当前降序，点击切换为升序'
                      : 'Descending — switch to ascending'
                }
                aria-label={
                  urlState.direction === 'asc'
                    ? isZh
                      ? '切换为降序'
                      : 'Switch sort order to descending'
                    : isZh
                      ? '切换为升序'
                      : 'Switch sort order to ascending'
                }
                onClick={handleToggleSortDirection}
              >
                {urlState.direction === 'asc' ? (
                  <ArrowUpNarrowWide size={14} aria-hidden="true" />
                ) : (
                  <ArrowDownWideNarrow size={14} aria-hidden="true" />
                )}
              </button>
            </div>
          }
          viewOptions={
            <DataTableViewOptions
              size="sm"
              columns={columns}
              hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
              onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
              columnOrder={viewPrefs.columnOrder}
              onMoveColumn={viewPrefs.moveColumn}
              columnWidths={viewPrefs.columnWidths}
              onColumnWidthChange={viewPrefs.setColumnWidth}
              density={viewPrefs.density}
              onDensityChange={viewPrefs.setDensity}
              isCustomized={viewPrefs.isCustomized}
              onResetView={viewPrefs.resetView}
              label={text.common.view}
              menuLabel={text.common.toggleColumns}
              emptyLabel={text.common.noToggleColumns}
            />
          }
          onRefresh={() => {
            void tickets.refetch();
          }}
          refreshDisabled={tickets.isLoading}
          refreshLabel={text.common.refresh}
        />

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.feedback.title}
            density={viewPrefs.density}
            columnOrder={viewPrefs.columnOrder}
            columnWidths={viewPrefs.columnWidths}
            hiddenColumnKeys={viewPrefs.hiddenColumnKeys}
            onHiddenColumnKeysChange={viewPrefs.setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            sortState={tableSortState}
            onSortChange={(nextSort) => {
              const mapped = COLUMN_KEY_TO_SORT_KEY[nextSort.key];
              if (!mapped) return;
              const nextDirection =
                mapped === sortKey ? nextSort.direction : defaultFeedbackSortDirection(mapped);
              urlState.setSort(mapped, nextDirection, { resetPage: true });
            }}
            emptyLabel={text.admin.feedback.empty}
            emptyTone={hasActiveFeedbackQuery ? 'neutral' : 'accent'}
            emptyIcon={
              hasActiveFeedbackQuery ? (
                <SearchX size={18} strokeWidth={1.65} />
              ) : (
                <MessageSquare size={18} strokeWidth={1.65} />
              )
            }
            emptyDescription={
              hasActiveFeedbackQuery
                ? isZh
                  ? '当前搜索、筛选或创建时间条件下没有匹配的工单。'
                  : 'No feedback tickets match the current search, filters, or time range.'
                : text.admin.feedback.desc
            }
            emptyAction={
              hasActiveFeedbackQuery ? (
                <button className="btn-ghost" type="button" onClick={handleResetAll}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={tickets.isLoading}
            refreshing={isRefreshing}
            loadingLabel={text.common.loading}
            error={tickets.isError}
            errorLabel={queryErrorMessage(tickets.error, text.admin.feedback.empty)}
            retryLabel={text.common.retry}
            onRetry={() => {
              void tickets.refetch();
            }}
            retryPending={tickets.isFetching}
            columns={columns}
            rows={list.map((ticket) => ({
              key: ticket.id,
              cells: [
                ticket.subject,
                ticket.user_email || `#${ticket.user_id}`,
                <span
                  className={`status-pill ${ticket.status === 'open' ? 'status-ok' : 'status-bad'}`}
                >
                  {ticket.status === 'open'
                    ? text.admin.feedback.statusOpen
                    : text.admin.feedback.statusClosed}
                </span>,
                waitingLabel(ticket, text),
                relativeTime(ticket.last_message_at || ticket.created_at),
                relativeTime(ticket.created_at),
                <div className="table-actions">
                  <IconButton
                    title={text.admin.feedback.open}
                    ariaLabel={`${text.admin.feedback.open} ${ticket.subject}`}
                    onClick={() => setDetailId(ticket.id)}
                  >
                    <MessageSquare size={14} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    title={
                      canCloseAdminFeedbackTicket(ticket)
                        ? text.admin.feedback.close
                        : text.admin.feedback.closeNeedsReply
                    }
                    ariaLabel={`${text.admin.feedback.close} ${ticket.subject}`}
                    onClick={() => setCloseTarget(ticket)}
                    disabled={!canCloseAdminFeedbackTicket(ticket)}
                  >
                    <CheckCircle2 size={14} aria-hidden="true" />
                  </IconButton>
                </div>,
              ],
            }))}
          />
        </div>
        <div className="console-list-pager-bar">
          <PaginationControls
            page={effectivePage}
            totalPages={effectiveTotalPages}
            totalItems={effectiveTotalItems}
            onPageChange={urlState.setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={[...STANDARD_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
            disabled={tickets.isError}
          />
        </div>
      </div>
      {detailId != null && (
        <AdminFeedbackDetailModal
          ticketId={detailId}
          onClose={() => setDetailId(null)}
          onAskClose={(ticket) => setCloseTarget(ticket)}
        />
      )}
      <ConfirmModal
        open={closeTarget !== null}
        title={text.admin.feedback.close}
        description={
          closeTarget
            ? text.admin.feedback.closeConfirm.replace('{subject}', closeTarget.subject)
            : ''
        }
        confirmText={text.admin.feedback.close}
        cancelText={text.common.cancel}
        danger
        onConfirm={async () => {
          if (!closeTarget) return;
          try {
            await closeAdminFeedbackTicket(closeTarget.id);
            await queryClient.invalidateQueries({ queryKey: queryKeys.admin.feedbackTicketsRoot });
            await queryClient.invalidateQueries({
              queryKey: queryKeys.admin.feedbackTicket(closeTarget.id),
            });
            setCloseTarget(null);
            toast.success(text.admin.feedback.closedToast);
          } catch (error) {
            toast.error(adminFeedbackCloseErrorMessage(error, text));
          }
        }}
        onCancel={() => setCloseTarget(null)}
      />
    </>
  );
}

function AdminFeedbackDetailModal({
  ticketId,
  onClose,
  onAskClose,
}: {
  ticketId: number;
  onClose: () => void;
  onAskClose: (ticket: AdminFeedbackTicket) => void;
}) {
  const text = useText();
  const queryClient = useQueryClient();
  const [reply, setReply] = useState('');
  const [replyPending, setReplyPending] = useState(false);
  const detail = useQuery({
    queryKey: queryKeys.admin.feedbackTicket(ticketId),
    queryFn: ({ signal }) => getAdminFeedbackTicket(ticketId, { signal }),
    retry: false,
  });
  const ticket = detail.data;

  return (
    <DialogShell
      className="modal-panel automation-log-modal"
      titleId="admin-feedback-detail-title"
      descriptionId="admin-feedback-detail-desc"
      onClose={onClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="admin-feedback-detail-title">{ticket?.subject || text.admin.feedback.title}</h2>
          <p id="admin-feedback-detail-desc">{ticket?.user_email || ''}</p>
        </div>
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="automation-modal-body grid gap-3">
        {detail.isLoading ? (
          <p className="text-sm text-[var(--muted)]">{text.common.loading}</p>
        ) : ticket ? (
          <>
            <ol className="grid gap-3">
              {(ticket.messages ?? []).map((message) => (
                <li key={message.id} className="rounded-lg border border-[var(--border)] px-3 py-2">
                  <div className="mb-1 flex items-center justify-between gap-3 text-xs text-[var(--muted)]">
                    <span>
                      {message.author_role === 'admin'
                        ? text.admin.feedback.adminRole
                        : ticket.user_email}
                    </span>
                    <span>{relativeTime(message.created_at)}</span>
                  </div>
                  <p className="whitespace-pre-wrap text-sm">{message.body}</p>
                </li>
              ))}
            </ol>
            {ticket.status === 'open' ? (
              <form
                className="grid gap-3"
                onSubmit={async (event) => {
                  event.preventDefault();
                  const next = reply.trim();
                  if (!next || replyPending) return;
                  setReplyPending(true);
                  try {
                    await replyAdminFeedbackTicket(ticket.id, { body: next });
                    setReply('');
                    await queryClient.invalidateQueries({
                      queryKey: queryKeys.admin.feedbackTicketsRoot,
                    });
                    await queryClient.invalidateQueries({
                      queryKey: queryKeys.admin.feedbackTicket(ticket.id),
                    });
                    toast.success(text.admin.feedback.repliedToast);
                  } catch (error) {
                    toast.error(
                      error instanceof Error ? error.message : text.admin.feedback.empty
                    );
                  } finally {
                    setReplyPending(false);
                  }
                }}
              >
                <textarea
                  className="ui-input ui-input-md min-h-20"
                  value={reply}
                  onChange={(event) => setReply(event.target.value)}
                  placeholder={text.admin.feedback.replyPlaceholder}
                  maxLength={5000}
                />
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => onAskClose(ticket)}
                    disabled={!canCloseAdminFeedbackTicket(ticket)}
                    title={
                      canCloseAdminFeedbackTicket(ticket)
                        ? undefined
                        : text.admin.feedback.closeNeedsReply
                    }
                  >
                    {text.admin.feedback.close}
                  </Button>
                  <Button type="submit" disabled={replyPending || !reply.trim()}>
                    {replyPending ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    ) : null}
                    {text.admin.feedback.sendReply}
                  </Button>
                </div>
              </form>
            ) : (
              <p className="text-sm text-[var(--muted)]">{text.admin.feedback.closedHint}</p>
            )}
          </>
        ) : (
          <p className="text-sm text-[var(--muted)]">
            {queryErrorMessage(detail.error, text.admin.feedback.empty)}
          </p>
        )}
      </div>
    </DialogShell>
  );
}

export function canCloseAdminFeedbackTicket(
  ticket: Pick<
    AdminFeedbackTicket,
    'status' | 'last_author_role' | 'waiting' | 'messages' | 'has_admin_reply'
  >
) {
  if (ticket.status !== 'open') return false;
  if (ticket.has_admin_reply) return true;
  if (ticket.messages?.some((message) => message.author_role === 'admin')) return true;
  return ticket.last_author_role === 'admin' || ticket.waiting === 'user';
}

export function adminFeedbackCloseErrorMessage(error: unknown, text: ReturnType<typeof useText>) {
  const message = error instanceof Error ? error.message : '';
  if (message === 'reply before closing') return text.admin.feedback.closeNeedsReply;
  return message || text.admin.feedback.empty;
}

function waitingLabel(ticket: AdminFeedbackTicket, text: ReturnType<typeof useText>) {
  if (ticket.status !== 'open') return '-';
  if (ticket.waiting === 'admin' || ticket.last_author_role === 'user')
    return text.admin.feedback.waitingAdmin;
  if (ticket.waiting === 'user' || ticket.last_author_role === 'admin')
    return text.admin.feedback.waitingUser;
  return '-';
}
