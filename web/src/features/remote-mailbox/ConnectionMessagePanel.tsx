import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmModal, EmptyState, PaginationControls, StatusPill } from '../../components/shared';
import { Button } from '../../components/ui';
import { buildEmailSrcDoc } from '../../lib/emailHtml';
import { isSelfBoundConnection } from '../../lib/remoteFamilies';
import { useText } from '../../locales';
import { useDebouncedValue } from './debounce';
import { resolveLiveMessageBodyMode, resolveRemoteMessageBodyMode } from './messageBodyMode';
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

  const detail = useQuery({
    queryKey: remoteMailboxKeys.message(connection.id, selectedId || ''),
    queryFn: () => getRemoteMessage(family, connection.id, selectedId || ''),
    enabled: Boolean(selectedId) && sourceMode === 'imported'
  });

  const selectedLive = useMemo(() => {
    if (sourceMode !== 'live' || !messages.data || messages.data.kind !== 'live' || !selectedId) return null;
    return messages.data.items.find((item) => item.provider_message_id === selectedId) || null;
  }, [messages.data, selectedId, sourceMode]);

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

  const list = messages.data?.items ?? [];
  const selectedBodyMode = detail.data ? resolveRemoteMessageBodyMode(detail.data) : 'empty';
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

  return (
    <section
      className="remote-mail-workspace"
      data-mobile-stage={mobileStage}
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
          <select
            className="select-control"
            value={sourceMode}
            onChange={(e) => {
              setSourceMode(e.target.value as 'imported' | 'live');
              setSelectedId(null);
            }}
            aria-label={rm.sourceAria}
          >
            <option value="imported">{rm.sourceImported}</option>
            <option value="live">{rm.sourceLive}</option>
          </select>
          {sourceMode === 'live' ? (
            <select
              className="select-control"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              aria-label={rm.folderAria}
            >
              <option value="inbox">Inbox</option>
              <option value="junk">Junk</option>
              <option value="deleted">Deleted</option>
              <option value="all">All</option>
            </select>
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

        <div className="remote-pane-body">
          {messages.isError ? (
            <EmptyState variant="fill" label={messages.error.message} />
          ) : messages.isLoading ? (
            <EmptyState variant="fill" label={text.common.loading} />
          ) : list.length === 0 ? (
            <EmptyState variant="fill" label={sourceMode === 'live' ? rm.emptyLive : rm.emptyImported} />
          ) : (
            <ul className="remote-message-list">
              {list.map((item) => {
                const isLive = sourceMode === 'live';
                const id = isLive ? (item as LiveRemoteMessage).provider_message_id : (item as { id: string }).id;
                const subject = item.subject;
                const from = item.from_address;
                const seen = isLive ? (item as LiveRemoteMessage).is_read : Boolean((item as { seen?: boolean }).seen);
                return (
                  <li key={id}>
                    <button
                      type="button"
                      className={`remote-message-item ${selectedId === id ? 'is-active' : ''}`}
                      onClick={() => {
                        setSelectedId(id);
                        onMobileStageChange('detail');
                        // Only imported messages support local mark-read; live Graph has no write API here.
                        if (!isLive && !seen) markRead.mutate(id);
                      }}
                    >
                      <div className="remote-message-item-top">
                        <span className="automation-primary-cell">{subject || noSubject}</span>
                        <StatusPill ok={seen}>{seen ? rm.read : rm.unread}</StatusPill>
                      </div>
                      <div className="automation-muted-cell">{from}</div>
                      <div className="automation-muted-cell">{'preview' in item ? item.preview : ''}</div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {sourceMode === 'imported' && list.length > 0 ? (
          <div className="remote-pane-pager">
            <PaginationControls page={page} totalPages={importedTotalPages} onPageChange={setPage} />
          </div>
        ) : null}

        {sourceMode === 'live' && (liveHasPrev || liveHasMore || list.length > 0) ? (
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
          <EmptyState variant="fill" label={rm.pickMessage} />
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
                <EmptyState variant="fill" label={rm.noBody} />
              )}
            </article>
          ) : (
            <EmptyState variant="fill" label={rm.liveNotFound} />
          )
        ) : detail.isError ? (
          <EmptyState variant="fill" label={detail.error.message} />
        ) : detail.isLoading || !detail.data ? (
          <EmptyState variant="fill" label={text.common.loading} />
        ) : (
          <article className="remote-message-detail">
            <header className="remote-message-detail-header">
              <div className="min-w-0">
                <h3>{detail.data.subject || noSubject}</h3>
                <p>
                  {detail.data.from_name
                    ? `${detail.data.from_name} <${detail.data.from_address}>`
                    : detail.data.from_address}
                </p>
                <p className="automation-muted-cell">
                  {rm.recipientPrefix.replace('{recipient}', detail.data.recipient)}
                </p>
              </div>
              {canManage && sourceMode === 'imported' ? (
                <Button
                  variant="ghost"
                  size="sm"
                  leadingIcon={<Trash2 size={14} />}
                  disabled={removeMessage.isPending}
                  onClick={() => setPendingDeleteId(detail.data.id)}
                >
                  {text.placeholders.deleteLocalCopy}
                </Button>
              ) : null}
            </header>
            {selectedBodyMode === 'html' ? (
              <iframe
                className="remote-message-frame"
                title={detail.data.subject || importedBodyTitle}
                aria-label={detail.data.subject || importedBodyTitle}
                sandbox="allow-downloads"
                referrerPolicy="no-referrer"
                srcDoc={buildEmailSrcDoc(detail.data.html_content || '')}
              />
            ) : selectedBodyMode === 'text' ? (
              <pre className="remote-message-body">{detail.data.text_content}</pre>
            ) : (
              <EmptyState variant="fill" label={rm.noBody} />
            )}
          </article>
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
