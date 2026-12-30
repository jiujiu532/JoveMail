import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { api } from '../../api';
import { queryKeys } from '../../lib/queryKeys';
import type {
  BillingTimelineCategory,
  BillingTimelinePage,
  BillingTimelineStatus,
  Wallet
} from './contracts';

export function useWallet(page = 1, enabled = true) {
  return useQuery({
    queryKey: queryKeys.billing.balance(page, 10),
    queryFn: async ({ signal }) => {
      const data = await api<Wallet>(`/api/billing/balance?page=${page}&per_page=10`, { signal });
      if (!Array.isArray(data?.entries?.items) || ![
        data.balance_cents, data.api_calls, data.api_pack_calls, data.api_pack_cents, data.topup_cents
      ].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Invalid wallet response');
      return data;
    },
    refetchOnMount: 'always',
    retry: false,
    enabled
  });
}

export type UseBillingTimelineParams = {
  page: number;
  perPage: number;
  category: BillingTimelineCategory;
  status: BillingTimelineStatus;
  q: string;
  createdFrom?: string;
  createdBefore?: string;
};

/** 统一账单流水查询（默认同日同密钥聚合 API 扣次，切换到 api_calls 时拉取逐条明细） */
export function useBillingTimeline(params: UseBillingTimelineParams, enabled = true) {
  const trimmedQ = params.q.trim();
  const createdFrom = params.createdFrom?.trim() || '';
  const createdBefore = params.createdBefore?.trim() || '';
  const baseKey = queryKeys.billing.timeline(
    params.page,
    params.perPage,
    params.category,
    params.status,
    trimmedQ
  );
  const queryKey =
    createdFrom || createdBefore
      ? ([...baseKey, createdFrom, createdBefore] as const)
      : baseKey;
  return useQuery({
    queryKey,
    queryFn: ({ signal }) => {
      const search = new URLSearchParams({
        page: String(params.page),
        per_page: String(params.perPage),
        category: params.category,
        status: params.status
      });
      if (trimmedQ) search.set('q', trimmedQ);
      if (createdFrom) search.set('created_from', createdFrom);
      if (createdBefore) search.set('created_before', createdBefore);
      return api<BillingTimelinePage>(`/api/billing/timeline?${search.toString()}`, { signal });
    },
    refetchOnMount: 'always',
    enabled
  });
}

// 写前首读可能尚未完成。取消旧快照后再刷新，避免合并成同一次 GET。
// 凡涉及余额或订单根键的刷新，同步刷新统一账单流水，确保手动兑换/核销/下单即时可见。
export async function refreshBilling(client: QueryClient, ...keys: QueryKey[]) {
  const expanded = [...keys];
  const touchesLedgerOrOrders = keys.some(
    key => key === queryKeys.billing.balanceRoot || key === queryKeys.billing.ordersRoot
  );
  if (touchesLedgerOrOrders && !expanded.includes(queryKeys.billing.timelineRoot)) {
    expanded.push(queryKeys.billing.timelineRoot);
  }
  await Promise.all(expanded.map(async queryKey => {
    await client.cancelQueries({ queryKey });
    await client.invalidateQueries({ queryKey });
  }));
}

export function refreshOrders(client: QueryClient) {
  return refreshBilling(client, queryKeys.billing.ordersRoot, queryKeys.billing.timelineRoot, queryKeys.admin.ordersRoot);
}

export function refreshAccount(client: QueryClient) {
  return refreshBilling(
    client,
    queryKeys.billing.balanceRoot,
    queryKeys.billing.timelineRoot,
    queryKeys.me,
    queryKeys.quotaUsage,
    queryKeys.apiKeys.mailboxStats
  );
}
