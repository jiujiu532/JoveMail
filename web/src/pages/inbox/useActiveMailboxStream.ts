import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { InboxSSEEvent, MessageSummary, PaginatedResponse } from '../../api';
import { parseFromAddress } from '../../api';
import { useBrowserNotification } from '../../hooks/useBrowserNotification';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { SSEAuthError, sseStream } from '../../lib/sse';

type ActiveMailboxStreamOptions = {
  email: string;
  onMessage: () => void;
};

const OUTER_RECONNECT_LIMIT = 3;

export function useActiveMailboxStream({ email, onMessage }: ActiveMailboxStreamOptions) {
  const queryClient = useQueryClient();
  const text = useText();
  const addMailNotification = useAppStore((state) => state.addMailNotification);
  const setPage = useAppStore((state) => state.setPage);
  const { notify } = useBrowserNotification();
  const [sseGen, setSseGen] = useState(0);
  const sseErrorCooldownRef = useRef(0);
  const outerReconnectsRef = useRef(0);
  const onMessageRef = useRef(onMessage);
  const labelsRef = useRef({
    toastNewMail: text.toast.newMail,
    notificationTitle: text.notifications.newMail,
    noSubject: text.common.noSubject
  });

  onMessageRef.current = onMessage;
  labelsRef.current = {
    toastNewMail: text.toast.newMail,
    notificationTitle: text.notifications.newMail,
    noSubject: text.common.noSubject
  };

  useEffect(() => {
    outerReconnectsRef.current = 0;
  }, [email]);

  useEffect(() => {
    if (!email) return undefined;
    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    const url = new URL('/api/inbox-stream', window.location.origin);
    url.searchParams.set('email', email);

    async function refreshMessages(id: string) {
      const queryKey = ['emails', email, 1, useAppStore.getState().apiKey];
      const page = queryClient.getQueryCache().find<PaginatedResponse<MessageSummary>>({ queryKey });
      // 其他分页只标记过期，切回首页时由挂载触发读取。
      void queryClient.invalidateQueries({ queryKey: ['emails', email], refetchType: 'none' });
      if (!page) return;
      let data = page.state.data;
      if (page.state.fetchStatus === 'fetching') {
        // 等原 GET 结束再核对；突发通知中第一个缺失 ID 发起补读后，promise 已换新。
        const pending = page.promise;
        data = await pending?.catch(() => undefined);
        if (!data || controller.signal.aborted || page.promise !== pending) return;
      }
      // 首读早已失败时没有缓存；之后独立到达的新通知仍应触发正常读取。
      if (!page.isActive() || (Array.isArray(data?.items) && data.items.some((item) => item.id === id))) return;
      void queryClient.refetchQueries({ queryKey, exact: true, type: 'active' }, { cancelRefetch: false });
    }

    void (async () => {
      try {
        for await (const event of sseStream<InboxSSEEvent>(url.toString(), { signal: controller.signal })) {
          if (controller.signal.aborted) return;
          outerReconnectsRef.current = 0;
          onMessageRef.current();
          void refreshMessages(event.id);
          queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
          toast.info(labelsRef.current.toastNewMail);
          const parsed = parseFromAddress(event.from);
          addMailNotification({
            id: event.id,
            from_address: parsed.from_address,
            from_name: parsed.from_name,
            subject: event.subject,
            mailbox_email: event.recipient,
            created_at: event.created_at
          });
          notify(
            `${labelsRef.current.notificationTitle}: ${parsed.from_name || parsed.from_address}`,
            {
              body: event.subject || labelsRef.current.noSubject,
              tag: `mail-${event.id}`,
              onClick: () => setPage('inbox')
            }
          );
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof SSEAuthError || outerReconnectsRef.current >= OUTER_RECONNECT_LIMIT) return;
        outerReconnectsRef.current += 1;
        const now = Date.now();
        const elapsed = now - sseErrorCooldownRef.current;
        if (elapsed >= 30000) {
          sseErrorCooldownRef.current = now;
          toast.error(error instanceof Error ? error.message : String(error));
        }
        const cooldownDelay = elapsed >= 30000 ? 5000 : Math.max(5000, 30000 - elapsed);
        reconnectTimer = setTimeout(() => setSseGen((g) => g + 1), cooldownDelay);
      }
    })();
    return () => {
      controller.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [email, queryClient, addMailNotification, notify, setPage, sseGen]);
}
