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
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { postJSON, type ShareLinkDTO } from '../../api';
import { ConfirmModal, IconButton, SegmentedTabs, SelectDropdown, SenderBrandAvatar } from '../../components/shared';
import { Button } from '../../components/ui';
import { copy } from '../../lib/clipboard';
import { extractCode, relativeTime } from '../../lib/display';
import { runDeleteRowsEffect } from '../../lib/feedback';
import { isSelfBoundConnection } from '../../lib/remoteFamilies';
import { VerificationCodeCopyButton } from '../../lib/VerificationCodeCopyButton';
import { useText } from '../../locales';
import { MailDetailEmptyStage, MailDetailReader, type MailDetailAttachment } from '../../pages/mail/MailDetailReader';
import { OneTimeLinkCard, shareErrorMessage } from '../../pages/ShareLinksPage';
import { partialImportCount, storageStopCount } from './syncOutcome';
import { useAppStore } from '../../store';
import { useDebouncedValue } from './debounce';
import { REMOTE_BATCH_MAX } from './parseImport';
import { resolveLiveMessageBodyMode, resolveRemoteMessageBodyMode } from './messageBodyMode';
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
  const [deleteRetryNotice, setDeleteRetryNotice] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState<'imported' | 'live'>('imported');
  const [folder, setFolder] = useState<'all' | 'inbox' | 'junk'>('all');
  const [searchQ, setSearchQ] = useState('');
  const debouncedSearch = useDebouncedValue(searchQ);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const mailListRef = useRef<HTMLDivElement>(null);

  // 渲染期同步重置选中态，避免连接切换时残留旧 selectedId 闪现一帧并触发无效详情请求
  const connectionKey = `${family}:${connection.id}:${connection.access_mode}:${connection.expires_at ?? ''}`;
  const [prevConnection, setPrevConnection] = useState(connectionKey);
  if (prevConnection !== connectionKey) {
    setPrevConnection(connectionKey);
    setSearchQ('');
  }

  const scopeKey = `${connectionKey}:${sourceMode}:${folder}:${debouncedSearch}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setSelectedId(null);
    setCheckedIds(new Set());
    setPendingDeleteIds(null);
    setDeleteRetryNotice(null);
  }

  const listKey = [...remoteMailboxKeys.messages(connection.id), connectionKey, sourceMode] as const;
  const detailKey = (id: string) => [...remoteMailboxKeys.message(connection.id, id), connectionKey] as const;

  // 纯滚轮无限加载，去掉底部分页器；增加 staleTime 避免切回已看过的账号时反复触发闪烁重刷
  const messages = useInfiniteQuery({
    queryKey: [...listKey, folder, debouncedSearch] as const,
    staleTime: 15_000,
    initialPageParam: 1,
    // 查询取消信号也会禁用按 URL 合并请求，避免同址换租复用上一租期的在途响应。
    queryFn: async ({ pageParam, signal }) => {
      if (sourceMode === 'live') {
        const skip = (pageParam - 1) * LIVE_PAGE_SIZE;
        const live = await listRemoteLiveMessages(family, connection.id, {
          folder,
          q: debouncedSearch || undefined,
          skip,
          top: LIVE_PAGE_SIZE
        }, signal);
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
      }, signal);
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

  const list = useMemo(() => {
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
    if (!hasNextPage || isFetchingNextPage) return undefined;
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
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, list.length]);

  const detail = useQuery({
    queryKey: detailKey(selectedId || ''),
    queryFn: ({ signal }) => getRemoteMessage(family, connection.id, selectedId || '', signal),
    enabled: Boolean(selectedId) && sourceMode === 'imported'
  });

  const selectedLive = useMemo(() => {
    if (sourceMode !== 'live' || !selectedId) return null;
    return (list as LiveRemoteMessage[]).find((item) => item.provider_message_id === selectedId) || null;
  }, [list, selectedId, sourceMode]);

  const liveSource = firstPage?.kind === 'live' ? firstPage.source : '';
  const liveIsImap = (liveSource || '').toLowerCase() === 'imap' || isImapProvider(connection.provider_kind);

  const canMarkRead = sourceMode === 'imported' || (canManage && !liveIsImap && liveSource === 'graph');
  const refreshOnly = sourceMode === 'live' || !canManage;
  const liveAttachmentsQuery = useQuery({
    queryKey: ['remote-live-attachments', family, connection.id, selectedLive?.provider_message_id || '', connectionKey] as const,
    queryFn: async ({ signal }) => {
      if (!selectedLive) return [] as RemoteLiveAttachment[];
      const res = await listRemoteLiveAttachments(family, connection.id, selectedLive.provider_message_id, signal);
      if (Array.isArray(res)) return res;
      return res.attachments || res.items || [];
    },
    enabled: Boolean(
      sourceMode === 'live' &&
      selectedLive?.has_attachments &&
      !liveIsImap
    )
  });

  const markRead = useMutation({
    mutationKey: ['remote-read', scopeKey],
    mutationFn: async (messageId: string): Promise<unknown> =>
      sourceMode === 'live'
        ? markRemoteLiveMessageRead(family, connection.id, messageId)
        : markRemoteMessageRead(family, connection.id, messageId),
    onSuccess: (_, id) => {
      void queryClient.invalidateQueries({ queryKey: listKey });
      if (sourceMode === 'imported') void queryClient.invalidateQueries({ queryKey: detailKey(id) });
    }
  });

  const scopeKeyRef = useRef(scopeKey);
  const selectedIdRef = useRef(selectedId);
  useLayoutEffect(() => {
    scopeKeyRef.current = scopeKey;
    selectedIdRef.current = selectedId;
  }, [scopeKey, selectedId]);

  type BatchMutationInput = {
    action: 'read' | 'delete';
    ids: string[];
    requestScopeKey: string;
    requestListKey: readonly unknown[];
    requestSourceMode: 'imported' | 'live';
    requestConnectionId: number;
    requestConnectionKey: string;
  };

  const batch = useMutation({
    mutationKey: ['remote-message-batch', scopeKey],
    mutationFn: async ({ action, ids, requestSourceMode, requestConnectionId }: BatchMutationInput) => {
      const done = new Set<string>();
      if (action === 'read' && requestSourceMode === 'imported') {
        const result = await bulkMarkRemoteMessagesRead(family, requestConnectionId, ids);
        for (const id of ids) {
          if (result.updated_ids.includes(id) && !result.failed_ids.includes(id)) done.add(id);
        }
      } else {
        // 删除保持串行。单项失败不打断其余已确认的操作，重试只提交未完成项。
        for (const id of ids) {
          try {
            if (action === 'delete') await deleteRemoteMessage(family, requestConnectionId, id);
            else await markRemoteLiveMessageRead(family, requestConnectionId, id);
            done.add(id);
          } catch {
            continue;
          }
        }
      }
      return { done, failed: ids.filter((id) => !done.has(id)) };
    },
    onSuccess: async ({ done, failed }, variables) => {
      const {
        action,
        requestScopeKey,
        requestListKey,
        requestSourceMode,
        requestConnectionId,
        requestConnectionKey
      } = variables;
      const sameScope = () => scopeKeyRef.current === requestScopeKey;
      const requestDetailKey = (id: string) =>
        [...remoteMailboxKeys.message(requestConnectionId, id), requestConnectionKey] as const;
      const partialMessage = isZh
        ? `已完成 ${done.size} 封，另有 ${failed.length} 封未完成，请重试`
        : `${done.size} completed. Retry the ${failed.length} remaining messages.`;

      if (action === 'delete') {
        if (sameScope()) {
          if (done.size > 0) {
            setCheckedIds((prev) => new Set([...prev].filter((id) => !done.has(id))));
          }
          if (failed.length > 0) {
            // 部分失败时保留确认弹窗并直接收敛为未完成项，不先关窗再延迟突弹
            setPendingDeleteIds(failed);
            setDeleteRetryNotice(partialMessage);
            toast.error(partialMessage);
            if (done.size > 0) {
              await runDeleteRowsEffect(Array.from(done), {
                scope: mailListRef.current,
                waitForModalExit: false
              });
            }
          } else {
            // 全部删除成功才关闭确认弹窗并播行级消散动效
            setDeleteRetryNotice(null);
            setPendingDeleteIds(null);
            if (done.size > 0) {
              await runDeleteRowsEffect(Array.from(done), { scope: mailListRef.current });
            }
            if (sameScope() && done.size > 0) {
              toast.success(
                done.size === 1
                  ? text.placeholders.deleteLocalCopyDone
                  : isZh
                    ? `已删除 ${done.size} 封本地副本`
                    : `Deleted ${done.size} local copies`
              );
            }
          }
          if (done.size > 0 && sameScope() && selectedIdRef.current && done.has(selectedIdRef.current)) {
            setSelectedId(null);
            onMobileStageChange('list');
          }
        }
        if (done.size > 0) {
          void queryClient.invalidateQueries({ queryKey: requestListKey });
          if (requestSourceMode === 'imported') {
            for (const id of done) {
              queryClient.removeQueries({ queryKey: requestDetailKey(id) });
            }
          }
        }
        return;
      }

      if (sameScope()) {
        if (done.size > 0) {
          setCheckedIds((prev) => new Set([...prev].filter((id) => !done.has(id))));
        }
        if (failed.length > 0) {
          toast.error(partialMessage);
        } else if (done.size > 0) {
          toast.success(isZh ? `已将 ${done.size} 封邮件标为已读` : `Marked ${done.size} as read`);
        }
      }
      if (done.size > 0) {
        void queryClient.invalidateQueries({ queryKey: requestListKey });
        if (requestSourceMode === 'imported') {
          for (const id of done) {
            void queryClient.invalidateQueries({ queryKey: requestDetailKey(id) });
          }
        }
      }
    },
    onError: (err, variables) => {
      if (scopeKeyRef.current === variables.requestScopeKey) {
        toast.error(err.message);
      }
    }
  });

  // 切换视图时解除旧回执对当前选择、确认框和提示的订阅，原请求仍只刷新原缓存。
  const { reset: resetBatch } = batch;
  useLayoutEffect(() => { resetBatch(); }, [scopeKey, resetBatch]);

  function submitBatch(action: 'read' | 'delete', ids: string[]) {
    if (batch.isPending || !ids.length || ids.length > REMOTE_BATCH_MAX) return;
    if (action === 'read' ? !canMarkRead : !canManage || sourceMode !== 'imported') return;
    batch.mutate({
      action,
      ids,
      requestScopeKey: scopeKey,
      requestListKey: listKey,
      requestSourceMode: sourceMode,
      requestConnectionId: connection.id,
      requestConnectionKey: connectionKey
    });
  }

  async function reportImportFailure(err: Error) {
    const count = partialImportCount(err);
    if (count === null) {
      toast.error(err.message);
      return;
    }
    toast.error(`${err.message} · ${text.placeholders.pullAllDone.replace('{count}', String(count))}`);
    await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
  }

  const syncNow = useMutation({
    mutationFn: () => syncRemoteConnection(family, connection.id),
    onSuccess: async (result) => {
      const count = storageStopCount(result);
      if (count !== null) toast.warning(text.placeholders.pullAllStopped.replace('{count}', String(count)));
      else toast.success(text.placeholders.syncDone);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
    },
    onError: reportImportFailure
  });

  const shareConnection = useMutation({
    mutationFn: (connectionId: number) =>
      postJSON<ShareLinkDTO>('/api/share-links', {
        resource_type: 'remote_connection',
        remote_connection_id: connectionId
      }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['share-links'] }); }
  });
  const { reset: resetShare } = shareConnection;
  useLayoutEffect(() => { resetShare(); }, [family, connection.id, resetShare]);

  const pullAll = useMutation({
    mutationFn: () => pullAllRemoteMessages(family, connection.id),
    onSuccess: async (result) => {
      const count = String(result.imported);
      if (result.stopped_reason) toast.warning(text.placeholders.pullAllStopped.replace('{count}', count));
      else toast.success(text.placeholders.pullAllDone.replace('{count}', count));
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
    },
    onError: reportImportFailure
  });

  const importedDetail = detail.data;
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

  const visibleIds = useMemo(() => listIds.filter((id) => checkedIds.has(id)), [listIds, checkedIds]);
  const visibleCheckedCount = visibleIds.length;
  const overLimit = visibleCheckedCount > REMOTE_BATCH_MAX;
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
    if (!hasNextPage || isFetchingNextPage) return;
    const el = event.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      void fetchNextPage();
    }
  };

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
            !liveIsImap
              ? remoteLiveRawUrl(family, connection.id, selectedLive.provider_message_id)
              : undefined
          }
          attachments={!liveIsImap ? liveAttachments : undefined}
          attachmentsLoading={Boolean(selectedLive.has_attachments && !liveIsImap && liveAttachmentsQuery.isLoading)}
          hasAttachmentsFallbackLabel={
            selectedLive.has_attachments && !liveIsImap && liveAttachments.length === 0
              ? rm.hasAttachments
              : undefined
          }
          emptyBodyLabel={rm.noBody}
        />
      );
    }

    if (detail.isError) return <PaneEmpty title={detail.error.message} />;
    if (detail.isLoading || !importedDetail) return <PaneEmpty title={text.common.loading} />;

    const attachments: MailDetailAttachment[] = (importedDetail.attachments || []).map((att) => ({
      id: att.id,
      name: att.filename || `${text.shared.attachment} ${att.sequence}`,
      sizeBytes: att.size_bytes,
      href: att.downloadable ? remoteMessageAttachmentUrl(family, connection.id, importedDetail.id, att.id) : ''
    }));
    const coverage = importedDetail.body_coverage === 'preview'
      ? (isZh ? '仅保存了正文预览' : 'Only a preview was saved')
      : importedDetail.body_coverage === 'provider_body'
        ? (isZh ? '已保存服务商返回的正文' : 'Body saved as returned by the provider')
        : (isZh ? '正文保存范围未知' : 'Body coverage unknown');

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
        folderBadge={importedDetail.source_folder === 'inbox'
          ? { label: isZh ? '收件箱' : 'Inbox', tone: 'inbox' }
          : folderBadgeMeta(importedDetail.source_folder, isZh)}
        extractions={<p className="text-sm text-[var(--muted)]">{coverage}</p>}
        downloadEmlHref={importedDetail.raw_available ? remoteMessageRawUrl(family, connection.id, importedDetail.id) : undefined}
        attachments={attachments}
        hasAttachmentsFallbackLabel={importedDetail.provider_has_attachments && !attachments.length
          ? (isZh ? '服务商提示有附件，本地未保存附件' : 'Provider reports attachments. No local copies saved.')
          : undefined}
        attachmentsZipHref={
          attachments.length > 1 && attachments.every((att) => att.href)
            ? remoteMessageAttachmentsZipUrl(family, connection.id, importedDetail.id)
            : undefined
        }
        onDelete={canManage ? () => {
          setDeleteRetryNotice(null);
          setPendingDeleteIds([importedDetail.id]);
        } : undefined}
        deleteTitle={text.placeholders.deleteLocalCopy}
        deleteDisabled={batch.isPending}
        emptyBodyLabel={rm.noBody}
      />
    );
  };

  return (
    <section
      className={`remote-mail-workspace ${triPane ? 'is-tri-pane' : ''}`}
      data-mobile-stage={mobileStage}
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
                    onClick={() => shareConnection.mutate(connection.id, {
                      onSuccess: () => toast.success(isZh ? '远程邮箱分享链接已创建' : 'Remote connection share link created'),
                      onError: (error) => toast.error(shareErrorMessage(error, text))
                    })}
                  >
                    <Share2 size={15} aria-hidden="true" />
                  </IconButton>
                ) : null}
                <IconButton
                  title={refreshOnly ? text.common.refresh : text.placeholders.syncHint || text.placeholders.syncNew}
                  disabled={refreshOnly ? messages.isFetching : syncNow.isPending}
                  className={(refreshOnly ? messages.isFetching : syncNow.isPending) ? 'is-refetching' : ''}
                  onClick={() => {
                    if (refreshOnly) void messages.refetch();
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
            {shareConnection.data && shareConnection.variables === connection.id && canManage ? (
              <OneTimeLinkCard link={shareConnection.data} onClose={resetShare} />
            ) : null}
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
        <SegmentedTabs
          size="sm"
          fullWidth
          className="remote-folder-tabs"
          value={activeFolderTab}
          ariaLabel={rm.folderAria}
          items={folderTabs.map((tab) => ({ value: tab.id, label: tab.label, icon: tab.icon }))}
          onValueChange={(next) => handleFolderClick(next)}
        />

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
        {canMarkRead && visibleCheckedCount > 0 ? (
          <div className="remote-mail-bulk-bar" role="region" aria-label={isZh ? '已选邮件操作' : 'Selected mail actions'}>
            <div className="remote-mail-bulk-left">
              <button
                type="button"
                className={`remote-mail-checkbox ${allChecked ? 'is-checked' : ''}`}
                aria-label={allChecked ? (isZh ? '取消全选' : 'Unselect all') : rm.selectAll}
                disabled={batch.isPending}
                onClick={toggleSelectAll}
              >
                {allChecked ? <Check size={11} strokeWidth={2.8} aria-hidden="true" /> : null}
              </button>
              <span className="remote-mail-bulk-count" aria-live="polite">
                {isZh ? `已选 ${visibleCheckedCount} 封` : `${visibleCheckedCount} selected`}
                {overLimit && (isZh ? `，每批最多 ${REMOTE_BATCH_MAX} 封` : ` (max ${REMOTE_BATCH_MAX})`)}
              </span>
              <button
                type="button"
                disabled={batch.isPending}
                className="remote-mail-bulk-clear"
                onClick={() => setCheckedIds(new Set())}
              >
                {isZh ? '取消' : 'Clear'}
              </button>
            </div>
            <div className="remote-mail-bulk-actions">
              <button
                type="button"
                className="remote-mail-bulk-btn"
                disabled={batch.isPending || overLimit}
                onClick={() => submitBatch('read', visibleIds)}
              >
                <CheckCheck size={13} aria-hidden="true" />
                <span>{isZh ? '标为已读' : 'Mark read'}</span>
              </button>
              {canManage && sourceMode === 'imported' ? (
                <button
                  type="button"
                  className="remote-mail-bulk-btn is-danger"
                  disabled={batch.isPending || overLimit}
                  onClick={() => {
                    setDeleteRetryNotice(null);
                    setPendingDeleteIds(visibleIds);
                  }}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>{text.common.delete}</span>
                </button>
              ) : null}
            </div>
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
            />
          ) : (
            /* 统一采用与域名邮箱一致的紧凑两行条形列表（仅左侧多一枚轻量复选框） */
            <div
              ref={mailListRef}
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
                    data-row-key={isLive ? undefined : id}
                    className={`mail-row mail-row-remote ${isActive ? 'mail-row-active' : ''} ${isChecked ? 'is-checked' : ''}`}
                    role="listitem"
                  >
                    {canMarkRead ? (
                      <button
                        type="button"
                        className={`remote-mail-checkbox ${isChecked ? 'is-checked' : ''}`}
                        aria-label={isChecked ? (isZh ? '取消勾选' : 'Uncheck') : (isZh ? '勾选邮件' : 'Select message')}
                        aria-pressed={isChecked}
                        disabled={batch.isPending}
                        onClick={() => toggleChecked(id)}
                      >
                        {isChecked ? <Check size={11} strokeWidth={2.8} aria-hidden="true" /> : null}
                      </button>
                    ) : null}

                    <button
                      type="button"
                      className="mail-row-select"
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => {
                        setSelectedId(id);
                        onMobileStageChange('detail');
                        if (!seen && canMarkRead && !batch.isPending) {
                          markRead.mutate(id, { onError: (err) => toast.error(err.message) });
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

              {hasNextPage ? (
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
        key={scopeKey}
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
        confirmLoading={batch.isPending}
        onCancel={() => {
          if (batch.isPending) return;
          setPendingDeleteIds(null);
          setDeleteRetryNotice(null);
        }}
        onConfirm={() => {
          if (pendingDeleteIds && pendingDeleteIds.length > 0) {
            submitBatch('delete', pendingDeleteIds);
          }
        }}
      >
        {deleteRetryNotice ? (
          <p className="field-error m-0" role="alert">{deleteRetryNotice}</p>
        ) : null}
      </ConfirmModal>
    </section>
  );
}
