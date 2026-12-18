import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { api } from '../../api';
import { queryKeys } from '../../lib/queryKeys';
import type { Wallet } from './contracts';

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

// 写前首读可能尚未完成。取消旧快照后再刷新，避免合并成同一次 GET。
export async function refreshBilling(client: QueryClient, ...keys: QueryKey[]) {
  await Promise.all(keys.map(async queryKey => {
    await client.cancelQueries({ queryKey });
    await client.invalidateQueries({ queryKey });
  }));
}

export function refreshOrders(client: QueryClient) {
  return refreshBilling(client, queryKeys.billing.ordersRoot, queryKeys.admin.ordersRoot);
}

export function refreshAccount(client: QueryClient) {
  return refreshBilling(client, queryKeys.billing.balanceRoot, queryKeys.me, queryKeys.quotaUsage, queryKeys.apiKeys.mailboxStats);
}
