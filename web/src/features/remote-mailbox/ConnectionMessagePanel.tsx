import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmModal, EmptyState, StatusPill } from '../../components/shared';
import { Button } from '../../components/ui';
import { buildEmailSrcDoc } from '../../lib/emailHtml';
import { useText } from '../../locales';
import { resolveRemoteMessageBodyMode } from './messageBodyMode';
import {
  deleteRemoteMessage,
  getRemoteMessage,
  listRemoteLiveMessages,
  listRemoteMessages,
  markRemoteMessageRead,
  remoteMailboxKeys,
  type LiveRemoteMessage
} from './remoteMailboxApi';
import type { RemoteConnection } from './types';

export type MobileMailStage = 'list' | 'detail';

type Props = {
  connection: RemoteConnection;
  mobileStage: MobileMailStage;
  onMobileStageChange: (stage: MobileMailStage) => void;
  onBackToAccounts?: () => void;
};

export function ConnectionMessagePanel({
  connection,
  mobileStage,
  onMobileStageChange,
  onBackToAccounts
}: Props) {
  const text = useText();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState<'imported' | 'live'>('imported');
  const [folder, setFolder] = useState('inbox');
  const [searchQ, setSearchQ] = useState('');

  const messages = useQuery({
    queryKey: [...remoteMailboxKeys.messages(connection.id), sourceMode, folder, searchQ] as const,
    queryFn: async () => {
      if (sourceMode === 'live') {
        const live = await listRemoteLiveMessages(connection.id, {
          folder,
          q: searchQ || undefined,
          top: 50
        });
        return live.messages;
      }
      const data = await listRemoteMessages(connection.id, {
        q: searchQ || undefined
      });
      return Array.isArray(data) ? data : data.items;
    }
  });

  const detail = useQuery({
    queryKey: remoteMailboxKeys.message(connection.id, selectedId || ''),
    queryFn: () => getRemoteMessage(connection.id, selectedId || ''),
    enabled: Boolean(selectedId) && sourceMode === 'imported'
  });

  const selectedLive = useMemo(() => {
    if (sourceMode !== 'live' || !selectedId || !Array.isArray(messages.data)) return null;
    return (messages.data as LiveRemoteMessage[]).find((item) => item.provider_message_id === selectedId) || null;
  }, [messages.data, selectedId, sourceMode]);

  const markRead = useMutation({
    mutationFn: (messageId: string) => markRemoteMessageRead(connection.id, messageId),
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
    mutationFn: (messageId: string) => deleteRemoteMessage(connection.id, messageId),
    onSuccess: async () => {
      toast.success('已删除导入邮件');
      setPendingDeleteId(null);
      setSelectedId(null);
      onMobileStageChange('list');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.messages(connection.id) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const list = Array.isArray(messages.data) ? messages.data : [];
  const selectedBodyMode = detail.data ? resolveRemoteMessageBodyMode(detail.data) : 'empty';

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
                  </p>
                </div>
              </header>
              <div className="remote-message-detail-body">
                <pre className="whitespace-pre-wrap text-sm">{selectedLive.preview || '(无预览)'}</pre>
              </div>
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
              <Button
                variant="ghost"
                size="sm"
                leadingIcon={<Trash2 size={14} />}
                disabled={removeMessage.isPending}
                onClick={() => setPendingDeleteId(detail.data.id)}
              >
                删除
              </Button>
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
        title="删除导入邮件"
        description="将删除该连接下的导入邮件记录。此操作不可撤销。"
        confirmText="删除"
        cancelText="取消"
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
