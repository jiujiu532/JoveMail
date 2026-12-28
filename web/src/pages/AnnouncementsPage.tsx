import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Eye, Megaphone, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import type { AdminAnnouncement } from '../api';
import { api, postJSON } from '../api';
import { relativeTime } from '../lib/display';
import { notifySuccess, runDeleteRowsEffect } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import { ConfirmModal, DataTable } from '../components/shared';
import { Button } from '../components/ui';
import { simpleMarkdownToHTML } from '../lib/markdown';
import '../styles/admin.css';

export function announcementErrorMessage(message: string, text: ReturnType<typeof useText>) {
  if (message === 'title is required' || message === 'Title is required') return text.announcements.titleRequired;
  if (message === 'content is required') return text.announcements.contentRequired;
  return message || text.announcements.createError;
}

export function AnnouncementsPage() {
  const queryClient = useQueryClient();
  const text = useText();

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [preview, setPreview] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ announcement: AdminAnnouncement; row: HTMLElement | null } | null>(null);
  const createButtonRef = useRef<HTMLButtonElement | null>(null);
  const tableSectionRef = useRef<HTMLElement | null>(null);

  const announcements = useQuery({
    queryKey: queryKeys.admin.announcements,
    queryFn: () => api<AdminAnnouncement[]>('/api/admin/announcements'),
    retry: false
  });

  const createAnnouncement = useMutation({
    mutationFn: () => {
      if (!title.trim()) throw new Error(text.announcements.titleRequired);
      if (!content.trim()) throw new Error(text.announcements.contentRequired);
      return postJSON<AdminAnnouncement>('/api/admin/announcements', {
        title: title.trim(),
        content: content.trim()
      });
    },
    onSuccess: () => {
      setTitle('');
      setContent('');
      setPreview(false);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.announcements });
      queryClient.invalidateQueries({ queryKey: ['announcements'] });
      queryClient.invalidateQueries({ queryKey: ['announcements-unread-count'] });
      notifySuccess(text.announcements.created, { origin: createButtonRef.current });
    },
    onError: (error) => toast.error(announcementErrorMessage(error.message, text))
  });

  const deleteAnnouncement = useMutation({
    mutationFn: (target: { announcement: AdminAnnouncement; row: HTMLElement | null }) =>
      api(`/api/admin/announcements/${target.announcement.id}`, { method: 'DELETE' }),
    onSuccess: async (_, target) => {
      setDeleteTarget(null);
      await runDeleteRowsEffect([target.announcement.id], {
        singleTarget: target.row,
        scope: tableSectionRef.current
      });
      queryClient.setQueryData<AdminAnnouncement[]>(queryKeys.admin.announcements, (old) =>
        (old || []).filter((a) => a.id !== target.announcement.id)
      );
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.announcements });
      queryClient.invalidateQueries({ queryKey: ['announcements'] });
      queryClient.invalidateQueries({ queryKey: ['announcements-unread-count'] });
      notifySuccess(text.announcements.deleted, { burst: false });
    },
    onError: (error) => toast.error(error.message)
  });

  const handleDelete = (ann: AdminAnnouncement, triggerEl?: HTMLElement | null) => {
    const row = (triggerEl?.closest('tr, .data-table-mobile-card') as HTMLElement | null)
      ?? (tableSectionRef.current?.querySelector(`[data-announcement-id="${ann.id}"]`)?.closest('tr, .data-table-mobile-card') as HTMLElement | null)
      ?? null;
    setDeleteTarget({ announcement: ann, row });
  };

  const deletingAnnouncementId = deleteAnnouncement.isPending ? deleteAnnouncement.variables?.announcement.id : null;
  const rows = (announcements.data || []).map((ann) => ({
    key: ann.id,
    cells: [
      <div className="admin-domain-cell">
        <b>{ann.title}</b>
        <small>{ann.content.slice(0, 80)}{ann.content.length > 80 ? '...' : ''}</small>
      </div>,
      relativeTime(ann.created_at),
      text.announcements.readerCount.replace('{count}', String(ann.reader_count ?? 0)),
      <div className="table-actions" data-announcement-id={ann.id}>
        <button
          className="btn-ghost"
          onClick={(event) => handleDelete(ann, event.currentTarget)}
          disabled={deletingAnnouncementId === ann.id}
          aria-label={text.announcements.deleteAnnouncement}
        >
          <Trash2 size={14} aria-hidden="true" />
          {text.announcements.deleteAnnouncement}
        </button>
      </div>
    ]
  }));

  return (
    <div className="admin-page grid gap-4">
      <section className="panel">
        <div className="panel-header admin-panel-header">
          <div>
            <h2>{text.announcements.newAnnouncement}</h2>
          </div>
        </div>

        {/* 公告发布表单遵循单栏 740px 收敛宽度与唯一实心主按钮 */}
        <div className="admin-announcement-form max-w-[46.25rem]">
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
              {createAnnouncement.isPending ? text.common.loading : text.announcements.createAnnouncement}
            </Button>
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
      </section>

      <section className="panel" ref={tableSectionRef}>
        <div className="panel-header admin-panel-header">
          <div>
            <h2>{text.announcements.listTitle}</h2>
          </div>
        </div>

        <DataTable
          ariaLabel={text.announcements.listTitle}
          emptyLabel={text.announcements.noAnnouncements}
          emptyIcon={<Megaphone size={18} strokeWidth={1.65} />}
          emptyDescription={text.announcements.createHint}
          loading={announcements.isLoading}
          loadingLabel={text.common.loading}
          error={announcements.isError}
          errorLabel={announcements.error instanceof Error && announcements.error.message ? announcements.error.message : text.announcements.noAnnouncements}
          retryLabel={text.common.retry}
          retryPending={announcements.isFetching}
          onRetry={() => announcements.refetch()}
          columns={[
            { key: 'title', header: text.announcements.title, minWidth: '18rem' },
            { key: 'created', header: text.common.createdAt, width: '8rem' },
            { key: 'readers', header: text.announcements.read, align: 'right', width: '8rem' },
            { key: 'actions', role: 'actions', header: text.domains.actions, align: 'right', width: '10rem' }
          ]}
          rows={rows}
        />
      </section>
      <ConfirmModal
        open={deleteTarget !== null}
        title={text.announcements.deleteAnnouncement}
        description={deleteTarget ? `${text.announcements.deleteConfirm}\n\n${deleteTarget.announcement.title}` : ''}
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
