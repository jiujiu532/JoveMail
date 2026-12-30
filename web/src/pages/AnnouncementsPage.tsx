import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Eye,
  Megaphone,
  Plus,
  SearchX,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { AdminAnnouncement, AdminAnnouncementPage } from '../api';
import { api, postJSON } from '../api';
import { relativeTime } from '../lib/display';
import { notifySuccess, runDeleteRowsEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { useSessionUser } from '../hooks/useSessionUser';
import { useTableUrlState } from '../hooks/useTableUrlState';
import { useTableViewPreferences } from '../hooks/useTableViewPreferences';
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
} from '../components/shared';
import type {
  DataTableColumn,
  DataTableSortState,
  DataWorkbenchStatItem,
} from '../components/shared';
import { Button } from '../components/ui';
import { simpleMarkdownToHTML } from '../lib/markdown';
import '../styles/admin.css';
import '../styles/data-workspace.css';

const ANNOUNCEMENT_SORT_KEYS = ['created_at', 'reader_count', 'title', 'id'] as const;
type AnnouncementSortKey = (typeof ANNOUNCEMENT_SORT_KEYS)[number];

const SORT_KEY_TO_COLUMN_KEY: Record<AnnouncementSortKey, string> = {
  created_at: 'created',
  reader_count: 'readers',
  title: 'title',
  id: 'title',
};

const COLUMN_KEY_TO_SORT_KEY: Record<string, AnnouncementSortKey> = {
  created: 'created_at',
  readers: 'reader_count',
  title: 'title',
};

function defaultAnnouncementSortDirection(sortKey: AnnouncementSortKey): 'asc' | 'desc' {
  if (sortKey === 'title') return 'asc';
  return 'desc';
}

export function announcementErrorMessage(message: string, text: ReturnType<typeof useText>) {
  if (message === 'title is required' || message === 'Title is required')
    return text.announcements.titleRequired;
  if (message === 'content is required') return text.announcements.contentRequired;
  return message || text.announcements.createError;
}

export function AnnouncementsPage() {
  const queryClient = useQueryClient();
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const sessionUser = useSessionUser();
  const accountScope = sessionUser?.id != null ? `u${sessionUser.id}` : 'anon';

  const [createOpen, setCreateOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [preview, setPreview] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<{
    announcement: AdminAnnouncement;
    row: HTMLElement | null;
  } | null>(null);
  const createButtonRef = useRef<HTMLButtonElement | null>(null);
  const tableSectionRef = useRef<HTMLElement | null>(null);

  const urlState = useTableUrlState({
    defaultPageSize: DEFAULT_STANDARD_PAGE_SIZE,
    pageSizeOptions: STANDARD_PAGE_SIZE_OPTIONS,
    defaultSearch: '',
    searchParam: 'q',
    createdFromParam: 'created_from',
    createdBeforeParam: 'created_before',
    sortParam: 'sort',
    directionParam: 'direction',
    defaultSort: 'created_at',
    defaultDirection: 'desc',
    sortOptions: ANNOUNCEMENT_SORT_KEYS,
  });

  const { page, pageSize, search } = urlState;
  const sortKey: AnnouncementSortKey = ANNOUNCEMENT_SORT_KEYS.includes(
    urlState.sort as AnnouncementSortKey
  )
    ? (urlState.sort as AnnouncementSortKey)
    : 'created_at';
  const tableSortState = useMemo<DataTableSortState>(
    () => ({
      key: SORT_KEY_TO_COLUMN_KEY[sortKey],
      direction: urlState.direction,
    }),
    [sortKey, urlState.direction]
  );

  const hasActiveQuery =
    Boolean(search.trim()) ||
    Boolean(urlState.timeRange) ||
    urlState.missingSearchKeyword ||
    urlState.queryScopeDegraded;

  const handleResetAll = () => {
    urlState.resetAll({ keepPageSize: true });
    setResetVersion((v) => v + 1);
  };

  const announcements = useQuery({
    queryKey: [
      ...queryKeys.admin.announcementsRoot,
      accountScope,
      page,
      pageSize,
      search.trim(),
      urlState.createdFrom,
      urlState.createdBefore,
      sortKey,
      urlState.direction,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        page: String(page),
        per_page: String(pageSize),
        sort: sortKey,
        direction: urlState.direction,
      });
      if (search.trim()) params.set('q', search.trim());
      if (urlState.createdFrom) params.set('created_from', urlState.createdFrom);
      if (urlState.createdBefore) params.set('created_before', urlState.createdBefore);
      return api<AdminAnnouncementPage>(`/api/admin/announcements?${params.toString()}`, {
        signal,
      });
    },
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (announcements.isFetching || announcements.isError || !announcements.data) return;
    const lastValidPage = Math.max(1, announcements.data.total_pages || 1);
    if (page > lastValidPage) {
      urlState.clampPage(lastValidPage);
    }
  }, [announcements.data, announcements.isError, announcements.isFetching, page, urlState]);

  const closeCreateModal = () => {
    if (createAnnouncement.isPending) return;
    setCreateOpen(false);
    setPreview(false);
  };

  const createAnnouncement = useMutation({
    mutationFn: () => {
      if (!title.trim()) throw new Error(text.announcements.titleRequired);
      if (!content.trim()) throw new Error(text.announcements.contentRequired);
      return postJSON<AdminAnnouncement>('/api/admin/announcements', {
        title: title.trim(),
        content: content.trim(),
      });
    },
    onSuccess: () => {
      setTitle('');
      setContent('');
      setPreview(false);
      setCreateOpen(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.announcementsRoot });
      void queryClient.invalidateQueries({ queryKey: ['announcements'] });
      void queryClient.invalidateQueries({ queryKey: ['announcements-unread-count'] });
      notifySuccess(text.announcements.created, { origin: createButtonRef.current });
    },
    onError: (error) => toast.error(announcementErrorMessage(error.message, text)),
  });

  const deleteAnnouncement = useMutation({
    mutationFn: (target: { announcement: AdminAnnouncement; row: HTMLElement | null }) =>
      api(`/api/admin/announcements/${target.announcement.id}`, { method: 'DELETE' }),
    onSuccess: async (_, target) => {
      setDeleteTarget(null);
      await runDeleteRowsEffect([target.announcement.id], {
        singleTarget: target.row,
        scope: tableSectionRef.current,
      });
      queryClient.setQueriesData<AdminAnnouncementPage>(
        { queryKey: queryKeys.admin.announcementsRoot },
        (old) => {
          if (!old || !Array.isArray(old.items)) return old;
          const nextItems = old.items.filter((a) => a.id !== target.announcement.id);
          const removed = old.items.length - nextItems.length;
          return {
            ...old,
            items: nextItems,
            total: Math.max(0, (old.total ?? nextItems.length) - removed),
          };
        }
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.announcementsRoot });
      void queryClient.invalidateQueries({ queryKey: ['announcements'] });
      void queryClient.invalidateQueries({ queryKey: ['announcements-unread-count'] });
      notifySuccess(text.announcements.deleted, { burst: false });
    },
    onError: (error) => toast.error(error.message),
  });

  const handleDelete = (ann: AdminAnnouncement, triggerEl?: HTMLElement | null) => {
    const row =
      (triggerEl?.closest('tr, .data-table-mobile-card') as HTMLElement | null) ??
      (tableSectionRef.current
        ?.querySelector(`[data-announcement-id="${ann.id}"]`)
        ?.closest('tr, .data-table-mobile-card') as HTMLElement | null) ??
      null;
    setDeleteTarget({ announcement: ann, row });
  };

  const columns = useMemo<DataTableColumn[]>(
    () => [
      {
        key: 'title',
        header: text.announcements.title,
        minWidth: '18rem',
        hideable: false,
        sortable: true,
        mobileTitle: true,
      },
      {
        key: 'created',
        header: text.common.createdAt,
        width: '8.5rem',
        sortable: true,
        mobileSubtitle: true,
      },
      {
        key: 'readers',
        header: text.announcements.read,
        align: 'right',
        width: '8rem',
        sortable: true,
        mobilePriority: 1,
      },
      {
        key: 'actions',
        role: 'actions',
        header: text.domains.actions,
        align: 'right',
        width: '9.5rem',
        hideable: false,
      },
    ],
    [text]
  );

  const viewPrefs = useTableViewPreferences({
    tableId: 'admin-announcements',
    mode: 'admin',
    userId: sessionUser?.id ?? null,
    schemaVersion: 1,
    columns,
    defaultDensity: 'default',
  });

  const items = announcements.data?.items ?? [];
  const summary = announcements.data?.summary;
  const statsUnavailable = announcements.isError || (announcements.isLoading && !announcements.data);
  const isRefreshing =
    announcements.isFetching && !announcements.isLoading && Boolean(announcements.data);

  const statItems = useMemo<DataWorkbenchStatItem[]>(
    () => [
      {
        key: 'total',
        label: isZh ? '总公告' : 'Total',
        value: statsUnavailable ? null : (summary?.total ?? announcements.data?.total ?? null),
        tone: 'neutral',
      },
      {
        key: 'read_records',
        label: isZh ? '累计已读人次' : 'Read records',
        value: statsUnavailable || !summary ? null : summary.read_records,
        tone: 'good',
      },
    ],
    [announcements.data?.total, isZh, statsUnavailable, summary]
  );

  const deletingAnnouncementId = deleteAnnouncement.isPending
    ? deleteAnnouncement.variables?.announcement.id
    : null;

  const rows = items.map((ann) => ({
    key: ann.id,
    cells: [
      <div className="admin-domain-cell">
        <b>{ann.title}</b>
        <small>
          {ann.content.slice(0, 80)}
          {ann.content.length > 80 ? '...' : ''}
        </small>
      </div>,
      relativeTime(ann.created_at),
      text.announcements.readerCount.replace('{count}', String(ann.reader_count ?? 0)),
      <div className="table-actions" data-announcement-id={ann.id}>
        <button
          type="button"
          className="btn-ghost"
          onClick={(event) => handleDelete(ann, event.currentTarget)}
          disabled={deletingAnnouncementId === ann.id}
          aria-label={text.announcements.deleteAnnouncement}
        >
          <Trash2 size={14} aria-hidden="true" />
          {text.announcements.deleteAnnouncement}
        </button>
      </div>,
    ],
  }));

  const handleSortSelect = (next: string) => {
    const nextKey: AnnouncementSortKey = ANNOUNCEMENT_SORT_KEYS.includes(
      next as AnnouncementSortKey
    )
      ? (next as AnnouncementSortKey)
      : 'created_at';
    urlState.setSort(nextKey, defaultAnnouncementSortDirection(nextKey), { resetPage: true });
  };

  const handleToggleSortDirection = () => {
    const nextDirection = urlState.direction === 'asc' ? 'desc' : 'asc';
    urlState.setSort(sortKey, nextDirection, { resetPage: true });
  };

  const isNonDefaultSort = sortKey !== 'created_at' || urlState.direction !== 'desc';
  const effectivePage = announcements.isError ? 1 : announcements.data?.page || page;
  const effectiveTotalPages = announcements.isError
    ? 1
    : Math.max(1, announcements.data?.total_pages || 1);
  const effectiveTotalItems = announcements.isError
    ? undefined
    : summary?.total ?? announcements.data?.total;

  return (
    <div className="admin-page admin-ledger-stack dwb-workspace" id="admin-announcements">
      <DataWorkbenchToolbar
        ariaLabel={text.announcements.listTitle}
        scopeNotice={{
          missingSearchKeyword: urlState.missingSearchKeyword,
          queryScopeDegraded: urlState.queryScopeDegraded,
          onConfirmBroadenedScope: urlState.confirmBroadenedScope,
        }}
        timeRange={
          <DateTimeRangePicker
            value={urlState.timeRange}
            onChange={(nextRange) => urlState.setTimeRange(nextRange)}
            ariaLabel={isZh ? '按公告发布时间筛选' : 'Filter by announcement publish time'}
          />
        }
        search={{
          value: search,
          onSubmit: (nextKeyword) => urlState.setSearch(nextKeyword),
          resetVersion,
          placeholder: isZh
            ? '搜索公告标题或公告 ID...'
            : 'Search announcement title or ID...',
          ariaLabel: isZh ? '搜索公告标题或 ID' : 'Search announcement title or ID',
        }}
        hasActiveFilters={hasActiveQuery}
        onReset={handleResetAll}
        resetLabel={text.common.reset}
        primaryAction={
          <Button
            variant="primary"
            size="sm"
            type="button"
            leadingIcon={<Plus size={14} aria-hidden="true" />}
            onClick={() => setCreateOpen(true)}
          >
            {text.announcements.createAnnouncement}
          </Button>
        }
        stats={statItems}
        statsAriaLabel={isZh ? '公告统计摘要' : 'Announcement summary'}
        statsUnavailable={statsUnavailable}
        statsUnavailableLabel={isZh ? '公告统计不可用' : 'Announcement stats unavailable'}
        statsExtra={<InfoTip wide text={text.announcements.createHint} />}
        refreshing={isRefreshing}
        sortControl={
          <div className="inline-flex items-center gap-1">
            <SelectDropdown
              size="sm"
              align="end"
              className={`console-toolbar-select${isNonDefaultSort ? ' is-active' : ''}`}
              value={sortKey}
              ariaLabel={isZh ? '公告排序方式' : 'Sort announcements'}
              onChange={handleSortSelect}
              options={[
                { value: 'created_at', label: isZh ? '按发布时间' : 'By publish time' },
                { value: 'reader_count', label: isZh ? '按已读人数' : 'By readers' },
                { value: 'title', label: isZh ? '按标题' : 'By title' },
                { value: 'id', label: isZh ? '按公告 ID' : 'By ID' },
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
          void announcements.refetch();
        }}
        refreshDisabled={announcements.isLoading}
        refreshLabel={text.common.refresh}
      />

      <section className="console-list-table-box" ref={tableSectionRef}>
        <DataTable
          ariaLabel={text.announcements.listTitle}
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
              mapped === sortKey ? nextSort.direction : defaultAnnouncementSortDirection(mapped);
            urlState.setSort(mapped, nextDirection, { resetPage: true });
          }}
          emptyLabel={text.announcements.noAnnouncements}
          emptyTone={hasActiveQuery ? 'neutral' : 'accent'}
          emptyIcon={
            hasActiveQuery ? (
              <SearchX size={18} strokeWidth={1.65} />
            ) : (
              <Megaphone size={18} strokeWidth={1.65} />
            )
          }
          emptyDescription={
            hasActiveQuery
              ? isZh
                ? '当前搜索或发布时间筛选条件下没有匹配的公告。'
                : 'No announcements match the current search or time filters.'
              : text.announcements.createHint
          }
          emptyAction={
            hasActiveQuery ? (
              <button className="btn-ghost" type="button" onClick={handleResetAll}>
                {text.common.reset}
              </button>
            ) : undefined
          }
          loading={announcements.isLoading}
          refreshing={isRefreshing}
          loadingLabel={text.common.loading}
          error={announcements.isError}
          errorLabel={
            announcements.error instanceof Error && announcements.error.message
              ? announcements.error.message
              : text.announcements.noAnnouncements
          }
          retryLabel={text.common.retry}
          retryPending={announcements.isFetching}
          onRetry={() => {
            void announcements.refetch();
          }}
          columns={columns}
          rows={rows}
        />
      </section>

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
          disabled={announcements.isError}
        />
      </div>

      {createOpen ? (
        <DialogShell
          className="modal-panel automation-log-modal"
          titleId="admin-announcement-create-title"
          descriptionId="admin-announcement-create-desc"
          onClose={closeCreateModal}
        >
          <div className="modal-header">
            <div>
              <h2 id="admin-announcement-create-title">{text.announcements.newAnnouncement}</h2>
              <p id="admin-announcement-create-desc">{text.announcements.createHint}</p>
            </div>
            <IconButton title={text.common.close} onClick={closeCreateModal}>
              <X size={16} />
            </IconButton>
          </div>
          <div className="automation-modal-body">
            <div className="admin-announcement-form">
              <label className="grid gap-1 text-sm">
                <span className="text-[var(--muted)]">{text.announcements.titlePlaceholder}</span>
                <input
                  className="input"
                  type="text"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={text.announcements.titlePlaceholder}
                />
              </label>
              <label className="grid gap-1 text-sm">
                <span className="text-[var(--muted)]">{text.announcements.content}</span>
                <textarea
                  className="input-textarea"
                  rows={6}
                  value={content}
                  onChange={(event) => setContent(event.target.value)}
                  placeholder={text.announcements.contentPlaceholder}
                />
              </label>
              <div className="admin-announcement-actions">
                <button
                  className="btn-ghost"
                  type="button"
                  onClick={() => setPreview((v) => !v)}
                  disabled={!content.trim()}
                  aria-label={text.announcements.preview}
                >
                  <Eye size={14} aria-hidden="true" />
                  {text.announcements.preview}
                </button>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={closeCreateModal}
                    disabled={createAnnouncement.isPending}
                  >
                    {text.common.cancel}
                  </Button>
                  <Button
                    ref={createButtonRef}
                    variant="primary"
                    size="sm"
                    type="button"
                    leadingIcon={<Megaphone size={14} aria-hidden="true" />}
                    loading={createAnnouncement.isPending}
                    onClick={() => createAnnouncement.mutate()}
                    disabled={!title.trim() || !content.trim() || createAnnouncement.isPending}
                    aria-label={text.announcements.createAnnouncement}
                  >
                    {createAnnouncement.isPending
                      ? text.common.loading
                      : text.announcements.createAnnouncement}
                  </Button>
                </div>
              </div>
              {preview && content.trim() && (
                <div className="admin-announcement-preview">
                  <div
                    className="message-center-markdown"
                    dangerouslySetInnerHTML={{ __html: simpleMarkdownToHTML(content) }}
                  />
                </div>
              )}
            </div>
          </div>
        </DialogShell>
      ) : null}

      <ConfirmModal
        open={deleteTarget !== null}
        title={text.announcements.deleteAnnouncement}
        description={
          deleteTarget
            ? `${text.announcements.deleteConfirm}\n\n${deleteTarget.announcement.title}`
            : ''
        }
        confirmText={text.announcements.deleteAnnouncement}
        cancelText={text.common.cancel}
        danger
        confirmLoading={deleteAnnouncement.isPending}
        onConfirm={() => {
          if (!deleteTarget) return;
          return deleteAnnouncement.mutateAsync(deleteTarget);
        }}
        onCancel={() => {
          if (!deleteAnnouncement.isPending) setDeleteTarget(null);
        }}
      />
    </div>
  );
}
