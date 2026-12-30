import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  BellOff,
  CheckCheck,
  ChevronDown,
  FileDown,
  Loader2,
  Mail,
  Megaphone,
  RefreshCw,
  X
} from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { toast } from 'sonner';
import type { AppNotification, Announcement } from '../../api';
import { api, patchJSON, postJSON } from '../../api';
import { useText } from '../../locales';
import { queryKeys } from '../../lib/queryKeys';
import {
  buildUserAuthzSnapshot,
  getAuthzStateSnapshot,
  handleAuthzChangedNotification,
} from '../../lib/authzGeneration';
import { relativeTime } from '../../lib/display';
import { hasAdminPermission } from '../../features/admin/permissions';
import { sseStream } from '../../lib/sse';
import { useAppStore, type MailNotification } from '../../store';
import type { MeResponse } from '../../types';
import { markdownToText, simpleMarkdownToHTML } from '../../lib/markdown';
import { useAuthzGeneration, useSessionUser } from '../../hooks/useSessionUser';
import { useVisibleRefetchInterval } from '../../hooks/useVisibleRefetchInterval';
import { SegmentedTabs, type SegmentedTabItem } from '../shared';

type UnreadCount = {
  unread: number;
};

type NotificationTab = 'all' | 'mail' | 'announcement' | 'system';

type FeedEntry =
  | { kind: 'mail'; key: string; createdAt: number; mail: MailNotification }
  | { kind: 'announcement'; key: string; createdAt: number; announcement: Announcement }
  | { kind: 'system'; key: string; createdAt: number; notification: AppNotification };

function formatBadgeCount(count: number) {
  return count > 99 ? '99+' : count;
}

function parseTimestamp(value?: string) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isPermanentSseError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ('name' in err && err.name === 'SSEAuthError') return true;
  if ('status' in err && (err.status === 401 || err.status === 403)) return true;
  return false;
}

function getStreamAsyncIterator<T>(
  iterable: AsyncIterable<T> | Iterable<T>
): AsyncIterator<T> | null {
  if (iterable && typeof (iterable as AsyncIterable<T>)[Symbol.asyncIterator] === 'function') {
    return (iterable as AsyncIterable<T>)[Symbol.asyncIterator]();
  }
  return null;
}

const DEFAULT_RECONNECT_BASE_MS = 1500;
const DEFAULT_RECONNECT_MAX_MS = 30000;
const EXPORT_TASK_REF_PATTERN = /\b((?:app|admin)_export_\d+)\b/;

/** 安全解析 EXPORT_COMPLETED 通知中的任务引用号（仅用于跳转定位，不构成授权依据）。 */
// eslint-disable-next-line react-refresh/only-export-components
export function parseExportNotificationTaskRef(
  message: string | null | undefined
): { side: 'app' | 'admin'; taskRef: string } | null {
  if (!message) return null;
  const match = message.match(EXPORT_TASK_REF_PATTERN);
  if (!match) return null;
  const taskRef = match[1];
  return {
    side: taskRef.startsWith('admin_') ? 'admin' : 'app',
    taskRef,
  };
}

/** 通知流受控指数退避延迟（上限 30s）。 */
// eslint-disable-next-line react-refresh/only-export-components
export function notificationReconnectDelayMs(
  attempt: number,
  baseMs = DEFAULT_RECONNECT_BASE_MS,
  maxMs = DEFAULT_RECONNECT_MAX_MS
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export type NotificationBellProps = {
  /** 可选：通知流断连重连基础退避毫秒数（默认 1500ms）。 */
  reconnectBaseDelayMs?: number;
};

export function NotificationBell({
  reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_MS,
}: NotificationBellProps = {}) {
  const queryClient = useQueryClient();
  const text = useText();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<NotificationTab>('all');
  const [expandedAnnouncementId, setExpandedAnnouncementId] = useState<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const sessionUser = useSessionUser();
  const authzState = useAuthzGeneration();
  const userId = sessionUser?.id ?? null;
  const authzSignatureScope =
    authzState.snapshot?.signature ??
    buildUserAuthzSnapshot(sessionUser)?.signature ??
    'anon';

  const notificationsQueryKey =
    userId != null
      ? (['notifications', userId, authzSignatureScope] as const)
      : (['notifications'] as const);
  const notificationsUnreadQueryKey =
    userId != null
      ? (['notifications-unread-count', userId, authzSignatureScope] as const)
      : (['notifications-unread-count'] as const);
  const announcementsQueryKey =
    userId != null ? (['announcements', userId] as const) : (['announcements'] as const);
  const announcementsUnreadQueryKey =
    userId != null
      ? (['announcements-unread-count', userId] as const)
      : (['announcements-unread-count'] as const);

  const language = useAppStore((s) => s.language);
  const isZh = language === 'zh-CN';
  const mailNotifications = useAppStore((s) => s.mailNotifications);
  const clearMailNotifications = useAppStore((s) => s.clearMailNotifications);
  const navigatePath = useAppStore((s) => s.navigatePath);
  const setPage = useAppStore((s) => s.setPage);

  const notificationsInterval = useVisibleRefetchInterval(30000);

  // 切换账号或授权代次时立即重置本地展开态，避免串显上一账号内容
  useEffect(() => {
    setExpandedAnnouncementId(null);
  }, [userId, authzSignatureScope]);

  // 系统告警查询（已登录时按账号与授权签名隔离缓存，匿名/单测上下文保持兼容根键）
  const notifications = useQuery({
    queryKey: notificationsQueryKey,
    queryFn: () => api<AppNotification[]>('/api/notifications?limit=8'),
    refetchInterval: notificationsInterval,
    retry: false
  });

  const unread = useQuery({
    queryKey: notificationsUnreadQueryKey,
    queryFn: () => api<UnreadCount>('/api/notifications/unread-count'),
    refetchInterval: notificationsInterval,
    retry: false
  });

  // 站点公告查询（已登录时按账号隔离已读状态与未读计数）
  const announcements = useQuery({
    queryKey: announcementsQueryKey,
    queryFn: () => api<Announcement[]>('/api/announcements?limit=5'),
    refetchInterval: notificationsInterval,
    retry: false
  });

  const announcementUnread = useQuery({
    queryKey: announcementsUnreadQueryKey,
    queryFn: () => api<UnreadCount>('/api/announcements/unread-count'),
    refetchInterval: notificationsInterval,
    retry: false
  });

  // 系统告警实时推送订阅：
  // 1. 账号切换或授权签名变化时中止旧流并重建，按账号/代次严格隔离；
  // 2. 断连后按受控指数退避重连，仅在真实建立流连接（onOpen）后自动重查 ['me'] 与告警计数，绝不在失败重试期间误刷；
  // 3. 收到 401/403 立即终止重连；收到 authz_changed 触发受控重核与细粒度失权清理。
  useEffect(() => {
    const controller = new AbortController();
    const capturedUserId = userId;
    const capturedSignature = authzSignatureScope;
    let attempt = 0;
    let disconnected = false;

    const isCurrentAuthzScope = () => {
      if (controller.signal.aborted) return false;
      const liveAuthz = getAuthzStateSnapshot(queryClient);
      if (liveAuthz.initialized) {
        const liveUserId = liveAuthz.snapshot?.userId ?? null;
        const liveSignature = liveAuthz.snapshot?.signature ?? 'anon';
        return liveUserId === capturedUserId && liveSignature === capturedSignature;
      }
      const liveUser = queryClient.getQueryData<MeResponse>(queryKeys.me)?.user ?? null;
      const liveUserId = liveUser?.id ?? null;
      const liveSignature = buildUserAuthzSnapshot(liveUser)?.signature ?? 'anon';
      return liveUserId === capturedUserId && liveSignature === capturedSignature;
    };

    const onOnline = () => {
      if (!isCurrentAuthzScope()) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    };
    window.addEventListener('online', onOnline);

    const processNotification = (notification: AppNotification): boolean => {
      if (!isCurrentAuthzScope()) {
        controller.abort();
        return false;
      }
      attempt = 0;
      if (notification.type === 'authz_changed') {
        void handleAuthzChangedNotification(queryClient);
        return true;
      }
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications-unread-count'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications-dashboard'] });
      if (notification.message) {
        if (notification.type === 'EXPORT_COMPLETED') {
          toast.success(notification.message);
        } else {
          toast.warning(notification.message);
        }
      }
      return true;
    };

    void (async () => {
      while (!controller.signal.aborted && isCurrentAuthzScope()) {
        const openedAt = Date.now();
        let streamOpened = false;
        try {
          const stream = sseStream<AppNotification>('/api/notification-stream', {
            signal: controller.signal,
            maxRetries: 0,
            onOpen: () => {
              if (!isCurrentAuthzScope()) {
                controller.abort();
                return;
              }
              streamOpened = true;
              if (disconnected) {
                disconnected = false;
                void queryClient.invalidateQueries({ queryKey: queryKeys.me });
                void queryClient.invalidateQueries({ queryKey: ['notifications'] });
                void queryClient.invalidateQueries({ queryKey: ['notifications-unread-count'] });
                void queryClient.invalidateQueries({ queryKey: ['notifications-dashboard'] });
              }
            },
          });
          const asyncIterator = getStreamAsyncIterator(stream);
          if (!asyncIterator) {
            // 兼容单测中返回同步空数组的 sseStream mock：消费完即结束，不空转重连
            for await (const notification of stream) {
              if (!processNotification(notification)) break;
            }
            break;
          }

          for await (const notification of stream) {
            if (!processNotification(notification)) break;
          }

          if (controller.signal.aborted || !isCurrentAuthzScope()) break;
          disconnected = true;
          if (streamOpened && Date.now() - openedAt >= 5000) attempt = 0;
        } catch (err) {
          if (controller.signal.aborted || !isCurrentAuthzScope()) break;
          if (isPermanentSseError(err)) break;
          disconnected = true;
          if (streamOpened && Date.now() - openedAt >= 5000) attempt = 0;
        }

        if (controller.signal.aborted || !isCurrentAuthzScope()) break;
        const delayMs = notificationReconnectDelayMs(attempt, reconnectBaseDelayMs);
        attempt += 1;
        const waited = await waitAbortable(delayMs, controller.signal);
        if (!waited || controller.signal.aborted || !isCurrentAuthzScope()) break;
      }
    })();

    return () => {
      window.removeEventListener('online', onOnline);
      controller.abort();
    };
  }, [queryClient, userId, authzSignatureScope, reconnectBaseDelayMs]);

  // 站点公告实时推送订阅（随账号隔离重建）
  useEffect(() => {
    const controller = new AbortController();
    const capturedUserId = userId;
    void (async () => {
      try {
        for await (const _announcement of sseStream<Announcement>('/api/announcement-stream', { signal: controller.signal })) {
          if (controller.signal.aborted) break;
          const liveAuthz = getAuthzStateSnapshot(queryClient);
          const liveUserId = liveAuthz.initialized
            ? (liveAuthz.snapshot?.userId ?? null)
            : (queryClient.getQueryData<MeResponse>(queryKeys.me)?.user?.id ?? null);
          if (liveUserId !== capturedUserId) {
            controller.abort();
            break;
          }
          void queryClient.invalidateQueries({ queryKey: ['announcements'] });
          void queryClient.invalidateQueries({ queryKey: ['announcements-unread-count'] });
        }
      } catch {
        // 推送流断连后自动回退到定时轮询
      }
    })();
    return () => controller.abort();
  }, [queryClient, userId]);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeByKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', closeByKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', closeByKey);
    };
  }, [open]);

  const markNotifRead = useMutation({
    mutationFn: (id: number) => patchJSON<AppNotification>(`/api/notifications/${id}/read`, {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications-unread-count'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications-dashboard'] });
    }
  });

  const markAllNotifsRead = useMutation({
    mutationFn: () => postJSON('/api/notifications/read-all', {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications-unread-count'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications-dashboard'] });
    }
  });

  const markAnnouncementRead = useMutation({
    mutationFn: (id: number) => patchJSON<Announcement>(`/api/announcements/${id}/read`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['announcements'] });
      queryClient.invalidateQueries({ queryKey: ['announcements-unread-count'] });
    }
  });

  const sysCount = unread.data?.unread ?? 0;
  const annCount = announcementUnread.data?.unread ?? 0;
  const mailCount = mailNotifications.length;
  const totalCount = mailCount + annCount + sysCount;

  const mailItems = useMemo(() => mailNotifications.slice(0, 8), [mailNotifications]);
  const annItems = useMemo(
    () => (Array.isArray(announcements.data) ? announcements.data : []).slice(0, 5),
    [announcements.data]
  );
  const sysList = useMemo(
    () => (Array.isArray(notifications.data) ? notifications.data : []),
    [notifications.data]
  );

  // 全部视图按时间倒序混合聚合，绝不渲染空分区
  const aggregatedFeed = useMemo<FeedEntry[]>(() => {
    const entries: FeedEntry[] = [
      ...mailItems.map((mail) => ({
        kind: 'mail' as const,
        key: `mail-${mail.id}`,
        createdAt: parseTimestamp(mail.created_at),
        mail
      })),
      ...annItems.map((announcement) => ({
        kind: 'announcement' as const,
        key: `ann-${announcement.id}`,
        createdAt: parseTimestamp(announcement.created_at),
        announcement
      })),
      ...sysList.map((notification) => ({
        kind: 'system' as const,
        key: `sys-${notification.id}`,
        createdAt: parseTimestamp(notification.created_at),
        notification
      }))
    ];
    entries.sort((a, b) => b.createdAt - a.createdAt);
    return entries;
  }, [mailItems, annItems, sysList]);

  const tabItems = useMemo<Array<SegmentedTabItem<NotificationTab>>>(
    () => [
      {
        value: 'all',
        label: isZh ? '全部' : 'All',
        badge: totalCount > 0 ? formatBadgeCount(totalCount) : undefined
      },
      {
        value: 'mail',
        label: isZh ? '新邮件' : 'Mail',
        badge: mailCount > 0 ? formatBadgeCount(mailCount) : undefined
      },
      {
        value: 'announcement',
        label: isZh ? '公告' : 'News',
        badge: annCount > 0 ? formatBadgeCount(annCount) : undefined
      },
      {
        value: 'system',
        label: isZh ? '告警' : 'Alerts',
        badge: sysCount > 0 ? formatBadgeCount(sysCount) : undefined
      }
    ],
    [isZh, totalCount, mailCount, annCount, sysCount]
  );

  const handleMarkAllRead = () => {
    if (sysCount > 0) {
      markAllNotifsRead.mutate();
    }
    if (annCount > 0) {
      const unreadIds = Array.from(
        new Set((announcements.data ?? []).filter((ann) => !ann.read).map((ann) => ann.id))
      );
      unreadIds.forEach((id) => {
        markAnnouncementRead.mutate(id);
      });
    }
    if (mailCount > 0) {
      clearMailNotifications();
    }
  };

  const handleOpenMail = (mail: MailNotification) => {
    const mailbox = mail.mailbox_email;
    const store = useAppStore.getState();
    if (store.email !== mailbox) {
      store.setEmail(mailbox);
    }
    setPage('inbox');
    setOpen(false);
  };

  const handleToggleAnnouncement = (ann: Announcement) => {
    if (!ann.read) {
      markAnnouncementRead.mutate(ann.id);
    }
    setExpandedAnnouncementId((prev) => (prev === ann.id ? null : ann.id));
  };

  const canNavigateAdminExport = useMemo(
    () => hasAdminPermission(sessionUser, 'exports'),
    [sessionUser]
  );

  const resolveExportTargetPath = (notification: AppNotification): string | null => {
    if (notification.type !== 'EXPORT_COMPLETED') return null;
    const parsed = parseExportNotificationTaskRef(notification.message);
    if (!parsed) return null;
    if (parsed.side === 'admin') {
      // 旧通知仅供定位，不作为授权依据；用户失去管理导出权限（含仅撤 exports）时不再提供管理端跳转
      if (!canNavigateAdminExport) return null;
      return `/admin/tasks?task_ref=${encodeURIComponent(parsed.taskRef)}`;
    }
    return `/app/tasks?task_ref=${encodeURIComponent(parsed.taskRef)}`;
  };

  const handleReadSystem = (notification: AppNotification) => {
    if (notification.type === 'EXPORT_COMPLETED') {
      const exportTargetPath = resolveExportTargetPath(notification);
      if (exportTargetPath) {
        if (!navigatePath(exportTargetPath)) return;
        setOpen(false);
      }
      if (!notification.read) {
        markNotifRead.mutate(notification.id);
      }
      return;
    }
    if (['FEEDBACK_NEW', 'FEEDBACK_REPLY', 'FEEDBACK_CLOSED'].includes(notification.type)) {
      // 通知没有工单 ID，标题可重复且可能被截断。只打开对应的工单列表。
      const target = notification.user_id == null ? 'admin-feedback' : 'feedback';
      const targetPath = target === 'admin-feedback' ? '/admin/feedback' : '/app/feedback';
      if (!navigatePath(targetPath, { fallbackPage: target })) return;
      void queryClient.invalidateQueries({
        queryKey: target === 'feedback' ? queryKeys.feedback.tickets : queryKeys.admin.feedbackTicketsRoot
      });
      setOpen(false);
    }
    if (!notification.read) {
      markNotifRead.mutate(notification.id);
    }
  };

  const isMarkAllPending = markAllNotifsRead.isPending || markAnnouncementRead.isPending;

  const statusPillText = totalCount > 0
    ? text.notifications.unread.replace('{count}', String(totalCount))
    : text.announcements.allCaughtUp;

  const popoverTitle = totalCount > 0
    ? `${text.notifications.title} (${formatBadgeCount(totalCount)})`
    : text.notifications.title;

  const allTabLoading =
    (announcements.isLoading || notifications.isLoading) &&
    aggregatedFeed.length === 0 &&
    !announcements.isError &&
    !notifications.isError;

  const allTabHasErrors = announcements.isError || notifications.isError;

  const renderMailRow = (mail: MailNotification, showTypeTag: boolean) => (
    <button
      key={`mail-${mail.id}`}
      className="notification-item notification-item-unread message-center-mail-item"
      type="button"
      onClick={() => handleOpenMail(mail)}
    >
      <span className="notification-icon message-center-icon-mail" aria-hidden="true">
        <Mail size={14} />
      </span>
      <span className="notification-copy">
        <span className="notification-item-head">
          <span className="notification-item-title-wrap">
            <b>{mail.from_name || mail.from_address}</b>
            <span className="notification-unread-dot" aria-hidden="true" />
          </span>
          {showTypeTag && (
            <span className="notification-type-tag notification-type-tag-mail">
              {isZh ? '新邮件' : 'Mail'}
            </span>
          )}
        </span>
        <span className="notification-preview">{mail.subject || text.common.noSubject}</span>
        <small>{relativeTime(mail.created_at)}</small>
      </span>
    </button>
  );

  const renderAnnouncementRow = (ann: Announcement, showTypeTag: boolean) => {
    const isExpanded = expandedAnnouncementId === ann.id;
    const previewText = markdownToText(ann.content);

    return (
      <div
        key={`ann-${ann.id}`}
        className={`notification-announcement-card ${ann.read ? '' : 'notification-announcement-card-unread'} ${isExpanded ? 'notification-announcement-card-expanded' : ''}`}
      >
        <button
          className={`notification-item message-center-announcement-item ${ann.read ? '' : 'notification-item-unread'}`}
          type="button"
          aria-expanded={isExpanded}
          onClick={() => handleToggleAnnouncement(ann)}
        >
          <span className="notification-icon message-center-icon-announcement" aria-hidden="true">
            <Megaphone size={14} />
          </span>
          <span className="notification-copy">
            <span className="notification-item-head">
              <span className="notification-item-title-wrap">
                <b>{ann.title}</b>
                {!ann.read && <span className="notification-unread-dot" aria-hidden="true" />}
              </span>
              <span className="notification-item-meta">
                {showTypeTag && (
                  <span className="notification-type-tag notification-type-tag-announcement">
                    {isZh ? '公告' : 'News'}
                  </span>
                )}
                <ChevronDown
                  size={13}
                  aria-hidden="true"
                  className={`notification-expand-chevron ${isExpanded ? 'is-expanded' : ''}`}
                />
              </span>
            </span>
            {!isExpanded && <span className="notification-preview">{previewText}</span>}
            <small>{relativeTime(ann.created_at)}</small>
          </span>
        </button>
        <AnimatePresence>
          {isExpanded && (
            <motion.div
              className="message-center-announcement-body"
              initial={shouldReduceMotion ? false : { height: 0, opacity: 0 }}
              animate={shouldReduceMotion ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
              exit={shouldReduceMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
              transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            >
              <div
                className="message-center-markdown"
                dangerouslySetInnerHTML={{ __html: simpleMarkdownToHTML(ann.content) }}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  };

  const renderSystemRow = (notification: AppNotification, showTypeTag: boolean) => {
    const isExportCompleted = notification.type === 'EXPORT_COMPLETED';
    const exportTargetPath = isExportCompleted ? resolveExportTargetPath(notification) : null;

    return (
      <button
        key={`sys-${notification.id}`}
        className={`notification-item ${notification.read ? '' : 'notification-item-unread'}`}
        type="button"
        data-notification-type={notification.type}
        data-export-notification-target={exportTargetPath ?? undefined}
        onClick={() => handleReadSystem(notification)}
      >
        <span
          className={`notification-icon notification-icon-${notificationSeverity(notification.type)}`}
          aria-hidden="true"
        >
          {isExportCompleted ? <FileDown size={14} /> : <AlertTriangle size={14} />}
        </span>
        <span className="notification-copy">
          <span className="notification-item-head">
            <span className="notification-item-title-wrap">
              <b>{notificationLabel(notification.type, text, isZh)}</b>
              {!notification.read && <span className="notification-unread-dot" aria-hidden="true" />}
            </span>
            {showTypeTag && (
              <span
                className={`notification-type-tag ${isExportCompleted ? 'notification-type-tag-mail' : 'notification-type-tag-system'}`}
              >
                {isExportCompleted ? (isZh ? '导出' : 'Export') : isZh ? '告警' : 'Alert'}
              </span>
            )}
          </span>
          <span className="notification-preview">{notification.message}</span>
          <span className="flex items-center justify-between gap-2">
            <small>{relativeTime(notification.created_at)}</small>
            {exportTargetPath ? (
              <span className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--primary)]">
                <span>{isZh ? '查看任务' : 'View task'}</span>
                <ArrowUpRight size={11} aria-hidden="true" />
              </span>
            ) : null}
          </span>
        </span>
      </button>
    );
  };

  return (
    <div className="notification-bell" ref={menuRef}>
      <button
        className={`notification-trigger ${open ? 'notification-trigger-active' : ''}`}
        type="button"
        title={popoverTitle}
        aria-label={popoverTitle}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((value) => !value)}
      >
        <Bell size={17} />
        {totalCount > 0 && (
          <span className="notification-count">{formatBadgeCount(totalCount)}</span>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            className="notification-popover message-center-popover"
            initial={shouldReduceMotion ? false : { opacity: 0, y: -8, scale: 0.96 }}
            animate={shouldReduceMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.96 }}
            transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            {/* 顶部头栏 */}
            <div className="notification-popover-head">
              <div className="notification-head-title">
                <h2>{text.notifications.title}</h2>
                <span
                  className={`notification-unread-pill ${totalCount > 0 ? 'notification-unread-pill-active' : 'notification-unread-pill-quiet'}`}
                >
                  {statusPillText}
                </span>
              </div>

              {totalCount > 0 && (
                <button
                  className="notification-mark-all-btn"
                  type="button"
                  title={text.notifications.markAllRead}
                  aria-label={text.notifications.markAllRead}
                  onClick={handleMarkAllRead}
                  disabled={isMarkAllPending}
                >
                  <CheckCheck size={13} />
                  <span>{text.notifications.markAllRead}</span>
                </button>
              )}
            </div>

            {/* 分类筛选 Tabs */}
            <div className="notification-tabs-bar">
              <SegmentedTabs
                size="xs"
                fullWidth
                ariaLabel={text.notifications.title}
                value={activeTab}
                items={tabItems}
                onValueChange={(nextTab) => setActiveTab(nextTab)}
              />
            </div>

            {/* 智能内容区 */}
            <div className="notification-feed">
              {activeTab === 'all' && (
                <>
                  {announcements.isError && (
                    <NotificationSectionError
                      compact
                      label={
                        announcements.error instanceof Error
                          ? announcements.error.message
                          : text.announcements.loadError
                      }
                      retryLabel={text.common.retry}
                      onRetry={() => {
                        void announcements.refetch();
                      }}
                      isPending={announcements.isFetching}
                    />
                  )}
                  {notifications.isError && (
                    <NotificationSectionError
                      compact
                      label={
                        notifications.error instanceof Error
                          ? notifications.error.message
                          : text.notifications.empty
                      }
                      retryLabel={text.common.retry}
                      onRetry={() => {
                        void notifications.refetch();
                      }}
                      isPending={notifications.isFetching}
                    />
                  )}

                  {allTabLoading ? (
                    <NotificationSectionEmpty
                      icon={<Loader2 size={16} className="animate-spin" />}
                      label={text.common.loading}
                    />
                  ) : aggregatedFeed.length === 0 && !allTabHasErrors ? (
                    <NotificationSectionEmpty
                      icon={<BellOff size={18} strokeWidth={1.7} />}
                      label={text.announcements.allCaughtUp}
                      description={
                        isZh
                          ? '新邮件、站点公告与系统告警会第一时间出现在这里。'
                          : 'New mail, announcements and system alerts will appear here.'
                      }
                    />
                  ) : (
                    aggregatedFeed.map((entry) => {
                      if (entry.kind === 'mail') return renderMailRow(entry.mail, true);
                      if (entry.kind === 'announcement') return renderAnnouncementRow(entry.announcement, true);
                      return renderSystemRow(entry.notification, true);
                    })
                  )}
                </>
              )}

              {activeTab === 'mail' && (
                <>
                  {mailItems.length === 0 ? (
                    <NotificationSectionEmpty
                      tone="mail"
                      icon={<Mail size={18} strokeWidth={1.7} />}
                      label={text.notifications.noMailNotifications}
                      description={
                        isZh
                          ? '新收到的邮件提醒会实时出现在此处，点击即可直达收件箱。'
                          : 'Incoming mail alerts will appear here. Click any item to open the inbox.'
                      }
                    />
                  ) : (
                    <>
                      <div className="notification-subbar">
                        <span>
                          {isZh
                            ? `${mailCount} 封新邮件 · 点击直达收件箱`
                            : `${mailCount} new · click to open inbox`}
                        </span>
                        <button
                          type="button"
                          className="notification-subbar-clear"
                          title={text.notifications.clearMailNotifications}
                          aria-label={text.notifications.clearMailNotifications}
                          onClick={() => clearMailNotifications()}
                        >
                          <X size={12} />
                          <span>{isZh ? '清空' : 'Clear'}</span>
                        </button>
                      </div>
                      {mailItems.map((mail) => renderMailRow(mail, false))}
                    </>
                  )}
                </>
              )}

              {activeTab === 'announcement' && (
                <>
                  {announcements.isLoading ? (
                    <NotificationSectionEmpty
                      icon={<Loader2 size={16} className="animate-spin" />}
                      label={text.common.loading}
                    />
                  ) : announcements.isError ? (
                    <NotificationSectionError
                      label={
                        announcements.error instanceof Error
                          ? announcements.error.message
                          : text.announcements.loadError
                      }
                      retryLabel={text.common.retry}
                      onRetry={() => {
                        void announcements.refetch();
                      }}
                      isPending={announcements.isFetching}
                    />
                  ) : annItems.length === 0 ? (
                    <NotificationSectionEmpty
                      tone="announcement"
                      icon={<Megaphone size={18} strokeWidth={1.7} />}
                      label={text.announcements.noAnnouncements}
                      description={
                        isZh
                          ? '站点维护与功能更新公告会在此推送。'
                          : 'Service updates and maintenance notices will appear here.'
                      }
                    />
                  ) : (
                    annItems.map((ann) => renderAnnouncementRow(ann, false))
                  )}
                </>
              )}

              {activeTab === 'system' && (
                <>
                  {notifications.isLoading ? (
                    <NotificationSectionEmpty
                      icon={<Loader2 size={16} className="animate-spin" />}
                      label={text.common.loading}
                    />
                  ) : notifications.isError ? (
                    <NotificationSectionError
                      label={
                        notifications.error instanceof Error
                          ? notifications.error.message
                          : text.notifications.empty
                      }
                      retryLabel={text.common.retry}
                      onRetry={() => {
                        void notifications.refetch();
                      }}
                      isPending={notifications.isFetching}
                    />
                  ) : sysList.length === 0 ? (
                    <NotificationSectionEmpty
                      icon={<BellOff size={18} strokeWidth={1.7} />}
                      label={text.notifications.empty}
                      description={
                        isZh
                          ? 'MX 解析异常或域名到期等系统告警会在此提醒。'
                          : 'MX resolution and domain expiry alerts will appear here.'
                      }
                    />
                  ) : (
                    sysList.map((notification) => renderSystemRow(notification, false))
                  )}
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function NotificationSectionEmpty({
  icon,
  label,
  description,
  tone = 'neutral'
}: {
  icon: React.ReactNode;
  label: string;
  description?: string;
  tone?: 'mail' | 'announcement' | 'neutral';
}) {
  return (
    <div className={`notification-empty notification-empty-${tone}`} role="status">
      <span className="notification-empty-badge" aria-hidden="true">
        {icon}
      </span>
      <span className="notification-empty-label">{label}</span>
      {description && <p className="notification-empty-desc">{description}</p>}
    </div>
  );
}

function NotificationSectionError({
  label,
  retryLabel,
  onRetry,
  isPending,
  compact = false
}: {
  label: string;
  retryLabel: string;
  onRetry: () => void;
  isPending: boolean;
  compact?: boolean;
}) {
  return (
    <div
      className={`notification-error ${compact ? 'notification-error-compact' : ''}`}
      role="alert"
    >
      <span className="notification-error-text">{label}</span>
      <button
        type="button"
        className="notification-error-retry"
        onClick={onRetry}
        disabled={isPending}
      >
        <RefreshCw size={12} className={isPending ? 'animate-spin' : ''} />
        {retryLabel}
      </button>
    </div>
  );
}

function notificationLabel(type: string, text: ReturnType<typeof useText>, isZh: boolean) {
  switch (type) {
    case 'EXPORT_COMPLETED':
      return isZh ? '数据导出完成' : 'Export completed';
    case 'FEEDBACK_NEW':
    case 'FEEDBACK_REPLY':
    case 'FEEDBACK_CLOSED':
      return text.page.feedback;
    case 'MX_FAILED':
      return text.notifications.types.mxFailed;
    case 'MX_RECOVERED':
      return text.notifications.types.mxRecovered;
    case 'DOMAIN_EXPIRING':
      return text.notifications.types.domainExpiring;
    case 'DOMAIN_EXPIRED':
      return text.notifications.types.domainExpired;
    default:
      return type.replaceAll('_', ' ').toLowerCase();
  }
}

function notificationSeverity(type: string) {
  if (type === 'MX_RECOVERED' || type === 'EXPORT_COMPLETED') return 'ok';
  if (type === 'DOMAIN_EXPIRING') return 'warning';
  return 'critical';
}
