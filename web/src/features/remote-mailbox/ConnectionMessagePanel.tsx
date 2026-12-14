import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCheck,
  CloudDownload,
  Copy,
  Inbox,
  Mail,
  MailOpen,
  Paperclip,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  X
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { postJSON, type ShareLinkDTO } from '../../api';
import { ConfirmModal, IconButton, SelectDropdown, SenderBrandAvatar } from '../../components/shared';
import { Button } from '../../components/ui';
import { copy } from '../../lib/clipboard';
import { extractCode, relativeTime } from '../../lib/display';
import { isSelfBoundConnection } from '../../lib/remoteFamilies';
import { VerificationCodeCopyButton } from '../../lib/VerificationCodeCopyButton';
import { useText } from '../../locales';
import { MailDetailEmptyStage, MailDetailReader, type MailDetailAttachment } from '../../pages/mail/MailDetailReader';
import { OneTimeLinkCard, shareErrorMessage } from '../../pages/ShareLinksPage';
import { useAppStore } from '../../store';
import { useDebouncedValue } from './debounce';
import { resolveLiveMessageBodyMode, resolveRemoteMessageBodyMode } from './messageBodyMode';
import {
  filterPreviewImported,
  filterPreviewLive,
  isPreviewMessageId,
  previewImportedDetail
} from './previewMessages';
import {
  bulkMarkRemoteMessagesRead,
  deleteRemoteMessage,
  getRemoteMessage,
  listRemoteLiveAttachments,
  listRemoteLiveMessages,
  listRemoteMessages,
  markRemoteLiveMessageRead,
  markRemoteMessageRead,
  pullAllRemoteMessages,
  remoteLiveAttachmentUrl,
  remoteLiveRawUrl,
  remoteMailboxKeys,
  remoteMessageAttachmentUrl,
  remoteMessageAttachmentsZipUrl,
  remoteMessageRawUrl,
  syncRemoteConnection,
  type LiveRemoteMessage,
  type RemoteLiveAttachment
} from './remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from './types';

export type MobileMailStage = 'list' | 'detail';

const IMPORTED_PER_PAGE = 25;
const LIVE_PAGE_SIZE = 25;

type Props = {
  connection: RemoteConnection;
  family: RemoteFamily;
  mobileStage: MobileMailStage;
  onMobileStageChange: (stage: MobileMailStage) => void;
  onBackToAccounts?: () => void;
  triPane?: boolean;
};

function isImapProvider(providerKind: string): boolean {
  return (
    providerKind === 'gmail_imap' ||
    providerKind === 'generic_imap' ||
    providerKind === 'microsoft_imap'
  );
}

function protocolBadgeLabel(providerKind: string, liveSource?: string) {
  const src = (liveSource || '').toLowerCase();
  if (src === 'graph') return 'Graph API';
  if (src === 'imap') return 'IMAP';
  if (providerKind === 'microsoft_graph') return 'Graph API';
  if (providerKind === 'gmail_imap') return 'Gmail IMAP';
  if (providerKind === 'microsoft_imap') return 'IMAP';
  return 'IMAP';
}

function folderBadgeMeta(folder: string | undefined, isZh: boolean) {
  const norm = (folder || '').toLowerCase();
  if (norm === 'junk' || norm === 'spam') {
    return { label: isZh ? '垃圾邮件' : 'Junk', tone: 'junk' as const };
  }
  if (norm === 'deleted' || norm === 'trash') {
    return { label: isZh ? '已删除' : 'Deleted', tone: 'muted' as const };
  }
  return null;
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
  onBackToAccounts,
  triPane = false
}: Props) {
  const text = useText();
  const language = useAppStore((s) => s.language);
  const isZh = language === 'zh-CN';
  const rm = text.remoteMailbox;
  const queryClient = useQueryClient();
  const canManage = isSelfBoundConnection(connection.access_mode);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[] | null>(null);
  const [shareLink, setShareLink] = useState<ShareLinkDTO | null>(null);
  const [sourceMode, setSourceMode] = useState<'imported' | 'live'>('imported');
  const [folder, setFolder] = useState<'all' | 'inbox' | 'junk'>('all');
  const [searchQ, setSearchQ] = useState('');
  const debouncedSearch = useDebouncedValue(searchQ);
  const previewAvailable = import.meta.env.DEV;
  const [previewOn, setPreviewOn] = useState(() => previewAvailable);
  const sentinelRef = useRef<HTMLDivElement>(null);

  // 渲染期同步重置选中态与分享条，避免连接切换时残留旧 selectedId 闪现一帧并触发无效详情请求
  const [prevConnId, setPrevConnId] = useState(connection.id);
  if (prevConnId !== connection.id) {
    setPrevConnId(connection.id);
    if (selectedId !== null) setSelectedId(null);
    if (checkedIds.size > 0) setCheckedIds(new Set());
    if (shareLink !== null) setShareLink(null);
    if (searchQ !== '') setSearchQ('');
  }

  const scopeKey = `${connection.id}:${sourceMode}:${folder}:${debouncedSearch}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    if (selectedId !== null) setSelectedId(null);
    if (checkedIds.size > 0) setCheckedIds(new Set());
  }

  // 纯滚轮无限加载，去掉底部分页器；增加 staleTime 避免切回已看过的账号时反复触发闪烁重刷
  const messages = useInfiniteQuery({
    queryKey: [
      ...remoteMailboxKeys.messages(connection.id),
      sourceMode,
      folder,
      debouncedSearch
    ] as const,
    staleTime: 15_000,
    initialPageParam: 1,
    queryFn: async ({ pageParam }) => {
      if (sourceMode === 'live') {
        const skip = (pageParam - 1) * LIVE_PAGE_SIZE;
        const live = await listRemoteLiveMessages(family, connection.id, {
          folder,
          q: debouncedSearch || undefined,
          skip,
          top: LIVE_PAGE_SIZE
        });
        return {
          kind: 'live' as const,
          items: live.messages || [],
          source: live.source || '',
          page: pageParam,
          hasMore: (live.messages?.length || 0) >= LIVE_PAGE_SIZE
        };
      }
      const data = await listRemoteMessages(family, connection.id, {
        q: debouncedSearch || undefined,
        page: pageParam,
        perPage: IMPORTED_PER_PAGE
      });
      if (Array.isArray(data)) {
        return {
          kind: 'imported' as const,
          items: data,
          page: 1,
          total: data.length,
          totalPages: 1,
          hasMore: false
        };
      }
      return {
        kind: 'imported' as const,
        items: data.items || [],
        page: data.page || pageParam,
        total: data.total,
        totalPages: data.total_pages,
        hasMore: (data.page || pageParam) < Math.max(1, data.total_pages || 1)
      };
    },
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.page + 1 : undefined)
  });

  const realList = useMemo(() => {
    const pages = messages.data?.pages;
    if (!pages || pages.length === 0) return [];
    const seen = new Set<string>();
    const out: Array<LiveRemoteMessage | (typeof pages)[number]['items'][number]> = [];
    for (const p of pages) {
      for (const item of p.items) {
        const id = p.kind === 'live' ? (item as LiveRemoteMessage).provider_message_id : (item as { id: string }).id;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(item);
      }
    }
    return out;
  }, [messages.data?.pages]);

  const firstPage = messages.data?.pages?.[0];
  const previewActive =
    previewAvailable && previewOn && !messages.isLoading && !messages.isError && realList.length === 0;

  const previewList = useMemo(() => {
    if (!previewActive) return [];
    const raw = sourceMode === 'live' ? filterPreviewLive(debouncedSearch) : filterPreviewImported(debouncedSearch);
    if (sourceMode === 'live' && folder !== 'all') {
      return (raw as LiveRemoteMessage[]).filter((item) => (item.folder || 'inbox').toLowerCase() === folder);
    }
    return raw;
  }, [previewActive, sourceMode, debouncedSearch, folder]);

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

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = messages;

  // 延迟 160ms 再显示加载态，彻底消除快速切换账号时「加载中 ↔ 空态」瞬时跳变闪烁
  const [showSlowLoading, setShowSlowLoading] = useState(false);
  useEffect(() => {
    if (!messages.isLoading) {
      setShowSlowLoading(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setShowSlowLoading(true), 160);
    return () => window.clearTimeout(timer);
  }, [messages.isLoading, scopeKey]);

  useEffect(() => {
    if (previewActive || !hasNextPage || isFetchingNextPage) return undefined;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void fetchNextPage();
        }
      },
      { rootMargin: '120px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [previewActive, hasNextPage, isFetchingNextPage, fetchNextPage, list.length]);

  const detail = useQuery({
    queryKey: remoteMailboxKeys.message(connection.id, selectedId || ''),
    queryFn: () => getRemoteMessage(family, connection.id, selectedId || ''),
    enabled: Boolean(selectedId) && sourceMode === 'imported' && !isPreviewMessageId(selectedId)
  });

  const previewDetail = previewActive && selectedId ? previewImportedDetail(selectedId) : undefined;

  const selectedLive = useMemo(() => {
    if (sourceMode !== 'live' || !selectedId) return null;
    return (list as LiveRemoteMessage[]).find((item) => item.provider_message_id === selectedId) || null;
  }, [list, selectedId, sourceMode]);

  const liveSource = firstPage?.kind === 'live' ? firstPage.source : '';
  const liveIsImap = (liveSource || '').toLowerCase() === 'imap' || isImapProvider(connection.provider_kind);

  const liveAttachmentsQuery = useQuery({
    queryKey: ['remote-live-attachments', family, connection.id, selectedLive?.provider_message_id || ''] as const,
    queryFn: async () => {
      if (!selectedLive) return [] as RemoteLiveAttachment[];
      const res = await listRemoteLiveAttachments(family, connection.id, selectedLive.provider_message_id);
      if (Array.isArray(res)) return res;
      return res.attachments || res.items || [];
    },
    enabled: Boolean(
      sourceMode === 'live' &&
      selectedLive?.has_attachments &&
      !liveIsImap &&
      !previewActive &&
      !isPreviewMessageId(selectedLive?.provider_message_id)
    )
  });

  const markRead = useMutation({
    mutationFn: async (messageId: string): Promise<unknown> =>
      sourceMode === 'live'
        ? markRemoteLiveMessageRead(family, connection.id, messageId)
        : markRemoteMessageRead(family, connection.id, messageId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
      if (selectedId && sourceMode === 'imported') {
        await queryClient.invalidateQueries({
          queryKey: remoteMailboxKeys.message(connection.id, selectedId)
        });
      }
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const bulkMarkRead = useMutation({
    mutationFn: async (ids: string[]) => {
      if (sourceMode === 'imported') {
        return bulkMarkRemoteMessagesRead(family, connection.id, ids);
      }
      await Promise.all(ids.map((id) => markRemoteLiveMessageRead(family, connection.id, id)));
      return { updated: ids.length };
    },
    onSuccess: async (res) => {
      toast.success(isZh ? `已将 ${res.updated} 封邮件标为已读` : `Marked ${res.updated} as read`);
      setCheckedIds(new Set());
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const removeMessages = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        await deleteRemoteMessage(family, connection.id, id);
      }
      return ids;
    },
    onSuccess: async (ids) => {
      toast.success(
        ids.length > 1
          ? (isZh ? `已删除 ${ids.length} 封本地副本` : `Deleted ${ids.length} local copies`)
          : text.placeholders.deleteLocalCopyDone
      );
      setPendingDeleteIds(null);
      setCheckedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      if (selectedId && ids.includes(selectedId)) {
        setSelectedId(null);
        onMobileStageChange('list');
      }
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

  const shareConnection = useMutation({
    mutationFn: () =>
      postJSON<ShareLinkDTO>('/api/share-links', {
        resource_type: 'remote_connection',
        remote_connection_id: connection.id
      }),
    onSuccess: (link) => {
      setShareLink(link);
      void queryClient.invalidateQueries({ queryKey: ['share-links'] });
      toast.success(text.shareLinks.mailboxCreatedFromInbox);
    },
    onError: (err) => toast.error(shareErrorMessage(err, text))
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
  const noSubject = text.common.noSubject;
  const protocolLabel = protocolBadgeLabel(connection.provider_kind, liveSource);
  const totalCount =
    firstPage?.kind === 'imported' ? (firstPage.total ?? list.length) : list.length;

  const listIds = useMemo(
    () =>
      list.map((item) =>
        sourceMode === 'live' ? (item as LiveRemoteMessage).provider_message_id : (item as { id: string }).id
      ),
    [list, sourceMode]
  );

  const visibleCheckedCount = useMemo(
    () => listIds.filter((id) => checkedIds.has(id)).length,
    [listIds, checkedIds]
  );
  const allChecked = listIds.length > 0 && visibleCheckedCount === listIds.length;

  const toggleChecked = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allChecked) {
      setCheckedIds(new Set());
    } else {
      setCheckedIds(new Set(listIds));
    }
  };

  const handleFolderClick = (nextFolder: 'all' | 'inbox' | 'junk') => {
    setFolder(nextFolder);
    if (nextFolder !== 'all' && sourceMode !== 'live') {
      setSourceMode('live');
    }
  };

  const handleListScroll = (event: React.UIEvent<HTMLDivElement>) => {
    if (previewActive || !hasNextPage || isFetchingNextPage) return;
    const el = event.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      void fetchNextPage();
    }
  };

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

  const importedCode = importedDetail ? extractCode(importedDetail) : '';
  const liveCode = selectedLive
    ? extractCode({
        subject: selectedLive.subject,
        preview: selectedLive.preview,
        text_content: selectedLive.body_text,
        html_content: selectedLive.body_html
      })
    : '';

  const folderTabs: Array<{ id: 'all' | 'inbox' | 'junk'; label: string; icon: ReactNode }> = [
    { id: 'all', label: isZh ? '全部邮件' : 'All', icon: <Mail size={13} aria-hidden="true" /> },
    { id: 'inbox', label: isZh ? '收件箱' : 'Inbox', icon: <Inbox size={13} aria-hidden="true" /> },
    { id: 'junk', label: isZh ? '垃圾邮件' : 'Junk', icon: <AlertTriangle size={13} aria-hidden="true" /> }
  ];

  const activeFolderTab = sourceMode === 'imported' ? 'all' : folder;

  const renderDetailContent = () => {
    if (!selectedId) {
      return triPane ? (
        <MailDetailEmptyStage title={text.inbox.selectMessage} />
      ) : (
        <PaneEmpty title={rm.pickMessageTitle} hint={rm.pickMessageHint} />
      );
    }

    if (sourceMode === 'live') {
      if (!selectedLive) return <PaneEmpty title={rm.liveNotFound} />;
      const liveAttachments: MailDetailAttachment[] = (liveAttachmentsQuery.data || []).map((att) => ({
        id: att.id,
        name: att.name || text.shared.attachment,
        sizeBytes: att.size,
        href: remoteLiveAttachmentUrl(family, connection.id, selectedLive.provider_message_id, att.id)
      }));

      return (
        <MailDetailReader
          id={`live-${selectedLive.provider_message_id}`}
          subject={selectedLive.subject}
          fromName={selectedLive.from_name}
          fromAddress={selectedLive.from_address}
          recipient={connection.address}
          timestamp={selectedLive.received_at}
          htmlContent={liveBodyMode === 'html' ? selectedLive.body_html : undefined}
          textContent={selectedLive.body_text || selectedLive.preview}
          code={liveCode}
          folderBadge={folderBadgeMeta(selectedLive.folder, isZh)}
          downloadEmlHref={
            !previewActive && !liveIsImap
              ? remoteLiveRawUrl(family, connection.id, selectedLive.provider_message_id)
              : undefined
          }
          attachments={!liveIsImap && !previewActive ? liveAttachments : undefined}
          attachmentsLoading={Boolean(selectedLive.has_attachments && !liveIsImap && !previewActive && liveAttachmentsQuery.isLoading)}
          hasAttachmentsFallbackLabel={
            selectedLive.has_attachments && !liveIsImap && !previewActive && liveAttachments.length === 0
              ? rm.hasAttachments
              : undefined
          }
          emptyBodyLabel={rm.noBody}
        />
      );
    }

    if (previewActive && !previewDetail) return <PaneEmpty title={rm.liveNotFound} />;
    if (!previewActive && detail.isError) return <PaneEmpty title={detail.error.message} />;
    if (!previewActive && (detail.isLoading || !detail.data)) return <PaneEmpty title={text.common.loading} />;
    if (!importedDetail) return <PaneEmpty title={text.common.loading} />;

    const attachments: MailDetailAttachment[] = !previewActive
      ? (importedDetail.attachments || []).map((att) => ({
          id: att.id,
          name: att.filename || `${text.shared.attachment} ${att.sequence}`,
          sizeBytes: att.size_bytes,
          href: att.download_url || (att.downloadable ? remoteMessageAttachmentUrl(family, connection.id, importedDetail.id, att.id) : '')
        }))
      : [];

    return (
      <MailDetailReader
        id={`imported-${importedDetail.id}`}
        subject={importedDetail.subject}
        fromName={importedDetail.from_name}
        fromAddress={importedDetail.from_address}
        recipient={importedDetail.recipient}
        timestamp={importedDetail.created_at}
        htmlContent={selectedBodyMode === 'html' ? importedDetail.html_content : undefined}
        textContent={importedDetail.text_content}
        code={importedCode}
        downloadEmlHref={!previewActive ? remoteMessageRawUrl(family, connection.id, importedDetail.id) : undefined}
        attachments={attachments}
        attachmentsZipHref={
          !previewActive && attachments.length > 1
            ? remoteMessageAttachmentsZipUrl(family, connection.id, importedDetail.id)
            : undefined
        }
        onDelete={canManage && !previewActive ? () => setPendingDeleteIds([importedDetail.id]) : undefined}
        deleteTitle={text.placeholders.deleteLocalCopy}
        deleteDisabled={removeMessages.isPending}
        emptyBodyLabel={rm.noBody}
      />
    );
  };

  return (
    <section
      className={`remote-mail-workspace ${triPane ? 'is-tri-pane' : ''}`}
      data-mobile-stage={mobileStage}
      data-preview={previewActive ? 'on' : 'off'}
      aria-label={rm.mailAria.replace('{address}', connection.address)}
    >
      <div className={`remote-mail-list-pane ${triPane ? 'panel inbox-column inbox-message-column' : ''}`}>
        {triPane ? (
          <>
            {onBackToAccounts ? (
              <div className="inbox-mobile-stepbar">
                <button className="btn-ghost" type="button" onClick={onBackToAccounts}>
                  <ArrowLeft size={14} aria-hidden="true" />
                  {rm.backToConnections}
                </button>
                <span>{text.inbox.messages}</span>
              </div>
            ) : null}
            <div className="panel-header inbox-column-header">
              <div className="min-w-0 flex-1">
                <div className="inbox-header-title-row">
                  <h2>{text.inbox.messages}</h2>
                  <span className="inbox-header-count">{totalCount}</span>
                  <span className="remote-proto-pill">{protocolLabel}</span>
                </div>
                <p className="truncate">{connection.address}</p>
              </div>
              <div className="inbox-message-actions">
                <IconButton
                  title={text.placeholders.copyAddress}
                  onClick={(event) => {
                    void copy(connection.address, {
                      event,
                      toastMessage: text.placeholders.addressCopied
                    });
                  }}
                >
                  <Copy size={15} aria-hidden="true" />
                </IconButton>
                {canManage ? (
                  <IconButton
                    title={text.shareLinks.shareMailbox}
                    disabled={shareConnection.isPending}
                    onClick={() => shareConnection.mutate()}
                  >
                    <Share2 size={15} aria-hidden="true" />
                  </IconButton>
                ) : null}
                <IconButton
                  title={text.placeholders.syncHint || text.placeholders.syncNew}
                  disabled={syncNow.isPending || (sourceMode === 'live' && messages.isFetching)}
                  className={syncNow.isPending || (sourceMode === 'live' && messages.isFetching) ? 'is-refetching' : ''}
                  onClick={() => {
                    if (sourceMode === 'live') void messages.refetch();
                    else syncNow.mutate();
                  }}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                </IconButton>
                {canManage ? (
                  <IconButton
                    title={text.placeholders.pullAllHint || text.placeholders.pullAll}
                    disabled={pullAll.isPending}
                    className={pullAll.isPending ? 'is-pending' : ''}
                    onClick={() => pullAll.mutate()}
                  >
                    <CloudDownload size={15} aria-hidden="true" />
                  </IconButton>
                ) : null}
              </div>
            </div>
            {shareLink ? <OneTimeLinkCard link={shareLink} onClose={() => setShareLink(null)} /> : null}
          </>
        ) : (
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
        )}

        {/* 文件夹分段切换（全部邮件 / 收件箱 / 垃圾邮件） */}
        <div className="remote-folder-tabs" role="tablist" aria-label={rm.folderAria}>
          {folderTabs.map((tab) => {
            const active = activeFolderTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`remote-folder-tab ${active ? 'is-active' : ''}`}
                onClick={() => handleFolderClick(tab.id)}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* 精简筛选搜索行 */}
        <div className={triPane ? 'remote-tri-filter-bar' : 'remote-mail-toolbar'}>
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
              const mode = nextMode as 'imported' | 'live';
              setSourceMode(mode);
              if (mode === 'imported') setFolder('all');
              setSelectedId(null);
            }}
          />
          <label className="remote-tri-search">
            <Search size={14} className="shrink-0 text-[var(--muted)]" aria-hidden="true" />
            <input
              type="search"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder={rm.mailSearchPlaceholder}
              aria-label={rm.mailSearchAria}
            />
            {searchQ ? (
              <button
                type="button"
                className="remote-tri-search-clear"
                onClick={() => setSearchQ('')}
                aria-label={text.common.clear}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </label>
        </div>

        {/* 复选框多选批量操作栏 */}
        {visibleCheckedCount > 0 && !previewActive ? (
          <div className="remote-mail-bulk-bar" role="region" aria-label={isZh ? '已选邮件操作' : 'Selected mail actions'}>
            <div className="remote-mail-bulk-left">
              <button
                type="button"
                className={`remote-mail-checkbox ${allChecked ? 'is-checked' : ''}`}
                aria-label={allChecked ? (isZh ? '取消全选' : 'Unselect all') : rm.selectAll}
                onClick={toggleSelectAll}
              >
                {allChecked ? <Check size={11} strokeWidth={2.8} aria-hidden="true" /> : null}
              </button>
              <span className="remote-mail-bulk-count">
                {isZh ? `已选 ${visibleCheckedCount} 封` : `${visibleCheckedCount} selected`}
              </span>
              <button
                type="button"
                className="remote-mail-bulk-clear"
                onClick={() => setCheckedIds(new Set())}
              >
                {isZh ? '取消' : 'Clear'}
              </button>
            </div>
            <div className="remote-mail-bulk-actions">
              {(!liveIsImap || sourceMode === 'imported') ? (
                <button
                  type="button"
                  className="remote-mail-bulk-btn"
                  disabled={bulkMarkRead.isPending}
                  onClick={() => bulkMarkRead.mutate(listIds.filter((id) => checkedIds.has(id)))}
                >
                  <CheckCheck size={13} aria-hidden="true" />
                  <span>{isZh ? '标为已读' : 'Mark read'}</span>
                </button>
              ) : null}
              {canManage && sourceMode === 'imported' ? (
                <button
                  type="button"
                  className="remote-mail-bulk-btn is-danger"
                  disabled={removeMessages.isPending}
                  onClick={() => setPendingDeleteIds(listIds.filter((id) => checkedIds.has(id)))}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>{text.common.delete}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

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
            showSlowLoading ? <PaneEmpty title={text.common.loading} /> : <div className="remote-pane-empty remote-pane-empty-fill" aria-busy="true" />
          ) : list.length === 0 ? (
            <PaneEmpty
              title={sourceMode === 'live' ? rm.emptyLiveTitle : rm.emptyImportedTitle}
              hint={sourceMode === 'live' ? rm.emptyLiveHint : rm.emptyImportedHint}
              action={previewOn ? undefined : previewToggle}
            />
          ) : (
            /* 统一采用与域名邮箱一致的紧凑两行条形列表（仅左侧多一枚轻量复选框） */
            <div
              className="mail-list inbox-scroll-list"
              role="list"
              onScroll={handleListScroll}
            >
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
                const hasAttachments = isLive
                  ? Boolean((item as LiveRemoteMessage).has_attachments)
                  : Boolean((item as { attachment_count?: number }).attachment_count);
                const folderMeta = isLive ? folderBadgeMeta((item as LiveRemoteMessage).folder, isZh) : null;
                const code = extractCode({ subject, preview });
                const isChecked = checkedIds.has(id);
                const isActive = selectedId === id;

                return (
                  <div
                    key={id}
                    className={`mail-row mail-row-remote ${isActive ? 'mail-row-active' : ''} ${isChecked ? 'is-checked' : ''}`}
                    role="listitem"
                  >
                    <button
                      type="button"
                      className={`remote-mail-checkbox ${isChecked ? 'is-checked' : ''}`}
                      aria-label={isChecked ? (isZh ? '取消勾选' : 'Uncheck') : (isZh ? '勾选邮件' : 'Select message')}
                      aria-pressed={isChecked}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleChecked(id);
                      }}
                    >
                      {isChecked ? <Check size={11} strokeWidth={2.8} aria-hidden="true" /> : null}
                    </button>

                    <button
                      type="button"
                      className="mail-row-select"
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => {
                        setSelectedId(id);
                        onMobileStageChange('detail');
                        if (!previewActive && !seen) {
                          if (!isLive || !liveIsImap) markRead.mutate(id);
                        }
                      }}
                    >
                      <div className="mail-row-summary">
                        <SenderBrandAvatar fromAddress={from} fromName={fromName} size="sm" className="mail-row-avatar" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {isActive ? (
                              <MailOpen size={14} className="shrink-0 text-[var(--focus)]" aria-hidden="true" />
                            ) : !seen ? (
                              <span className="remote-unread-dot" aria-label={rm.unread} />
                            ) : null}
                            <span className={`truncate text-sm ${seen ? 'font-medium' : 'font-semibold'}`}>
                              {subject || noSubject}
                            </span>
                            {hasAttachments ? (
                              <Paperclip size={12} className="shrink-0 text-[var(--muted)]" aria-label={rm.hasAttachments} />
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1.5 text-xs text-[var(--muted)]">
                            <span className="truncate">{fromName || from}</span>
                            {folderMeta ? (
                              <span className={`remote-folder-pill is-${folderMeta.tone}`}>{folderMeta.label}</span>
                            ) : null}
                          </div>
                        </div>
                      </div>
                      <div className="mail-row-side">
                        {stamp ? <time className="text-xs text-[var(--muted)]">{relativeTime(stamp)}</time> : null}
                      </div>
                    </button>

                    {code ? <VerificationCodeCopyButton code={code} compact className="mail-code-pill" /> : null}
                  </div>
                );
              })}

              {!previewActive && hasNextPage ? (
                <div ref={sentinelRef} className="mail-scroll-sentinel" aria-live="polite">
                  {isFetchingNextPage ? <span>{text.common.loading}</span> : null}
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>

      <div className={`remote-mail-detail-pane ${triPane ? `panel mail-detail-panel ${!selectedId ? 'mail-detail-empty' : ''}` : ''}`}>
        {triPane ? (
          <button
            className="btn-ghost inbox-mobile-back"
            type="button"
            onClick={() => onMobileStageChange('list')}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            {rm.mailList}
          </button>
        ) : (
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
        )}

        {renderDetailContent()}
      </div>

      <ConfirmModal
        open={Boolean(pendingDeleteIds && pendingDeleteIds.length > 0)}
        title={
          pendingDeleteIds && pendingDeleteIds.length > 1
            ? (isZh ? `删除 ${pendingDeleteIds.length} 封本地副本` : `Delete ${pendingDeleteIds.length} local copies`)
            : text.placeholders.deleteLocalCopy
        }
        description={text.placeholders.deleteLocalCopyDesc}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={removeMessages.isPending}
        onCancel={() => setPendingDeleteIds(null)}
        onConfirm={() => {
          if (pendingDeleteIds && pendingDeleteIds.length > 0) {
            removeMessages.mutate(pendingDeleteIds);
          }
        }}
      />
    </section>
  );
}
