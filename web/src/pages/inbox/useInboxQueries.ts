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
  emailPage: number;
  selectedID: string;
};

export function useInboxQueries({
  apiKey,
  domainsEnabled,
  email,
  mailboxQuery,
  mailboxPage,
  emailPage,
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

  const emails = useQuery({
    queryKey: ['emails', email, emailPage, apiKey],
    queryFn: () => {
      const params = new URLSearchParams({
        email,
        page: String(emailPage),
        per_page: String(EMAIL_PAGE_SIZE)
      });
      return api<PaginatedResponse<MessageSummary>>(`/api/emails?${params.toString()}`, { apiKey });
    },
    enabled: Boolean(email),
    staleTime: 10_000,
    refetchInterval: emailsInterval
  });

  const detail = useQuery({
    queryKey: ['email-detail', selectedID, apiKey],
    queryFn: () => api<MessageDetail>(`/api/email/${selectedID}`, { apiKey }),
    enabled: Boolean(selectedID)
  });

  const mailboxItems = mailboxes.data?.items || [];
  const emailItems = emails.data?.items || [];

  return {
    domains,
    mailboxes,
    mailboxStats,
    emails,
    detail,
    mailboxItems,
    emailItems,
    mailboxTotal: mailboxes.data?.total ?? mailboxItems.length,
    emailTotal: emails.data?.total ?? emailItems.length
  };
}
