import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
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
    staleTime: 10_000,
    refetchInterval: mailboxesInterval
  });

  const mailboxStats = useQuery({
    queryKey: ['mailbox-stats', apiKey],
    queryFn: () => api<MailboxStats>('/api/mailboxes/stats', { apiKey }),
    staleTime: 15_000,
    refetchInterval: mailboxesInterval
  });

  // 第 1 页沿用单页查询键以完整保留 SSE 并发去重契约；滚动触底时按需追加后续页实现无分页纯滚轮浏览
  const emails = useQuery({
    queryKey: ['emails', email, 1, apiKey],
    queryFn: () => {
      const params = new URLSearchParams({
        email,
        page: '1',
        per_page: String(EMAIL_PAGE_SIZE)
      });
      return api<PaginatedResponse<MessageSummary>>(`/api/emails?${params.toString()}`, { apiKey });
    },
    enabled: Boolean(email),
    staleTime: 10_000,
    refetchInterval: emailsInterval
  });

  const [extraEmailItems, setExtraEmailItems] = useState<MessageSummary[]>([]);
  const [loadedEmailPage, setLoadedEmailPage] = useState(1);
  const [isLoadingMoreEmails, setIsLoadingMoreEmails] = useState(false);
  const loadMoreSeqRef = useRef(0);

  useEffect(() => {
    loadMoreSeqRef.current += 1;
    setExtraEmailItems([]);
    setLoadedEmailPage(1);
    setIsLoadingMoreEmails(false);
  }, [email, apiKey]);

  const firstPageItems = useMemo(() => emails.data?.items || [], [emails.data?.items]);
  const totalEmailPages = emails.data?.total_pages ?? 1;
  const emailTotal = emails.data?.total ?? firstPageItems.length;
  const hasMoreEmails = Boolean(
    email &&
    emails.data &&
    (totalEmailPages > loadedEmailPage || (firstPageItems.length + extraEmailItems.length < emailTotal))
  );

  const loadMoreEmails = useCallback(() => {
    if (!email || !hasMoreEmails || isLoadingMoreEmails) return;
    const nextPage = loadedEmailPage + 1;
    const seq = loadMoreSeqRef.current;
    setIsLoadingMoreEmails(true);
    const params = new URLSearchParams({
      email,
      page: String(nextPage),
      per_page: String(EMAIL_PAGE_SIZE)
    });
    void api<PaginatedResponse<MessageSummary>>(`/api/emails?${params.toString()}`, { apiKey })
      .then((res) => {
        if (loadMoreSeqRef.current !== seq) return;
        const incoming = res.items || [];
        setExtraEmailItems((prev) => [...prev, ...incoming]);
        setLoadedEmailPage(nextPage);
      })
      .catch(() => {
        // 静默结束加载态，用户再次滚底可重试
      })
      .finally(() => {
        if (loadMoreSeqRef.current === seq) {
          setIsLoadingMoreEmails(false);
        }
      });
  }, [apiKey, email, hasMoreEmails, isLoadingMoreEmails, loadedEmailPage]);

  const detail = useQuery({
    queryKey: ['email-detail', selectedID, apiKey],
    queryFn: () => api<MessageDetail>(`/api/email/${selectedID}`, { apiKey }),
    enabled: Boolean(selectedID)
  });

  const mailboxItems = mailboxes.data?.items || [];
  const emailItems = useMemo(() => {
    if (extraEmailItems.length === 0) return firstPageItems;
    const seen = new Set<string>();
    const out: MessageSummary[] = [];
    for (const item of [...firstPageItems, ...extraEmailItems]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }, [firstPageItems, extraEmailItems]);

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
    loadMoreEmails,
    mailboxTotal: mailboxes.data?.total ?? mailboxItems.length,
    emailTotal
  };
}
