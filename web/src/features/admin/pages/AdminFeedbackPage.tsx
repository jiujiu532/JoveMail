import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Loader2, MessageSquare, RefreshCw, Search, SearchX, X } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DataTable, DataTableViewOptions, DialogShell, IconButton, InfoTip, PaginationControls, SearchScopeNotice, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn } from '../../../components/shared';
import { Button } from '../../../components/ui';
import { closeAdminFeedbackTicket, getAdminFeedbackTicket, listAdminFeedbackTickets, replyAdminFeedbackTicket } from '../../feedback/feedbackApi';
import type { AdminFeedbackTicket } from '../../feedback/types';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';

const ADMIN_FEEDBACK_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const ADMIN_FEEDBACK_STATUS_OPTIONS = ['all', 'open', 'closed'] as const;
const ADMIN_FEEDBACK_WAITING_OPTIONS = ['all', 'admin', 'user'] as const;

type AdminFeedbackFilters = {
  status: (typeof ADMIN_FEEDBACK_STATUS_OPTIONS)[number];
  waiting: (typeof ADMIN_FEEDBACK_WAITING_OPTIONS)[number];
};

const DEFAULT_ADMIN_FEEDBACK_FILTERS: AdminFeedbackFilters = {
  status: 'all',
  waiting: 'all'
};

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
  const [detailId, setDetailId] = useState<number | null>(null);
  const [closeTarget, setCloseTarget] = useState<AdminFeedbackTicket | null>(null);
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const urlState = useTableUrlState<AdminFeedbackFilters>({
    defaultPageSize: 10,
    defaultSearch: '',
    defaultFilters: DEFAULT_ADMIN_FEEDBACK_FILTERS,
    pageParam: 'feedbackPage',
    pageSizeParam: 'feedbackPageSize',
    searchParam: 'feedbackSearch',
    filterParams: { status: 'feedbackStatus', waiting: 'feedbackWaiting' },
    filterOptions: { status: ADMIN_FEEDBACK_STATUS_OPTIONS, waiting: ADMIN_FEEDBACK_WAITING_OPTIONS },
    pageSizeOptions: ADMIN_FEEDBACK_PAGE_SIZE_OPTIONS
  });
  const { page, pageSize, search, filters, setSearch: setFeedbackSearch, setFilters: setFeedbackFilters } = urlState;
  const hasActiveFeedbackFilters =
    filters.status !== DEFAULT_ADMIN_FEEDBACK_FILTERS.status ||
    filters.waiting !== DEFAULT_ADMIN_FEEDBACK_FILTERS.waiting;
  const hasActiveFeedbackQuery = Boolean(search.trim()) || hasActiveFeedbackFilters;
  const [pendingFilterReset, setPendingFilterReset] = useState(false);

  // useTableUrlState 的 setSearch / setFilters 各自基于当前渲染闭包写回全量状态，双条件同时清空需分步提交
  useEffect(() => {
    if (!pendingFilterReset) return;
    setPendingFilterReset(false);
    setFeedbackFilters(DEFAULT_ADMIN_FEEDBACK_FILTERS, 'replace');
  }, [pendingFilterReset, setFeedbackFilters]);

  const resetFeedbackQuery = () => {
    const hasSearch = Boolean(search.trim());
    if (hasSearch && hasActiveFeedbackFilters) {
      setFeedbackSearch('', 'replace');
      setPendingFilterReset(true);
    } else if (hasSearch) {
      setFeedbackSearch('', 'replace');
    } else if (hasActiveFeedbackFilters) {
      setFeedbackFilters(DEFAULT_ADMIN_FEEDBACK_FILTERS, 'replace');
    }
  };
  const tickets = useQuery({
    queryKey: queryKeys.admin.feedbackTickets(page, pageSize, search, filters),
    queryFn: () => listAdminFeedbackTickets({
      page,
      per_page: pageSize,
      search,
      status: filters.status,
      waiting: filters.waiting
    }),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000
  });
  const list = tickets.data?.items || [];
  const columns = useMemo<DataTableColumn[]>(() => [
    { key: 'subject', header: text.admin.feedback.colSubject, minWidth: '14rem', hideable: false, mobileTitle: true },
    { key: 'user', header: text.admin.feedback.colUser, minWidth: '13rem', mobileSubtitle: true },
    { key: 'status', header: text.admin.feedback.colStatus, align: 'center', width: '7rem', mobileBadge: true },
    { key: 'waiting', header: text.admin.feedback.colWaiting, width: '8rem', mobilePriority: 1 },
    { key: 'updated', header: text.admin.feedback.colUpdated, width: '8rem', mobilePriority: 2 },
    { key: 'actions', role: 'actions', header: text.shareLinks.actions, align: 'right', width: '7rem', hideable: false }
  ], [text]);
  const feedbackTotal = tickets.data?.total ?? 0;
  const pendingCount = list.filter((item) => item.status !== 'closed').length;
  const closedCount = list.filter((item) => item.status === 'closed').length;

  return (
    <>
      <div className="admin-ledger-stack" id="admin-feedback">
        <div className="console-list-toolbar is-quadrant" role="toolbar" aria-label={text.admin.feedback.title}>
          {/* Row 1：左侧搜索与工单筛选 + 动态重置，列表只读右侧自然留白 */}
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <label className="table-toolbar-search console-list-toolbar-search" aria-label={text.admin.feedback.search}>
                <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  value={search}
                  onChange={(event) => urlState.setSearch(event.target.value, 'replace')}
                  placeholder={text.admin.feedback.searchPlaceholder}
                />
                {search ? (
                  <button
                    type="button"
                    className="table-toolbar-search-clear"
                    onClick={() => urlState.setSearch('', 'replace')}
                    aria-label={text.common.clear}
                    title={text.common.clear}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </label>
              <SelectDropdown
                size="sm"
                className={filters.status !== DEFAULT_ADMIN_FEEDBACK_FILTERS.status ? 'console-toolbar-select is-active' : 'console-toolbar-select'}
                value={filters.status}
                ariaLabel={text.admin.feedback.filterStatus}
                onChange={(value) => urlState.setFilter('status', value as AdminFeedbackFilters['status'])}
                options={[
                  { value: 'all', label: text.admin.feedback.filterStatusAll },
                  { value: 'open', label: text.admin.feedback.statusOpen },
                  { value: 'closed', label: text.admin.feedback.statusClosed }
                ]}
              />
              <SelectDropdown
                size="sm"
                className={filters.waiting !== DEFAULT_ADMIN_FEEDBACK_FILTERS.waiting ? 'console-toolbar-select is-active' : 'console-toolbar-select'}
                value={filters.waiting}
                ariaLabel={text.admin.feedback.filterWaiting}
                onChange={(value) => urlState.setFilter('waiting', value as AdminFeedbackFilters['waiting'])}
                options={[
                  { value: 'all', label: text.admin.feedback.filterWaitingAll },
                  { value: 'admin', label: text.admin.feedback.waitingAdmin },
                  { value: 'user', label: text.admin.feedback.waitingUser }
                ]}
              />
              {hasActiveFeedbackQuery ? (
                <button type="button" className="console-toolbar-reset" onClick={resetFeedbackQuery}>
                  {text.common.reset}
                </button>
              ) : null}
            </div>
          </div>

          {/* Row 2：左侧 28px 只读彩色竖条统计胶囊 + 提示 | 右侧 28px 表格维护控件 */}
          <div className="external-toolbar-row-secondary">
            <div className="external-stat-pills" aria-label={isZh ? '工单统计摘要' : 'Feedback ticket summary'}>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-neutral" aria-hidden="true" />
                <span>{isZh ? '总工单' : 'Total'}</span>
                <strong className="external-stat-value">{feedbackTotal}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-warn" aria-hidden="true" />
                <span>{isZh ? '待处理' : 'Pending'}</span>
                <strong className="external-stat-value">{pendingCount}</strong>
              </span>
              <span className="external-stat-pill">
                <span className="external-stat-bar is-good" aria-hidden="true" />
                <span>{isZh ? '已关闭' : 'Closed'}</span>
                <strong className="external-stat-value">{closedCount}</strong>
              </span>
              <InfoTip wide text={text.admin.feedback.desc} />
            </div>
            <div className="external-toolbar-maint">
              <DataTableViewOptions
                columns={columns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                label={text.common.view}
                menuLabel={text.common.toggleColumns}
                resetLabel={text.common.reset}
                emptyLabel={text.common.noToggleColumns}
              />
              <IconButton
                title={text.common.refresh}
                ariaLabel={text.common.refresh}
                onClick={() => tickets.refetch()}
                disabled={tickets.isFetching}
                className={tickets.isFetching ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            </div>
          </div>
        </div>
        <SearchScopeNotice
          missingSearchKeyword={urlState.missingSearchKeyword}
          queryScopeDegraded={urlState.queryScopeDegraded}
          onConfirmBroadenedScope={urlState.confirmBroadenedScope}
        />
        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.feedback.title}
            emptyLabel={text.admin.feedback.empty}
            emptyTone={hasActiveFeedbackQuery ? 'neutral' : 'accent'}
            emptyIcon={hasActiveFeedbackQuery ? <SearchX size={18} strokeWidth={1.65} /> : <MessageSquare size={18} strokeWidth={1.65} />}
            emptyDescription={
              hasActiveFeedbackQuery
                ? (isZh ? '当前搜索或筛选条件下没有匹配的工单。' : 'No feedback tickets match the current search or filters.')
                : text.admin.feedback.desc
            }
            emptyAction={
              hasActiveFeedbackQuery ? (
                <button className="btn-ghost" type="button" onClick={resetFeedbackQuery}>
                  {text.common.reset}
                </button>
              ) : undefined
            }
            loading={tickets.isLoading}
            loadingLabel={text.common.loading}
            error={tickets.isError}
            errorLabel={queryErrorMessage(tickets.error, text.admin.feedback.empty)}
            retryLabel={text.common.retry}
            onRetry={() => tickets.refetch()}
            retryPending={tickets.isFetching}
            columns={columns}
            hiddenColumnKeys={hiddenColumnKeys}
            onHiddenColumnKeysChange={setHiddenColumnKeys}
            hiddenLabel={text.common.noColumnsSelected}
            showAllColumnsLabel={text.common.showAllColumns}
            rows={list.map((ticket) => ({
              key: ticket.id,
              cells: [
                ticket.subject,
                ticket.user_email || `#${ticket.user_id}`,
                <span className={`status-pill ${ticket.status === 'open' ? 'status-ok' : 'status-bad'}`}>
                  {ticket.status === 'open' ? text.admin.feedback.statusOpen : text.admin.feedback.statusClosed}
                </span>,
                waitingLabel(ticket, text),
                relativeTime(ticket.last_message_at || ticket.created_at),
                <div className="table-actions">
                  <IconButton title={text.admin.feedback.open} ariaLabel={`${text.admin.feedback.open} ${ticket.subject}`} onClick={() => setDetailId(ticket.id)}>
                    <MessageSquare size={14} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    title={canCloseAdminFeedbackTicket(ticket) ? text.admin.feedback.close : text.admin.feedback.closeNeedsReply}
                    ariaLabel={`${text.admin.feedback.close} ${ticket.subject}`}
                    onClick={() => setCloseTarget(ticket)}
                    disabled={!canCloseAdminFeedbackTicket(ticket)}
                  >
                    <CheckCircle2 size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              ]
            }))}
          />
        </div>
        <div className="console-list-pager-bar">
          <PaginationControls
            page={tickets.data?.page || page}
            totalPages={tickets.data?.total_pages || 1}
            totalItems={tickets.data?.total}
            onPageChange={urlState.setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={[...ADMIN_FEEDBACK_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={urlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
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
        description={closeTarget ? text.admin.feedback.closeConfirm.replace('{subject}', closeTarget.subject) : ''}
        confirmText={text.admin.feedback.close}
        cancelText={text.common.cancel}
        danger
        onConfirm={async () => {
          if (!closeTarget) return;
          try {
            await closeAdminFeedbackTicket(closeTarget.id);
            await queryClient.invalidateQueries({ queryKey: queryKeys.admin.feedbackTicketsRoot });
            await queryClient.invalidateQueries({ queryKey: queryKeys.admin.feedbackTicket(closeTarget.id) });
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
  onAskClose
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
    queryFn: () => getAdminFeedbackTicket(ticketId),
    retry: false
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
                    <span>{message.author_role === 'admin' ? text.admin.feedback.adminRole : ticket.user_email}</span>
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
                    await queryClient.invalidateQueries({ queryKey: queryKeys.admin.feedbackTicketsRoot });
                    await queryClient.invalidateQueries({ queryKey: queryKeys.admin.feedbackTicket(ticket.id) });
                    toast.success(text.admin.feedback.repliedToast);
                  } catch (error) {
                    toast.error(error instanceof Error ? error.message : text.admin.feedback.empty);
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
                    title={canCloseAdminFeedbackTicket(ticket) ? undefined : text.admin.feedback.closeNeedsReply}
                  >
                    {text.admin.feedback.close}
                  </Button>
                  <Button type="submit" disabled={replyPending || !reply.trim()}>
                    {replyPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
                    {text.admin.feedback.sendReply}
                  </Button>
                </div>
              </form>
            ) : (
              <p className="text-sm text-[var(--muted)]">{text.admin.feedback.closedHint}</p>
            )}
          </>
        ) : (
          <p className="text-sm text-[var(--muted)]">{queryErrorMessage(detail.error, text.admin.feedback.empty)}</p>
        )}
      </div>
    </DialogShell>
  );
}

export function canCloseAdminFeedbackTicket(ticket: Pick<AdminFeedbackTicket, 'status' | 'last_author_role' | 'waiting' | 'messages' | 'has_admin_reply'>) {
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
  if (ticket.waiting === 'admin' || ticket.last_author_role === 'user') return text.admin.feedback.waitingAdmin;
  if (ticket.waiting === 'user' || ticket.last_author_role === 'admin') return text.admin.feedback.waitingUser;
  return '-';
}
