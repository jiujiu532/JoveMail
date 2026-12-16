import { FormEvent, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CheckCircle2, Copy, Eye, History, Link2, ListChecks, Loader2, RefreshCw, Search, Share2, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import type { MailboxInfo, PaginatedResponse, ShareLinkAccessLogDTO, ShareLinkDTO } from '../api';
import { api, postJSON } from '../api';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import { notifySuccess, runDeleteEffect } from '../lib/feedback';
import { useCopyState } from '../hooks/useCopyState';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { ConfirmModal, DataTable, DataTableViewOptions, DateTimePicker, DialogShell, EmptyState, IconButton, PaginationControls, SegmentedTabs } from '../components/shared';
import type { DataTableColumn, SegmentedTabItem } from '../components/shared';
import { Button } from '../components/ui';
import { MailboxList } from './inbox/MailboxList';
import { MAILBOX_PAGE_SIZE } from './inbox/utils';
import '../styles/admin.css';
import '../styles/automation.css';
import '../styles/inbox.css';

const SHARE_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

type ShareStatusFilter = 'all' | 'active' | 'inactive';

type RemoteConnectionShareSummary = {
  id?: number;
  address?: string;
  provider_kind?: string;
  display_name?: string;
};

type ShareLinkWithRemote = ShareLinkDTO & {
  remote_connection_id?: number;
  remote_connection_address?: string;
  remote_connection?: RemoteConnectionShareSummary;
};

export function shareErrorMessage(error: unknown, text: ReturnType<typeof useText>) {
  const message = error instanceof Error ? error.message : '';
  if (message === 'mailbox_id is required') return text.shareLinks.mailboxIdRequired;
  if (message === 'remote_connection_id is required') return text.shareLinks.remoteConnectionIdRequired;
  if (message === 'mailbox not found') return text.shareLinks.mailboxNotFound;
  if (message === 'mailbox access denied') return text.shareLinks.mailboxAccessDenied;
  if (message === 'unsupported resource_type' || message === 'only mailbox and remote_connection sharing is supported') {
    return text.shareLinks.unsupportedResource;
  }
  if (message === 'message_id is no longer supported for share creation') return text.shareLinks.messageShareUnsupported;
  if (message === 'invalid json') return text.shareLinks.invalidJSON;
  if (message === 'expires_at must be an RFC3339 time') return text.shareLinks.expiresAtInvalid;
  if (message === 'expires_at must be in the future') return text.shareLinks.expiresAtPast;
  return message || text.shareLinks.createFailed;
}

export function ShareLinksPage() {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const { page, setPage, pageSize, setPageSize } = useTableUrlState({
    defaultPageSize: 10,
    pageSizeOptions: SHARE_PAGE_SIZE_OPTIONS
  });
  const [hiddenColumnKeys, setHiddenColumnKeys] = useState<string[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<ShareStatusFilter>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [logsTarget, setLogsTarget] = useState<ShareLinkWithRemote | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ShareLinkWithRemote | null>(null);
  const [rotateTarget, setRotateTarget] = useState<ShareLinkWithRemote | null>(null);
  const [oneTimeLink, setOneTimeLink] = useState<ShareLinkWithRemote | null>(null);
  const [dissolveTarget, setDissolveTarget] = useState<HTMLElement | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const links = useQuery({
    queryKey: ['share-links', page, pageSize],
    queryFn: () => api<PaginatedResponse<ShareLinkWithRemote>>(`/api/share-links?page=${page}&per_page=${pageSize}`),
    retry: false
  });
  const [mountNow] = useState(() => Date.now());
  const nowMs = links.dataUpdatedAt || mountNow;
  const list = useMemo(() => links.data?.items ?? [], [links.data?.items]);
  const totalCount = links.data?.total ?? list.length;

  const summary = useMemo(() => {
    let activeCount = 0;
    let totalAccesses = 0;
    let keySetCount = 0;
    for (const item of list) {
      if (isShareLinkActive(item, nowMs)) activeCount += 1;
      totalAccesses += item.access_count || 0;
      if (item.key_set) keySetCount += 1;
    }
    return {
      activeCount,
      inactiveCount: list.length - activeCount,
      totalAccesses,
      keySetCount
    };
  }, [list, nowMs]);

  const normalizedSearch = searchTerm.trim().toLowerCase();
  const filteredList = useMemo(() => {
    return list.filter((link) => {
      const active = isShareLinkActive(link, nowMs);
      if (statusFilter === 'active' && !active) return false;
      if (statusFilter === 'inactive' && active) return false;
      if (!normalizedSearch) return true;
      const target = shareTargetText(link, text, isZh).toLowerCase();
      const email = (link.mailbox_email || link.remote_connection?.address || link.remote_connection_address || '').toLowerCase();
      const token = (link.token_prefix || '').toLowerCase();
      const resourceId = link.mailbox_id ? String(link.mailbox_id) : (link.remote_connection_id ? String(link.remote_connection_id) : '');
      return (
        target.includes(normalizedSearch) ||
        email.includes(normalizedSearch) ||
        token.includes(normalizedSearch) ||
        resourceId.includes(normalizedSearch)
      );
    });
  }, [isZh, list, normalizedSearch, nowMs, statusFilter, text]);

  const hasActiveFilter = Boolean(normalizedSearch) || statusFilter !== 'all';
  const resetFilters = () => {
    setSearchTerm('');
    setStatusFilter('all');
  };

  useEffect(() => {
    const valid = new Set(list.map((item) => item.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [list]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleSelectedCount = useMemo(
    () => filteredList.filter((item) => selectedIdSet.has(item.id)).length,
    [filteredList, selectedIdSet]
  );
  const allVisibleSelected = filteredList.length > 0 && visibleSelectedCount === filteredList.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;

  const toggleSelectAll = useCallback(() => {
    if (allVisibleSelected) {
      const visibleIds = new Set(filteredList.map((item) => item.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleIds.has(id)));
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of filteredList) next.add(item.id);
      return Array.from(next);
    });
  }, [allVisibleSelected, filteredList]);

  const toggleSelectRow = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const statusTabs = useMemo<Array<SegmentedTabItem<ShareStatusFilter>>>(() => [
    { value: 'all', label: isZh ? '全部' : 'All', badge: list.length },
    { value: 'active', label: isZh ? '生效中' : 'Active', badge: summary.activeCount },
    { value: 'inactive', label: isZh ? '已失效' : 'Inactive', badge: summary.inactiveCount }
  ], [isZh, list.length, summary.activeCount, summary.inactiveCount]);

  const bulkDeleteLinks = useMutation({
    mutationFn: async (ids: number[]) => {
      let deleted = 0;
      let failed = 0;
      for (const id of ids) {
        try {
          await api(`/api/share-links/${id}`, { method: 'DELETE' });
          deleted += 1;
        } catch {
          failed += 1;
        }
      }
      return { deleted, failed };
    },
    onSuccess: ({ deleted, failed }) => {
      setBulkDeleteOpen(false);
      setSelectedIds([]);
      queryClient.invalidateQueries({ queryKey: ['share-links'] });
      if (failed === 0) {
        notifySuccess(isZh ? `已删除 ${deleted} 条分享链接` : `Deleted ${deleted} share link(s)`, { burst: false });
      } else if (deleted > 0) {
        toast.warning(isZh ? `已删除 ${deleted} 条，${failed} 条失败` : `Deleted ${deleted}, ${failed} failed`);
      } else {
        toast.error(text.shareLinks.deleteConfirmDesc);
      }
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : text.shareLinks.deleteConfirmDesc)
  });

  const shareLinkColumns = useMemo<DataTableColumn[]>(() => [
    {
      key: 'select',
      width: '2.75rem',
      align: 'center',
      hideable: false,
      header: (
        <label className="table-select">
          <input
            type="checkbox"
            checked={allVisibleSelected}
            ref={(input) => {
              if (input) input.indeterminate = someVisibleSelected;
            }}
            disabled={filteredList.length === 0 || bulkDeleteLinks.isPending}
            onChange={toggleSelectAll}
            aria-label={isZh ? '全选分享链接' : 'Select all share links'}
          />
        </label>
      )
    },
    { key: 'target', header: text.shareLinks.target, minWidth: '14rem', mobileTitle: true },
    { key: 'token', header: text.shareLinks.tokenPrefix, minWidth: '12rem', hideable: true, mobileSubtitle: true },
    { key: 'status', header: text.shareLinks.status, align: 'center', width: '7rem', hideable: true, mobileBadge: true },
    { key: 'shareKey', header: text.shareLinks.shareKeySet, align: 'center', width: '7rem', hideable: true, mobilePriority: 2 },
    { key: 'expires', header: text.shareLinks.expiresAt, width: '9rem', mobilePriority: 1 },
    { key: 'accesses', header: text.shareLinks.accesses, align: 'right', width: '6rem', mobilePriority: 3 },
    { key: 'last', header: text.shareLinks.lastAccessed, width: '8rem', mobilePriority: 4 },
    { key: 'actions', role: 'actions', header: text.shareLinks.actions, align: 'right', width: '7rem', hideable: false }
  ], [allVisibleSelected, bulkDeleteLinks.isPending, filteredList.length, isZh, someVisibleSelected, text, toggleSelectAll]);
  const deleteLink = useMutation({
    mutationFn: (link: ShareLinkDTO) => api(`/api/share-links/${link.id}`, { method: 'DELETE' })
  });
  const rotate = useMutation({
    mutationFn: (link: ShareLinkDTO) => postJSON<ShareLinkDTO>(`/api/share-links/${link.id}/rotate-token`, {}),
    onSuccess: (data) => {
      setRotateTarget(null);
      setOneTimeLink(data);
      queryClient.invalidateQueries({ queryKey: ['share-links'] });
      toast.success(text.shareLinks.tokenRotated);
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });
  const deletingLinkId = deleteLink.isPending ? deleteLink.variables?.id : null;
  const rotatingLinkId = rotate.isPending ? rotate.variables?.id : null;

  const emptyContent = hasActiveFilter && list.length > 0 ? (
    <div className="external-empty-stage is-compact" role="status" aria-live="polite">
      <p className="external-empty-title">
        {isZh ? '没有匹配的分享链接' : 'No matching share links'}
      </p>
      <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
        {text.common.reset}
      </Button>
    </div>
  ) : (
    <div className="external-empty-stage" role="status" aria-live="polite">
      <span className="external-empty-badge" aria-hidden="true">
        <Share2 size={18} />
      </span>
      <p className="external-empty-title">{text.shareLinks.empty}</p>
      <p className="external-empty-desc">{text.shareLinks.desc}</p>
    </div>
  );

  return (
    <div className="console-list-page share-links-page">
      <section className="console-list-shell">
        <header className="console-list-head">
          <div className="console-list-title">
            <h1>{text.shareLinks.title}</h1>
          </div>
          <div className="console-list-head-actions">
            <Button
              variant="primary"
              size="sm"
              leadingIcon={<Share2 size={15} />}
              onClick={() => setCreateOpen(true)}
            >
              {text.shareLinks.createButton}
            </Button>
          </div>
        </header>

        <div className="console-list-body">
          {oneTimeLink && <OneTimeLinkCard link={oneTimeLink} onClose={() => setOneTimeLink(null)} />}
          <div className="table-summary-strip table-summary-strip-3" aria-label={isZh ? '分享链接指标概览' : 'Share links summary'}>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '链接总数' : 'Total Links'}</span>
                <span className="table-summary-icon" data-tone="primary" aria-hidden="true">
                  <Link2 size={15} />
                </span>
              </div>
              <div className="table-summary-value">{totalCount}</div>
              <div className="table-summary-meta">
                {isZh ? `当前页 ${list.length} 条` : `${list.length} on page`}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '生效中' : 'Active'}</span>
                <span className="table-summary-icon" data-tone="good" aria-hidden="true">
                  <CheckCircle2 size={15} />
                </span>
              </div>
              <div className="table-summary-value" data-tone={summary.activeCount > 0 ? 'good' : undefined}>
                {summary.activeCount}
              </div>
              <div className="table-summary-meta">
                {isZh ? `已失效 ${summary.inactiveCount} 条` : `${summary.inactiveCount} inactive`}
              </div>
            </div>
            <div className="table-summary-card">
              <div className="table-summary-head">
                <span className="table-summary-label">{isZh ? '累计访问' : 'Total Visits'}</span>
                <span className="table-summary-icon" data-tone="warn" aria-hidden="true">
                  <Eye size={15} />
                </span>
              </div>
              <div className="table-summary-value">{summary.totalAccesses}</div>
              <div className="table-summary-meta">
                {isZh ? `已设密钥 ${summary.keySetCount} 条` : `${summary.keySetCount} keyed`}
              </div>
            </div>
          </div>

          <div
            className={`console-list-toolbar ${selectedIds.length > 0 ? 'is-selection-mode' : ''}`}
            role="toolbar"
            aria-label={isZh ? '分享链接筛选与操作工具栏' : 'Share links toolbar'}
          >
            <div className="console-list-toolbar-row">
              <div className="console-list-toolbar-left">
                <label className="table-toolbar-search console-list-toolbar-search">
                  <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    value={searchTerm}
                    onChange={(event) => setSearchTerm(event.target.value)}
                    placeholder={isZh ? '搜索目标邮箱或 Token 前缀...' : 'Search target email or token prefix...'}
                    aria-label={isZh ? '搜索目标邮箱或 Token 前缀' : 'Search target email or token prefix'}
                  />
                  {searchTerm ? (
                    <button
                      type="button"
                      className="table-toolbar-search-clear"
                      onClick={() => setSearchTerm('')}
                      aria-label={text.common.clear}
                      title={text.common.clear}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                </label>
                <SegmentedTabs
                  size="sm"
                  className="table-toolbar-filter-tabs"
                  value={statusFilter}
                  items={statusTabs}
                  onValueChange={setStatusFilter}
                  ariaLabel={isZh ? '按状态筛选分享链接' : 'Filter share links by status'}
                />
              </div>
              <div className="console-list-toolbar-right">
                <div className="console-list-toolbar-utils">
                  <DataTableViewOptions
                    columns={shareLinkColumns}
                    hiddenColumnKeys={hiddenColumnKeys}
                    onHiddenColumnKeysChange={setHiddenColumnKeys}
                    label={text.common.view}
                    menuLabel={isZh ? '显示列' : 'Visible columns'}
                    resetLabel={text.common.reset}
                    emptyLabel={text.common.noToggleColumns}
                  />
                  <IconButton
                    title={text.common.refresh}
                    onClick={() => void links.refetch()}
                    disabled={links.isFetching}
                    className={links.isFetching ? 'is-pending' : ''}
                  >
                    <RefreshCw size={15} />
                  </IconButton>
                </div>
              </div>
            </div>
            <div className="toolbar-selection-row">
              <div className="toolbar-selection-left">
                <span className="toolbar-selection-status">
                  <span className="toolbar-selection-dot" aria-hidden="true" />
                  <span>{isZh ? `已选 ${selectedIds.length} 项` : `${selectedIds.length} selected`}</span>
                </span>
                <span className="toolbar-selection-divider" aria-hidden="true" />
                <div className="toolbar-selection-actions">
                  <button
                    type="button"
                    className="toolbar-sel-btn is-danger"
                    disabled={selectedIds.length === 0 || bulkDeleteLinks.isPending}
                    onClick={() => setBulkDeleteOpen(true)}
                  >
                    {bulkDeleteLinks.isPending
                      ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                      : <Trash2 size={13} aria-hidden="true" />}
                    <span>
                      {selectedIds.length > 0
                        ? `${text.common.delete} (${selectedIds.length})`
                        : text.common.delete}
                    </span>
                  </button>
                </div>
              </div>
              <div className="toolbar-selection-right">
                {selectedIds.length > 0 ? (
                  <button
                    type="button"
                    className="toolbar-sel-toggle"
                    onClick={() => setSelectedIds([])}
                  >
                    <X size={13} aria-hidden="true" />
                    <span>{isZh ? '取消选择' : 'Clear'}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="toolbar-sel-toggle"
                    disabled={filteredList.length === 0}
                    onClick={toggleSelectAll}
                  >
                    <span>{isZh ? '全选当前页' : 'Select page'}</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="console-list-table-box">
            {links.isError ? (
              <EmptyState label={links.error.message} tone="error" />
            ) : (
              <DataTable
                ariaLabel={text.shareLinks.title}
                columns={shareLinkColumns}
                hiddenColumnKeys={hiddenColumnKeys}
                onHiddenColumnKeysChange={setHiddenColumnKeys}
                hiddenLabel={text.common.noColumnsSelected}
                showAllColumnsLabel={text.common.showAllColumns}
                emptyLabel={emptyContent}
                loading={links.isLoading}
                loadingLabel={text.common.loading}
                rows={filteredList.map((link) => ({
                  key: link.id,
                  selected: selectedIdSet.has(link.id),
                  cells: [
                    <label className="table-select">
                      <input
                        type="checkbox"
                        checked={selectedIdSet.has(link.id)}
                        disabled={deletingLinkId === link.id || bulkDeleteLinks.isPending}
                        onChange={() => toggleSelectRow(link.id)}
                        aria-label={`${isZh ? '选择分享链接' : 'Select share link'} ${link.token_prefix}`}
                      />
                    </label>,
                    shareTarget(link, text, isZh),
                    <code className="automation-code">{link.token_prefix}</code>,
                    shareStatus(link, text, nowMs),
                    link.key_set ? text.common.yes : text.common.no,
                    formatDateTime(link.expires_at, text.shareLinks.noExpiry),
                    link.access_count,
                    link.last_accessed_at ? relativeTime(link.last_accessed_at) : '-',
                    <div className="table-actions" data-share-link-id={link.id}>
                      <IconButton title={text.shareLinks.logs} onClick={() => setLogsTarget(link)}>
                        <ListChecks size={14} />
                      </IconButton>
                      <IconButton title={text.shareLinks.rotate} onClick={() => setRotateTarget(link)} disabled={rotatingLinkId === link.id}>
                        {rotatingLinkId === link.id ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                      </IconButton>
                      <IconButton title={text.shareLinks.deleteLink} onClick={(event) => {
                        const row = (event.currentTarget as HTMLElement).closest('tr, .data-table-mobile-card') as HTMLElement | null;
                        setDissolveTarget(row);
                        setDeleteTarget(link);
                      }} disabled={deletingLinkId === link.id}>
                        {deletingLinkId === link.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                      </IconButton>
                    </div>
                  ]
                }))}
              />
            )}
          </div>
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={links.data?.page || page}
            totalPages={links.data?.total_pages || 1}
            totalItems={links.data?.total ?? totalCount}
            onPageChange={setPage}
            rowsPerPage={pageSize}
            rowsPerPageOptions={SHARE_PAGE_SIZE_OPTIONS}
            onRowsPerPageChange={setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </section>

      {createOpen && (
        <CreateShareLinkDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(link) => {
            setOneTimeLink(link);
            setCreateOpen(false);
            queryClient.invalidateQueries({ queryKey: ['share-links'] });
          }}
        />
      )}
      {logsTarget && <ShareAccessLogsModal link={logsTarget} onClose={() => setLogsTarget(null)} />}
      <ConfirmModal
        open={Boolean(deleteTarget)}
        title={text.shareLinks.deleteLink}
        description={text.shareLinks.deleteConfirmDesc}
        danger
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        confirmLoading={deleteLink.isPending}
        onConfirm={async () => {
          const target = deleteTarget;
          const targetEl = dissolveTarget;
          if (!target || deleteLink.isPending) return;
          try {
            await deleteLink.mutateAsync(target);
          } catch (error) {
            toast.error(error instanceof Error ? error.message : text.shareLinks.deleteConfirmDesc);
            return;
          }
          setDeleteTarget(null);
          setDissolveTarget(null);
          await new Promise(r => requestAnimationFrame(r));
          await runDeleteEffect(targetEl);
          queryClient.invalidateQueries({ queryKey: ['share-links'] });
          notifySuccess(text.shareLinks.deletedToast, { burst: false });
        }}
        onCancel={() => {
          setDeleteTarget(null);
          setDissolveTarget(null);
        }}
      />
      <ConfirmModal
        open={bulkDeleteOpen}
        title={isZh ? `删除 ${selectedIds.length} 条分享链接` : `Delete ${selectedIds.length} share link(s)`}
        description={text.shareLinks.deleteConfirmDesc}
        danger
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        confirmLoading={bulkDeleteLinks.isPending}
        onConfirm={() => bulkDeleteLinks.mutate(selectedIds)}
        onCancel={() => setBulkDeleteOpen(false)}
      />
      <ConfirmModal
        open={Boolean(rotateTarget)}
        title={text.shareLinks.rotate}
        description={text.shareLinks.rotateConfirmDesc}
        confirmText={text.shareLinks.rotate}
        cancelText={text.common.cancel}
        confirmLoading={rotate.isPending}
        onConfirm={() => rotateTarget ? rotate.mutateAsync(rotateTarget) : undefined}
        onCancel={() => setRotateTarget(null)}
      />
    </div>
  );
}

function CreateShareLinkDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (link: ShareLinkDTO) => void }) {
  const text = useText();
  const [selectedMailbox, setSelectedMailbox] = useState<MailboxInfo | null>(null);
  const [manualMailboxID, setManualMailboxID] = useState('');
  const [mailboxSearch, setMailboxSearch] = useState('');
  const mailboxQuery = useDeferredValue(mailboxSearch.trim());
  const [mailboxPage, setMailboxPage] = useState(1);
  const [expiresAt, setExpiresAt] = useState('');
  const mailboxSearchRef = useRef<HTMLInputElement | null>(null);
  const mailboxes = useQuery({
    queryKey: ['mailboxes', 'share-links-create', mailboxQuery, mailboxPage],
    queryFn: () => {
      const params = new URLSearchParams({
        scope: 'own',
        page: String(mailboxPage),
        per_page: String(MAILBOX_PAGE_SIZE)
      });
      if (mailboxQuery) params.set('q', mailboxQuery);
      return api<PaginatedResponse<MailboxInfo>>(`/api/mailboxes?${params.toString()}`);
    },
    retry: false
  });
  const create = useMutation({
    mutationFn: async () => {
      const manualID = manualMailboxID.trim() ? parseMailboxID(manualMailboxID) : 0;
      if (manualMailboxID.trim() && !manualID) throw new Error(text.shareLinks.mailboxIDInvalid);
      const mailboxID = manualID || selectedMailbox?.id || 0;
      if (!mailboxID) throw new Error(text.shareLinks.mailboxRequired);
      return postJSON<ShareLinkDTO>('/api/share-links', {
        resource_type: 'mailbox',
        mailbox_id: mailboxID,
        expires_at: toRFC3339(expiresAt)
      });
    },
    onSuccess: (data) => {
      toast.success(text.shareLinks.createdToast);
      onCreated(data);
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate();
  };

  useEffect(() => {
    setMailboxPage(1);
  }, [mailboxQuery]);

  useEffect(() => {
    if (mailboxes.data && mailboxes.data.page !== mailboxPage) {
      setMailboxPage(mailboxes.data.page);
    }
  }, [mailboxes.data, mailboxPage]);

  const mailboxItems = mailboxes.data?.items || [];
  const hasManualMailboxID = Boolean(manualMailboxID.trim());
  const canCreate = Boolean(selectedMailbox || hasManualMailboxID);

  return (
    <DialogShell
      as="form"
      className="modal-panel automation-dialog share-link-create-dialog"
      titleId="share-link-create-title"
      descriptionId="share-link-create-desc"
      onClose={onClose}
      onSubmit={submit}
      initialFocusRef={mailboxSearchRef}
    >
        <div className="modal-header">
          <div>
            <h2 id="share-link-create-title">{text.shareLinks.createTitle}</h2>
            <p id="share-link-create-desc">{text.shareLinks.createDesc}</p>
          </div>
          <IconButton title={text.common.close} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="automation-form">
          <div className="share-mailbox-picker">
            <MailboxList
              text={text}
              items={mailboxItems}
              selectedEmail={!hasManualMailboxID ? selectedMailbox?.email || '' : ''}
              search={mailboxSearch}
              searchInputRef={mailboxSearchRef}
              total={mailboxes.data?.total ?? mailboxItems.length}
              page={mailboxes.data?.page || mailboxPage}
              totalPages={mailboxes.data?.total_pages || 1}
              isLoading={mailboxes.isLoading}
              error={mailboxes.error}
              showWhenEmpty
              emptyLabel={text.shareLinks.mailboxPickerEmpty}
              searchEmptyLabel={text.shareLinks.mailboxPickerSearchEmpty}
              onRetry={() => mailboxes.refetch()}
              onSearchChange={setMailboxSearch}
              onPageChange={setMailboxPage}
              onSelectMailbox={(mailbox) => {
                setSelectedMailbox(mailbox);
                setManualMailboxID('');
              }}
            />
            {selectedMailbox && !hasManualMailboxID && (
              <div className="share-mailbox-selected">
                <span>{text.shareLinks.selectedMailbox}</span>
                <code>{selectedMailbox.email}</code>
              </div>
            )}
          </div>
          <label className="api-key-field share-mailbox-manual">
            {text.shareLinks.manualMailboxId}
            <input
              className="input"
              inputMode="numeric"
              value={manualMailboxID}
              onChange={(event) => {
                setManualMailboxID(event.target.value);
                if (event.target.value.trim()) setSelectedMailbox(null);
              }}
              placeholder={text.shareLinks.manualMailboxIdPlaceholder}
            />
          </label>
          <label className="api-key-field">
            {text.shareLinks.expiresAt}
            <DateTimePicker value={expiresAt} onChange={setExpiresAt} ariaLabel={text.shareLinks.expiresAt} />
          </label>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>{text.common.cancel}</button>
          <button className="btn-primary" disabled={create.isPending || !canCreate}>
            <Share2 size={16} />
            {text.common.create}
          </button>
        </div>
    </DialogShell>
  );
}

export function OneTimeLinkCard({ link, onClose }: { link: ShareLinkDTO; onClose?: () => void }) {
  const text = useText();
  const [copied, markCopied] = useCopyState();
  const shareURL = useMemo(() => publicShareURL(link), [link]);
  if (!shareURL) return null;
  return (
    <div className="one-time-secret-card">
      <div className="min-w-0">
        <strong>{text.shareLinks.oneTimeTitle}</strong>
        <p>{text.shareLinks.oneTimeHint}</p>
        <code>{shareURL}</code>
      </div>
      <button className="btn-secondary" onClick={() => { copy(shareURL); markCopied(); }}>
        {copied ? <Check size={16} /> : <Copy size={16} />}
        {copied ? text.common.copied : text.shareLinks.copyLink}
      </button>
      {onClose && (
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={14} />
        </IconButton>
      )}
    </div>
  );
}

function ShareAccessLogsModal({ link, onClose }: { link: ShareLinkWithRemote; onClose: () => void }) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [page, setPage] = useState(1);
  const logs = useQuery({
    queryKey: ['share-link-access-logs', link.id, page],
    queryFn: () => api<PaginatedResponse<ShareLinkAccessLogDTO>>(`/api/share-links/${link.id}/access-logs?page=${page}&per_page=20`),
    retry: false
  });
  return (
    <DialogShell
      className="modal-panel automation-log-modal"
      titleId="share-access-logs-title"
      descriptionId="share-access-logs-desc"
      onClose={onClose}
    >
        <div className="modal-header">
          <div>
            <h2 id="share-access-logs-title">{text.shareLinks.accessLogsTitle}</h2>
            <p id="share-access-logs-desc">{shareTargetText(link, text, isZh)}</p>
          </div>
          <IconButton title={text.common.close} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="automation-modal-body">
          <DataTable
            ariaLabel={text.shareLinks.accessLogsTitle}
            density="compact"
            loading={logs.isLoading}
            loadingLabel={text.common.loading}
            columns={[
              { key: 'time', header: text.shareLinks.created, width: '9rem' },
              { key: 'success', header: text.shareLinks.status, align: 'center', width: '6rem' },
              { key: 'ip', header: text.shareLinks.ip, minWidth: '8rem' },
              { key: 'reason', header: text.shareLinks.reason, minWidth: '9rem' },
              { key: 'ua', header: text.shareLinks.userAgent, minWidth: '16rem' }
            ]}
            emptyLabel={text.shareLinks.noLogs}
            emptyTone="neutral"
            emptyIcon={<History size={18} strokeWidth={1.65} />}
            rows={(logs.data?.items || []).map((log) => ({
              key: log.id,
              cells: [
                relativeTime(log.created_at),
                log.success ? <span className="status-pill status-ok">{text.shareLinks.success}</span> : <span className="status-pill status-bad">{text.shareLinks.failure}</span>,
                log.ip || '-',
                log.failure_reason || '-',
                { content: <span className="automation-muted-cell">{log.user_agent || '-'}</span>, title: log.user_agent || undefined }
              ]
            }))}
          />
          <PaginationControls page={logs.data?.page || page} totalPages={logs.data?.total_pages || 1} totalItems={logs.data?.total} onPageChange={setPage} />
        </div>
    </DialogShell>
  );
}

function publicShareURL(link: ShareLinkDTO) {
  if (link.access_url) {
    return link.access_url.startsWith('/') ? `${window.location.origin}${link.access_url}` : link.access_url;
  }
  if (link.share_url) {
    return link.share_url.startsWith('/') ? `${window.location.origin}${link.share_url}` : link.share_url;
  }
  if (link.token && link.access_key) {
    return `${window.location.origin}/share/${encodeURIComponent(link.token)}#key=${encodeURIComponent(link.access_key)}`;
  }
  if (!link.token) return '';
  return `${window.location.origin}/share/${encodeURIComponent(link.token)}`;
}

function isShareLinkActive(link: ShareLinkDTO, nowMs: number) {
  if (link.revoked_at) return false;
  if (link.expires_at) {
    const expiresAt = Date.parse(link.expires_at);
    if (Number.isFinite(expiresAt) && expiresAt <= nowMs) return false;
  }
  return true;
}

function shareStatus(link: ShareLinkDTO, text: ReturnType<typeof useText>, nowMs: number) {
  if (link.revoked_at) return <span className="status-pill status-bad">{text.shareLinks.revoked}</span>;
  if (link.expires_at && new Date(link.expires_at).getTime() <= nowMs) return <span className="status-pill status-warn">{text.shareLinks.expired}</span>;
  return <span className="status-pill status-ok">{text.shareLinks.active}</span>;
}

function formatRemoteProviderBadge(providerKind: string | undefined, isZh: boolean) {
  switch ((providerKind || '').toLowerCase()) {
    case 'gmail_imap':
      return 'Gmail';
    case 'microsoft_graph':
    case 'microsoft_imap':
      return 'Outlook';
    case 'generic_imap':
      return 'IMAP';
    default:
      return isZh ? '远程邮箱' : 'Remote';
  }
}

function shareTarget(link: ShareLinkWithRemote, text: ReturnType<typeof useText>, isZh: boolean) {
  if (link.resource_type === 'remote_connection') {
    const connId = link.remote_connection?.id || link.remote_connection_id;
    const providerLabel = formatRemoteProviderBadge(link.remote_connection?.provider_kind, isZh);
    const meta = [connId ? `#${connId}` : '', link.remote_connection?.display_name || ''].filter(Boolean).join(' · ');
    return (
      <div className="admin-domain-cell">
        <b>{shareTargetText(link, text, isZh)}</b>
        <small className="inline-flex items-center gap-1.5">
          <span className="badge">{providerLabel}</span>
          {meta ? <span>{meta}</span> : null}
        </small>
      </div>
    );
  }
  const detail = link.resource_type === 'mailbox' && link.mailbox_id ? `#${link.mailbox_id}` : '';
  return (
    <div className="admin-domain-cell">
      <b>{shareTargetText(link, text, isZh)}</b>
      {detail && <small>{detail}</small>}
    </div>
  );
}

function shareTargetText(link: ShareLinkWithRemote, text: ReturnType<typeof useText>, isZh: boolean) {
  if (link.resource_type === 'mailbox') {
    return link.mailbox_email || (link.mailbox_id ? `${text.shareLinks.mailbox} #${link.mailbox_id}` : text.shareLinks.mailbox);
  }
  if (link.resource_type === 'remote_connection') {
    const addr = link.remote_connection?.address || link.remote_connection_address;
    if (addr) return addr;
    const connId = link.remote_connection?.id || link.remote_connection_id;
    const fallback = isZh ? '远程邮箱' : 'Remote mailbox';
    return connId ? `${fallback} #${connId}` : fallback;
  }
  return text.shareLinks.unsupportedResource;
}

function formatDateTime(value: string | undefined, empty: string) {
  if (!value) return empty;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString();
}

function toRFC3339(value: string) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

function parseMailboxID(value: string) {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}
