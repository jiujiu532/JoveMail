import { useEffect, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient, type QueryKey, type UseQueryResult } from '@tanstack/react-query';
import { api, ApiError, type QuotaUsageItem } from '../../api';
import { useVisibilityChange } from '../../hooks/useVisibilityChange';
import { queryKeys } from '../../lib/queryKeys';
import { purchaseLimits, type PurchaseRules } from '../../lib/walletPurchase';
import { useText } from '../../locales';
import type { MeResponse } from '../../types';

export type PurchaseIssue = { message: string; retry?: () => void };

// 成交后回查也可能返回 500，不能把未知的服务端错误当作整单拒绝。
export function purchaseRejection(error: Error) {
  if (!(error instanceof ApiError)) return;
  if (error.kind === 'business') return error.message;
  if (error.kind !== 'http') return;
  if (error.status >= 400 && error.status < 500 && error.status !== 408) return error.message;
  // 公共源以这两种固定的公开错误表示已知拒绝，由公共邮箱页本地化。
  if ((error.status === 503 && error.message === 'source busy') ||
      (error.status === 502 && error.message === 'source request failed')) return error.message;
}

// 写入前开始的续读不能替代写后核对。等旧 GET 退出请求合并后再查，换人或已有新读则不追加。
export async function invalidatePurchaseQuery(client: QueryClient, queryKey: QueryKey, refetchType: 'active' | 'none' = 'active') {
  const filters = { queryKey, exact: true };
  const cache = client.getQueryCache();
  const query = cache.find(filters);
  if (query?.state.fetchStatus === 'fetching') {
    const pending = query.promise;
    try {
      await pending;
    } catch {
      return; // 真实读取失败保留手动重试，不自动再试。
    }
    if (cache.find(filters) !== query || query.promise !== pending) return;
  }
  await client.invalidateQueries({ ...filters, refetchType }, { cancelRefetch: false });
}

type RuleQuery = Pick<UseQueryResult, 'isEnabled' | 'isPending' | 'isError' | 'isStale' | 'fetchStatus' | 'refetch'>;

// 仅申请页续读成功且完整的快照。由查询观察者通知过期，不给侧栏或管理页增加轮询。
export function usePurchaseQueryIssue(
  labels: ReturnType<typeof useText>['placeholders'],
  checks: { query: RuleQuery; failure: string; incomplete?: boolean; manual?: boolean }[],
  quotaIssue?: PurchaseIssue
): PurchaseIssue | undefined {
  const { isVisible } = useVisibilityChange();
  const active = checks.filter(({ query }) => query.isEnabled !== false);
  const due = active.filter(({ query, incomplete, manual }) =>
    !manual && !incomplete && !query.isError && !query.isPending && query.isStale && query.fetchStatus === 'idle'
  );
  useEffect(() => {
    if (!isVisible || document.hidden) return;
    for (const { query } of due) void query.refetch({ cancelRefetch: false });
  }, [due, isVisible]);

  if (due.length || active.some(({ query }) => query.isPending || query.fetchStatus === 'fetching' || query.fetchStatus === 'paused')) {
    return { message: labels.buyLoading };
  }
  const issues = active.filter(({ query, incomplete }) => query.isError || query.isStale || incomplete);
  if (!issues.length) return;
  const failed = issues.find(({ query }) => query.isError);
  return {
    message: failed?.failure ?? (issues[0].incomplete ? labels.buyUnknown : labels.buyStale),
    retry: () => {
      for (const { query } of issues) void query.refetch({ cancelRefetch: false });
      quotaIssue?.retry?.();
    }
  };
}

export function usePurchaseCount(rules: PurchaseRules, enabled = true) {
  const labels = useText().placeholders;
  const client = useQueryClient();
  const admin = client.getQueryData<MeResponse>(queryKeys.me)?.user?.role === 'admin';
  const quota = useQuery({
    queryKey: queryKeys.quotaUsage,
    queryFn: () => api<QuotaUsageItem[]>('/api/quota/usage'),
    // 只缩短本次申请涉及的额度窗口。收到时已过期的响应归为不完整，等待手动重试。
    staleTime: ({ state }) => {
      const snapshot = purchaseLimits(rules, state.data, admin, state.dataUpdatedAt);
      if (typeof snapshot === 'string') return 15_000;
      return Math.min(15_000, ...snapshot.allowances.map(({ resetAt }) =>
        resetAt ? Date.parse(resetAt) - state.dataUpdatedAt : Infinity
      ));
    },
    enabled: enabled && !admin
  });
  // 只在用户未编辑时跟随起订量；余额变化、清空输入和输入中间值都不能改写订单。
  const [entered, setValue] = useState<string>();
  const value = entered ?? String(rules.min ?? '');
  const count = Number(value);
  const result = purchaseLimits(rules, quota.data, admin, quota.dataUpdatedAt);
  const issue = usePurchaseQueryIssue(labels, [{
    query: quota, failure: labels.buyQuotaFailed, incomplete: result === 'quota'
  }]);
  const limits = enabled && !issue && typeof result !== 'string' ? result : undefined;
  const positiveInteger = Number.isSafeInteger(count) && count > 0;
  const valid = !!limits && positiveInteger && count >= limits.min && count <= limits.max;
  return {
    plane: rules.plane, value, count, setValue, valid, limits, issue,
    missing: typeof result === 'string' ? result : undefined,
    submitLabel: positiveInteger ? labels.buySubmit.replace('{count}', String(count)) : labels.buyDisabled
  };
}
