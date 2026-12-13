import { useState } from 'react';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { api, ApiError, type QuotaUsageItem } from '../../api';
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

type RuleQuery = Pick<UseQueryResult, 'isPending' | 'isError' | 'isStale' | 'isFetching' | 'refetch'>;

// 开关、目录和额度可能同时失效。一次重试只重读失效的查询，绝不触发购买。
export function purchaseQueryIssue(
  labels: ReturnType<typeof useText>['placeholders'],
  checks: { query: RuleQuery; failure: string; incomplete?: boolean }[],
  quotaIssue?: PurchaseIssue
): PurchaseIssue | undefined {
  const pending = checks.some(({ query }) => query.isPending || query.isFetching);
  if (pending) return { message: labels.buyLoading };
  const issues = checks.filter(({ query, incomplete }) => query.isError || query.isStale || incomplete);
  if (!issues.length) return;
  const failed = issues.find(({ query }) => query.isError);
  return {
    message: failed?.failure ?? (issues[0].query.isStale ? labels.buyStale : labels.buyUnknown),
    retry: () => {
      for (const { query } of issues) void query.refetch();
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
    staleTime: 15_000,
    enabled: enabled && !admin
  });
  // 只在用户未编辑时跟随起订量；余额变化、清空输入和输入中间值都不能改写订单。
  const [entered, setValue] = useState<string>();
  const value = entered ?? String(rules.min ?? '');
  const count = Number(value);
  const result = purchaseLimits(rules, quota.data, admin);
  const issue = admin ? undefined : purchaseQueryIssue(labels, [{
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
