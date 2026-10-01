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

  return (
    <section
      className="remote-mail-workspace"
      data-mobile-stage={mobileStage}
      aria-label={`${connection.address} 邮件`}
    >
      <div className="remote-mail-list-pane">
        <div className="remote-pane-header">
          {onBackToAccounts ? (
            <Button variant="ghost" size="sm" leadingIcon={<ArrowLeft size={14} />} onClick={onBackToAccounts}>
              连接
            </Button>
          ) : null}
          <div className="min-w-0">
            <div className="automation-primary-cell">{connection.address}</div>
            <div className="automation-muted-cell">
              {sourceMode === 'live' ? '实时 Graph/IMAP' : '连接内导入邮件'}
            </div>
          </div>
        </div>

        <div className="remote-mail-toolbar flex flex-wrap items-center gap-2 px-3 py-2">
          <select
            className="select-control"
            value={sourceMode}
            onChange={(e) => {
              setSourceMode(e.target.value as 'imported' | 'live');
              setSelectedId(null);
            }}
            aria-label="邮件来源"
          >
            <option value="imported">已导入</option>
            <option value="live">实时</option>
          </select>
          {sourceMode === 'live' ? (
            <select
              className="select-control"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              aria-label="文件夹"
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
            placeholder="搜索主题/发件人/关键词"
            aria-label="搜索"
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

        {messages.isError ? (
          <EmptyState label={messages.error.message} />
        ) : messages.isLoading ? (
          <EmptyState label={text.common.loading} />
        ) : list.length === 0 ? (
          <EmptyState label={sourceMode === 'live' ? '实时拉取无结果。' : '此连接暂无导入邮件。请先同步。'} />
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
                      <span className="automation-primary-cell">{subject || '(无主题)'}</span>
                      <StatusPill ok={seen}>{seen ? '已读' : '未读'}</StatusPill>
                    </div>
                    <div className="automation-muted-cell">{from}</div>
                    <div className="automation-muted-cell">{'preview' in item ? item.preview : ''}</div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {sourceMode === 'imported' && list.length > 0 ? (
          <div className="px-3 py-2">
            <PaginationControls page={page} totalPages={importedTotalPages} onPageChange={setPage} />
          </div>
        ) : null}

        {sourceMode === 'live' && (liveHasPrev || liveHasMore || list.length > 0) ? (
          <div className="remote-live-pager flex flex-wrap items-center gap-2 px-3 py-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={!liveHasPrev || messages.isFetching}
              onClick={() => setLiveSkip((value) => Math.max(0, value - LIVE_PAGE_SIZE))}
            >
              上一页
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!liveHasMore || messages.isFetching}
              onClick={() => setLiveSkip((value) => value + LIVE_PAGE_SIZE)}
            >
              下一页
            </Button>
            <span className="automation-muted-cell">
              偏移 {liveSkip}
              {liveSource ? ` · ${liveSource}` : ''}
              （实时列表无总数）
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
            邮件列表
          </Button>
        </div>

        {!selectedId ? (
          <EmptyState label="选择邮件查看详情" />
        ) : sourceMode === 'live' ? (
          selectedLive ? (
            <article className="remote-message-detail">
              <header className="remote-message-detail-header">
                <div className="min-w-0">
                  <h3>{selectedLive.subject || '(无主题)'}</h3>
                  <p>
                    {selectedLive.from_name
                      ? `${selectedLive.from_name} <${selectedLive.from_address}>`
                      : selectedLive.from_address}
                  </p>
                  <p className="automation-muted-cell">
                    实时 · {selectedLive.folder}
                    {selectedLive.has_attachments ? ' · 含附件元数据' : ''}
                    {liveIsImap ? ' · IMAP 只读（不可回写已读）' : ' · Graph 实时快照'}
                  </p>
                  <p className="automation-hint">
                    实时列表不写回已读状态；导入邮件点开后可本地标记已读。
                  </p>
                </div>
              </header>
              {liveBodyMode === 'html' ? (
                <iframe
                  className="remote-message-frame"
                  title={selectedLive.subject || '实时邮件正文'}
                  aria-label={selectedLive.subject || '实时邮件正文'}
                  sandbox="allow-downloads"
                  referrerPolicy="no-referrer"
                  srcDoc={buildEmailSrcDoc(selectedLive.body_html || '')}
                />
              ) : liveBodyMode === 'text' ? (
                <pre className="remote-message-body">
                  {(selectedLive.body_text || selectedLive.preview || '').trim() || '(无正文)'}
                </pre>
              ) : (
                <EmptyState label="无正文内容" />
              )}
            </article>
          ) : (
            <EmptyState label="实时邮件未找到" />
          )
        ) : detail.isError ? (
          <EmptyState label={detail.error.message} />
        ) : detail.isLoading || !detail.data ? (
          <EmptyState label={text.common.loading} />
        ) : (
          <article className="remote-message-detail">
            <header className="remote-message-detail-header">
              <div className="min-w-0">
                <h3>{detail.data.subject || '(无主题)'}</h3>
                <p>
                  {detail.data.from_name
                    ? `${detail.data.from_name} <${detail.data.from_address}>`
                    : detail.data.from_address}
                </p>
                <p className="automation-muted-cell">收件：{detail.data.recipient}</p>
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
                title={detail.data.subject || '导入邮件正文'}
                aria-label={detail.data.subject || '导入邮件正文'}
                sandbox="allow-downloads"
                referrerPolicy="no-referrer"
                srcDoc={buildEmailSrcDoc(detail.data.html_content || '')}
              />
            ) : selectedBodyMode === 'text' ? (
              <pre className="remote-message-body">{detail.data.text_content}</pre>
            ) : (
              <EmptyState label="无正文内容" />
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
