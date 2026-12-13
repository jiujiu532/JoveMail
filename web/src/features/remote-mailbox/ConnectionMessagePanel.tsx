import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ConfirmModal, PaginationControls, SelectDropdown, StatusPill } from '../../components/shared';
import { Button } from '../../components/ui';
import { buildEmailSrcDoc } from '../../lib/emailHtml';
import { isSelfBoundConnection } from '../../lib/remoteFamilies';
import { useText } from '../../locales';
import { useDebouncedValue } from './debounce';
import { resolveLiveMessageBodyMode, resolveRemoteMessageBodyMode } from './messageBodyMode';
import {
  filterPreviewImported,
  filterPreviewLive,
  isPreviewMessageId,
  previewImportedDetail
} from './previewMessages';
import {
  deleteRemoteMessage,
  getRemoteMessage,
  listRemoteLiveMessages,
  listRemoteMessages,
  markRemoteMessageRead,
  pullAllRemoteMessages,
  remoteMailboxKeys,
  syncRemoteConnection,
  type LiveRemoteMessage
} from './remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from './types';

export type MobileMailStage = 'list' | 'detail';

const IMPORTED_PER_PAGE = 20;
const LIVE_PAGE_SIZE = 25;

type Props = {
  connection: RemoteConnection;
  family: RemoteFamily;
  mobileStage: MobileMailStage;
  onMobileStageChange: (stage: MobileMailStage) => void;
  onBackToAccounts?: () => void;
};

function isImapProvider(providerKind: string): boolean {
  return (
    providerKind === 'gmail_imap' ||
    providerKind === 'generic_imap' ||
    providerKind === 'microsoft_imap'
  );
}

function formatListStamp(iso?: string) {
  if (!iso) return '';
  const stamp = new Date(iso);
  if (Number.isNaN(stamp.getTime())) return '';
  const now = new Date();
  const sameDay =
    stamp.getFullYear() === now.getFullYear() &&
    stamp.getMonth() === now.getMonth() &&
    stamp.getDate() === now.getDate();
  return sameDay
    ? stamp.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : stamp.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function PaneEmpty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="remote-pane-empty remote-pane-empty-fill" role="status">
      <p className="remote-pane-empty-title">{title}</p>
      {hint ? <p className="remote-pane-empty-text">{hint}</p> : null}
      {action}
    </div>
  );
}

export function ConnectionMessagePanel({
  connection,
  family,
  mobileStage,
  onMobileStageChange,
  onBackToAccounts
}: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const queryClient = useQueryClient();
  const canManage = isSelfBoundConnection(connection.access_mode);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState<'imported' | 'live'>('imported');
  const [folder, setFolder] = useState('inbox');
  const [searchQ, setSearchQ] = useState('');
  const debouncedSearch = useDebouncedValue(searchQ);
  const [page, setPage] = useState(1);
  const [liveSkip, setLiveSkip] = useState(0);
  const previewAvailable = import.meta.env.DEV;
  const [previewOn, setPreviewOn] = useState(() => previewAvailable);

  useEffect(() => {
    setPage(1);
    setLiveSkip(0);
    setSelectedId(null);
  }, [debouncedSearch, sourceMode, folder, connection.id]);

  const messages = useQuery({
    queryKey: [
      ...remoteMailboxKeys.messages(connection.id),
      sourceMode,
      folder,
      debouncedSearch,
      page,
      liveSkip
    ] as const,
    queryFn: async () => {
      if (sourceMode === 'live') {
        const live = await listRemoteLiveMessages(family, connection.id, {
          folder,
          q: debouncedSearch || undefined,
          skip: liveSkip,
          top: LIVE_PAGE_SIZE
        });
        return {
          kind: 'live' as const,
          items: live.messages,
          source: live.source || ''
        };
      }
      const data = await listRemoteMessages(family, connection.id, {
        q: debouncedSearch || undefined,
        page,
        perPage: IMPORTED_PER_PAGE
      });
      if (Array.isArray(data)) {
        return {
          kind: 'imported' as const,
          items: data,
          page: 1,
          perPage: data.length || IMPORTED_PER_PAGE,
          total: data.length,
          totalPages: 1
        };
      }
      return {
        kind: 'imported' as const,
        items: data.items,
        page: data.page,
        perPage: data.per_page,
        total: data.total,
        totalPages: data.total_pages
      };
    }
  });

  const realList = messages.data?.items ?? [];
  const previewActive =
    previewAvailable && previewOn && !messages.isLoading && !messages.isError && realList.length === 0;

  const previewList = useMemo(() => {
    if (!previewActive) return [];
    return sourceMode === 'live' ? filterPreviewLive(debouncedSearch) : filterPreviewImported(debouncedSearch);
  }, [previewActive, sourceMode, debouncedSearch]);

  const list = previewActive ? previewList : realList;

  useEffect(() => {
    if (!previewActive) {
      if (isPreviewMessageId(selectedId)) setSelectedId(null);
      return;
    }
    const ids = list.map((item) =>
      sourceMode === 'live' ? (item as LiveRemoteMessage).provider_message_id : (item as { id: string }).id
    );
    if (selectedId && ids.includes(selectedId)) return;
    setSelectedId(ids[0] ?? null);
  }, [previewActive, selectedId, list, sourceMode]);

  const detail = useQuery({
    queryKey: remoteMailboxKeys.message(connection.id, selectedId || ''),
    queryFn: () => getRemoteMessage(family, connection.id, selectedId || ''),
    enabled: Boolean(selectedId) && sourceMode === 'imported' && !isPreviewMessageId(selectedId)
  });

  const previewDetail = previewActive && selectedId ? previewImportedDetail(selectedId) : undefined;

  const selectedLive = useMemo(() => {
    if (sourceMode !== 'live' || !selectedId) return null;
    if (previewActive) {
      return (list as LiveRemoteMessage[]).find((item) => item.provider_message_id === selectedId) || null;
    }
    if (!messages.data || messages.data.kind !== 'live') return null;
    return messages.data.items.find((item) => item.provider_message_id === selectedId) || null;
  }, [list, messages.data, previewActive, selectedId, sourceMode]);

  const markRead = useMutation({
    mutationFn: (messageId: string) => markRemoteMessageRead(family, connection.id, messageId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
      if (selectedId) {
        await queryClient.invalidateQueries({
          queryKey: remoteMailboxKeys.message(connection.id, selectedId)
        });
      }
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const removeMessage = useMutation({
    mutationFn: (messageId: string) => deleteRemoteMessage(family, connection.id, messageId),
    onSuccess: async () => {
      toast.success(text.placeholders.deleteLocalCopyDone);
      setPendingDeleteId(null);
      setSelectedId(null);
      onMobileStageChange('list');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const syncNow = useMutation({
    mutationFn: () => syncRemoteConnection(family, connection.id),
    onSuccess: async () => {
      toast.success(text.placeholders.syncDone);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const pullAll = useMutation({
    mutationFn: () => pullAllRemoteMessages(family, connection.id),
    onSuccess: async (result) => {
      const count = String(result.imported);
      toast.success(
        result.stopped_reason
          ? text.placeholders.pullAllStopped.replace('{count}', count)
          : text.placeholders.pullAllDone.replace('{count}', count)
      );
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const importedDetail = previewDetail ?? detail.data;
  const selectedBodyMode = importedDetail ? resolveRemoteMessageBodyMode(importedDetail) : 'empty';
  const liveBodyMode = selectedLive ? resolveLiveMessageBodyMode(selectedLive) : 'empty';
  const liveSource = messages.data?.kind === 'live' ? messages.data.source : '';
  const liveIsImap = (liveSource || '').toLowerCase() === 'imap' || isImapProvider(connection.provider_kind);
  const importedTotalPages =
    messages.data?.kind === 'imported' ? Math.max(1, messages.data.totalPages || 1) : 1;
  const liveHasMore =
    sourceMode === 'live' && messages.data?.kind === 'live' && messages.data.items.length >= LIVE_PAGE_SIZE;
  const liveHasPrev = liveSkip > 0;
  const noSubject = text.common.noSubject;
  const liveBodyTitle = rm.liveBodyTitle;
  const importedBodyTitle = rm.importedBodyTitle;
  const showImportedPager = sourceMode === 'imported' && !previewActive && list.length > 0;
  const showLivePager =
    sourceMode === 'live' && !previewActive && (liveHasPrev || liveHasMore || realList.length > 0);

  const setPreview = (next: boolean) => {
    setPreviewOn(next);
    if (!next) {
      setSelectedId(null);
      onMobileStageChange('list');
    }
  };

  const previewToggle = previewAvailable ? (
    <Button variant="ghost" size="sm" onClick={() => setPreview(!previewOn)}>
      {previewActive ? rm.previewHide : rm.previewShow}
    </Button>
  ) : null;

  return (
    <section
      className="remote-mail-workspace"
      data-mobile-stage={mobileStage}
      data-preview={previewActive ? 'on' : 'off'}
      aria-label={rm.mailAria.replace('{address}', connection.address)}
    >
      <div className="remote-mail-list-pane">
        <div className="remote-pane-header">
          {onBackToAccounts ? (
            <Button variant="ghost" size="sm" leadingIcon={<ArrowLeft size={14} />} onClick={onBackToAccounts}>
              {rm.backToConnections}
            </Button>
          ) : null}
          <div className="remote-pane-header-copy">
            <div className="automation-primary-cell">{connection.address}</div>
          </div>
        </div>

        <div className="remote-mail-toolbar">
          <SelectDropdown
            size="sm"
            className="remote-mail-toolbar-select"
            value={sourceMode}
            ariaLabel={rm.sourceAria}
            options={[
              { value: 'imported', label: rm.sourceImported },
              { value: 'live', label: rm.sourceLive }
            ]}
            onChange={(nextMode) => {
              setSourceMode(nextMode as 'imported' | 'live');
              setSelectedId(null);
            }}
          />
          {sourceMode === 'live' ? (
            <SelectDropdown
              size="sm"
              className="remote-mail-toolbar-select"
              value={folder}
              ariaLabel={rm.folderAria}
              options={[
                { value: 'inbox', label: 'Inbox' },
                { value: 'junk', label: 'Junk' },
                { value: 'deleted', label: 'Deleted' },
                { value: 'all', label: 'All' }
              ]}
              onChange={setFolder}
            />
          ) : null}
          <input
            className="input-control min-w-[10rem] flex-1"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder={rm.mailSearchPlaceholder}
            aria-label={rm.mailSearchAria}
          />
          <Button
            variant="secondary"
            size="sm"
            loading={syncNow.isPending}
            title={text.placeholders.syncHint}
            onClick={() => syncNow.mutate()}
          >
            {text.placeholders.syncNew}
          </Button>
          {canManage ? (
            <Button
              variant="secondary"
              size="sm"
              loading={pullAll.isPending}
              title={text.placeholders.pullAllHint}
              onClick={() => pullAll.mutate()}
            >
              {text.placeholders.pullAll}
            </Button>
          ) : null}
        </div>

        {previewActive ? (
          <div className="remote-preview-banner" role="status">
            <span>{rm.previewBanner}</span>
            {previewToggle}
          </div>
        ) : null}

        <div className="remote-pane-body">
          {messages.isError ? (
            <PaneEmpty title={messages.error.message} />
          ) : messages.isLoading ? (
            <PaneEmpty title={text.common.loading} />
          ) : list.length === 0 ? (
            <PaneEmpty
              title={sourceMode === 'live' ? rm.emptyLiveTitle : rm.emptyImportedTitle}
              hint={sourceMode === 'live' ? rm.emptyLiveHint : rm.emptyImportedHint}
              action={previewOn ? undefined : previewToggle}
            />
          ) : (
            <ul className="remote-message-list">
              {list.map((item) => {
                const isLive = sourceMode === 'live';
                const id = isLive ? (item as LiveRemoteMessage).provider_message_id : (item as { id: string }).id;
                const subject = item.subject;
                const fromName = 'from_name' in item ? item.from_name : undefined;
                const from = item.from_address;
                const seen = isLive ? (item as LiveRemoteMessage).is_read : Boolean((item as { seen?: boolean }).seen);
                const stamp = isLive
                  ? (item as LiveRemoteMessage).received_at
                  : (item as { created_at?: string }).created_at;
                const preview = 'preview' in item ? item.preview : '';
                return (
                  <li key={id}>
                    <button
                      type="button"
                      className={`remote-message-item ${selectedId === id ? 'is-active' : ''} ${seen ? '' : 'is-unread'}`}
                      onClick={() => {
                        setSelectedId(id);
                        onMobileStageChange('detail');
                        if (!previewActive && !isLive && !seen) markRead.mutate(id);
                      }}
                    >
                      <div className="remote-message-item-top">
                        <span className="remote-message-from">{fromName || from}</span>
                        {stamp ? <time className="remote-message-stamp">{formatListStamp(stamp)}</time> : null}
                      </div>
                      <div className="remote-message-item-mid">
                        <span className="remote-message-subject">{subject || noSubject}</span>
                        <StatusPill ok={seen}>{seen ? rm.read : rm.unread}</StatusPill>
                      </div>
                      {preview ? <div className="remote-message-preview">{preview}</div> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {showImportedPager ? (
          <div className="remote-pane-pager">
            <PaginationControls page={page} totalPages={importedTotalPages} onPageChange={setPage} />
          </div>
        ) : null}

        {showLivePager ? (
          <div className="remote-pane-pager remote-live-pager flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={!liveHasPrev || messages.isFetching}
              onClick={() => setLiveSkip((value) => Math.max(0, value - LIVE_PAGE_SIZE))}
            >
              {rm.prevPage}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!liveHasMore || messages.isFetching}
              onClick={() => setLiveSkip((value) => value + LIVE_PAGE_SIZE)}
            >
              {rm.nextPage}
            </Button>
            <span className="automation-muted-cell">
              {rm.liveOffset.replace('{skip}', String(liveSkip))}
              {liveSource ? ` · ${liveSource}` : ''}
              {rm.liveNoTotal}
            </span>
          </div>
        ) : null}
      </div>

      <div className="remote-mail-detail-pane">
        <div className="remote-pane-header remote-pane-header-mobile">
          <Button
            variant="ghost"
            size="sm"
            leadingIcon={<ArrowLeft size={14} />}
            onClick={() => onMobileStageChange('list')}
          >
            {rm.mailList}
          </Button>
        </div>

        {!selectedId ? (
          <PaneEmpty title={rm.pickMessageTitle} hint={rm.pickMessageHint} />
        ) : sourceMode === 'live' ? (
          selectedLive ? (
            <article className="remote-message-detail">
              <header className="remote-message-detail-header">
                <div className="min-w-0">
                  <h3>{selectedLive.subject || noSubject}</h3>
                  <p>
                    {selectedLive.from_name
                      ? `${selectedLive.from_name} <${selectedLive.from_address}>`
                      : selectedLive.from_address}
                  </p>
                  <p className="automation-muted-cell">
                    {rm.liveMeta.replace('{folder}', selectedLive.folder)}
                    {selectedLive.has_attachments ? ` · ${rm.hasAttachments}` : ''}
                    {liveIsImap ? ` · ${rm.imapReadonly}` : ` · ${rm.graphSnapshot}`}
                    {selectedLive.received_at ? ` · ${formatListStamp(selectedLive.received_at)}` : ''}
                  </p>
                  <p className="automation-hint">{rm.liveNoWriteback}</p>
                </div>
              </header>
              {liveBodyMode === 'html' ? (
                <iframe
                  className="remote-message-frame"
                  title={selectedLive.subject || liveBodyTitle}
                  aria-label={selectedLive.subject || liveBodyTitle}
                  sandbox="allow-downloads"
                  referrerPolicy="no-referrer"
                  srcDoc={buildEmailSrcDoc(selectedLive.body_html || '')}
                />
              ) : liveBodyMode === 'text' ? (
                <pre className="remote-message-body">
                  {(selectedLive.body_text || selectedLive.preview || '').trim() || rm.noBodyText}
                </pre>
              ) : (
                <PaneEmpty title={rm.noBody} />
              )}
            </article>
          ) : (
            <PaneEmpty title={rm.liveNotFound} />
          )
        ) : previewActive && !previewDetail ? (
          <PaneEmpty title={rm.liveNotFound} />
        ) : !previewActive && detail.isError ? (
          <PaneEmpty title={detail.error.message} />
        ) : !previewActive && (detail.isLoading || !detail.data) ? (
          <PaneEmpty title={text.common.loading} />
        ) : importedDetail ? (
          <article className="remote-message-detail">
            <header className="remote-message-detail-header">
              <div className="min-w-0">
                <h3>{importedDetail.subject || noSubject}</h3>
                <p>
                  {importedDetail.from_name
                    ? `${importedDetail.from_name} <${importedDetail.from_address}>`
                    : importedDetail.from_address}
                </p>
                <p className="automation-muted-cell">
                  {rm.recipientPrefix.replace('{recipient}', importedDetail.recipient)}
                  {importedDetail.created_at ? ` · ${formatListStamp(importedDetail.created_at)}` : ''}
                </p>
              </div>
              {canManage && sourceMode === 'imported' && !previewActive ? (
                <Button
                  variant="ghost"
                  size="sm"
                  leadingIcon={<Trash2 size={14} />}
                  disabled={removeMessage.isPending}
                  onClick={() => setPendingDeleteId(importedDetail.id)}
                >
                  {text.placeholders.deleteLocalCopy}
                </Button>
              ) : null}
            </header>
            {selectedBodyMode === 'html' ? (
              <iframe
                className="remote-message-frame"
                title={importedDetail.subject || importedBodyTitle}
                aria-label={importedDetail.subject || importedBodyTitle}
                sandbox="allow-downloads"
                referrerPolicy="no-referrer"
                srcDoc={buildEmailSrcDoc(importedDetail.html_content || '')}
              />
            ) : selectedBodyMode === 'text' ? (
              <pre className="remote-message-body">{importedDetail.text_content}</pre>
            ) : (
              <PaneEmpty title={rm.noBody} />
            )}
          </article>
        ) : (
          <PaneEmpty title={text.common.loading} />
        )}
      </div>

      <ConfirmModal
        open={Boolean(pendingDeleteId)}
        title={text.placeholders.deleteLocalCopy}
        description={text.placeholders.deleteLocalCopyDesc}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={removeMessage.isPending}
        onCancel={() => setPendingDeleteId(null)}
        onConfirm={() => {
          if (pendingDeleteId) removeMessage.mutate(pendingDeleteId);
        }}
      />
    </section>
  );
}
