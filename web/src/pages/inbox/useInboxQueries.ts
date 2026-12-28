import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery, type QueryClient } from '@tanstack/react-query';
import type { DomainAvailability, MailboxInfo, MailboxStats, MessageDetail, MessageSummary, PaginatedResponse, PublicDomainItem } from '../../api';
import { api } from '../../api';
import { useVisibleRefetchInterval } from '../../hooks/useVisibleRefetchInterval';
import { getAvailableDomains } from '../../lib/openapiClient';
import { queryKeys } from '../../lib/queryKeys';
import { invalidatePurchaseQuery } from '../mail/usePurchaseCount';
import { EMAIL_PAGE_SIZE, MAILBOX_PAGE_SIZE } from './utils';

// 两页共用同一快照。分组损坏或与前置限制矛盾时，不能按旧接口回退到随机公开域。
export function validDomainList(data?: DomainAvailability): data is DomainAvailability {
  if (!data) return false;
  const validName = (name: unknown) => typeof name === 'string' && /[^\s*.]/.test(name);
  const reason = data.public_unavailable_reason;
  if (reason !== undefined && typeof reason !== 'string') return false;
  const { public_domains: pool, private_domains: owned } = data;
  if (pool === undefined && owned === undefined) {
    return Array.isArray(data.domains) && data.domains.every(validName) && !(reason?.trim() && data.domains.length);
  }
  const validItem = (item: PublicDomainItem) => validName(item?.domain)
    && (item.root_ready === undefined || typeof item.root_ready === 'boolean')
    && (item.wildcard_ready === undefined || typeof item.wildcard_ready === 'boolean')
    && (item.capabilities === undefined || (Array.isArray(item.capabilities) && item.capabilities.every((cap) => typeof cap === 'string')));
  return Array.isArray(pool) && !(reason?.trim() && pool.length)
    && pool.every((item) => validItem(item) && item.mode === 'public')
    && (owned === undefined || (Array.isArray(owned) && owned.every((item) => validItem(item) && (item.mode === 'private' || item.mode === 'public'))));
}

export function useAvailableDomains(apiKey = '', enabled = true) {
  return useQuery({
    queryKey: queryKeys.domains.availableFor(apiKey),
    queryFn: () => apiKey ? getAvailableDomains({ apiKey }) : getAvailableDomains(),
    staleTime: 10_000,
    // 带 Key 的读取可能计量。重新开放时只恢复观察，避免 enabled 从 false 变为 true 自动重取旧快照。
    ...(apiKey ? {
      subscribed: enabled,
      refetchOnMount: false,
      retryOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false
    } : { enabled })
  });
}

export function invalidateMailboxInventory(client: QueryClient, apiKey: string) {
  void client.invalidateQueries({ queryKey: ['mailboxes'] });
  void client.invalidateQueries({ queryKey: ['mailbox-stats'] });
  void invalidatePurchaseQuery(client, queryKeys.quotaUsage);
  void client.invalidateQueries({ queryKey: queryKeys.stats });
  // 单域可能刚达到上限。只重查网页会话，提交时使用的 Key 仅标记过期，不追加计量请求。
  void invalidatePurchaseQuery(client, queryKeys.domains.availableFor());
  if (apiKey) void invalidatePurchaseQuery(client, queryKeys.domains.availableFor(apiKey), 'none');
}

type InboxQueriesOptions = {
  apiKey: string;
  domainsEnabled: boolean;
  email: string;
  mailboxQuery: string;
  mailboxPage: number;
  selectedID: string;
};

function readEmailPage(email: string, apiKey: string, page: number, signal: AbortSignal) {
  const params = new URLSearchParams({ email, page: String(page), per_page: String(EMAIL_PAGE_SIZE) });
  return api<PaginatedResponse<MessageSummary>>(`/api/emails?${params}`, { apiKey, signal });
}

export function useInboxQueries({
  apiKey,
  domainsEnabled,
  email,
  mailboxQuery,
  mailboxPage,
  selectedID
}: InboxQueriesOptions) {
  const mailboxesInterval = useVisibleRefetchInterval(30000);
  const emailsInterval = useVisibleRefetchInterval(30000);

  const domains = useAvailableDomains(apiKey, domainsEnabled);

  const mailboxes = useQuery({
    queryKey: ['mailboxes', apiKey, mailboxQuery, mailboxPage],
    queryFn: () => {
      const params = new URLSearchParams({
        scope: 'own',
        page: String(mailboxPage),
        per_page: String(MAILBOX_PAGE_SIZE)
      });
      if (mailboxQuery) params.set('q', mailboxQuery);
      return api<PaginatedResponse<MailboxInfo>>(`/api/mailboxes?${params.toString()}`, { apiKey });
    },
    // 同 apiKey 下搜索或翻页保留上一页数据避免列表闪烁；对齐请求页码防止 InboxPage 页码同步副作用将翻页拉回旧页
    placeholderData: (previousData, previousQuery) => {
      const kept = keepPreviousData(previousData);
      if (!kept || previousQuery?.queryKey[1] !== apiKey) return undefined;
      return kept.page === mailboxPage ? kept : { ...kept, page: mailboxPage };
    },
    staleTime: 10_000,
    refetchInterval: mailboxesInterval
  });

  const mailboxStats = useQuery({
    queryKey: ['mailbox-stats', apiKey],
    queryFn: () => api<MailboxStats>('/api/mailboxes/stats', { apiKey }),
    staleTime: 15_000,
    refetchInterval: mailboxesInterval
  });

  // 保留首页的查询键与响应结构，供收信事件核对在途读取。
  const emails = useQuery({
    queryKey: ['emails', email, 1, apiKey],
    queryFn: ({ signal }) => readEmailPage(email, apiKey, 1, signal),
    enabled: Boolean(email),
    staleTime: 10_000,
    refetchInterval: emailsInterval
  });

  const [loaded, setLoaded] = useState<{
    firstPage: PaginatedResponse<MessageSummary>;
    items: MessageSummary[];
  } | null>(null);
  const [isLoadingMoreEmails, setIsLoadingMoreEmails] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<Error | 'changed' | null>(null);
  const pendingPage = useRef<AbortController | null>(null);

  // 偏移分页只对同一份首页快照有效。查询库会复用未变化的轮询结果。
  useLayoutEffect(() => {
    setLoaded(null);
    setIsLoadingMoreEmails(false);
    setLoadMoreError(null);
    return () => {
      pendingPage.current?.abort();
      pendingPage.current = null;
    };
  }, [email, apiKey, emails.data]);

  const emailItems = useMemo(
    () => loaded && loaded.firstPage === emails.data ? loaded.items : emails.data?.items ?? [],
    [loaded, emails.data]
  );
  const emailTotal = emails.data?.total ?? emailItems.length;
  const hasMoreEmails = Boolean(email && emails.data && emailItems.length < emailTotal);
  const loadMoreEmails = useCallback(async () => {
    if (!emails.data || !hasMoreEmails || emails.isFetching || emails.isError || pendingPage.current) return;
    const page = Math.floor(emailItems.length / EMAIL_PAGE_SIZE) + 1;
    const controller = new AbortController();
    pendingPage.current = controller;
    setIsLoadingMoreEmails(true);
    setLoadMoreError(null);
    try {
      const result = await readEmailPage(email, apiKey, page, controller.signal);
      if (controller.signal.aborted) return;
      const incoming = result.items ?? [];
      const ids = new Set(emailItems.map((item) => item.id));
      for (const item of incoming) ids.add(item.id);
      // 翻页期间有增删、页码被服务端回退或边界重复时，不把有缺口的结果当成已读完。
      if (result.page !== page || result.total !== emailTotal ||
          incoming.length !== Math.min(EMAIL_PAGE_SIZE, emailTotal - emailItems.length) ||
          ids.size !== emailItems.length + incoming.length) {
        setLoadMoreError('changed');
        return;
      }
      setLoaded({ firstPage: emails.data, items: emailItems.concat(incoming) });
    } catch (error) {
      if (!controller.signal.aborted) setLoadMoreError(error instanceof Error ? error : new Error('Request failed'));
    } finally {
      if (!controller.signal.aborted) {
        pendingPage.current = null;
        setIsLoadingMoreEmails(false);
      }
    }
  }, [apiKey, email, emailItems, emailTotal, emails.data, emails.isFetching, emails.isError, hasMoreEmails]);

  const retryEmails = () => {
    if (!emails.error && loadMoreError instanceof Error) {
      void loadMoreEmails();
      return;
    }
    if (loadMoreError === 'changed') {
      setLoadMoreError(null);
      setLoaded(null);
    }
    void emails.refetch();
  };

  const detail = useQuery({
    queryKey: ['email-detail', selectedID, apiKey],
    queryFn: () => api<MessageDetail>(`/api/email/${selectedID}`, { apiKey }),
    enabled: Boolean(selectedID)
  });

  const mailboxItems = mailboxes.data?.items || [];
  return {
    domains,
    mailboxes,
    mailboxStats,
    emails,
    detail,
    mailboxItems,
    emailItems,
    hasMoreEmails,
    isLoadingMoreEmails,
    loadMoreError,
    loadMoreEmails,
    retryEmails,
    mailboxTotal: mailboxes.data?.total ?? mailboxItems.length,
    emailTotal
  };
}
