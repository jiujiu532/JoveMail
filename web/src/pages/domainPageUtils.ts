import type { QueryClient } from '@tanstack/react-query';

import type { Domain } from '../api';
import { currentText } from '../locales';
import { queryKeys } from '../lib/queryKeys';

export function invalidateDomainQueries(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: queryKeys.domains.all });
  queryClient.invalidateQueries({ queryKey: queryKeys.domains.available });
  queryClient.invalidateQueries({ queryKey: queryKeys.userOnboarding });
  queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
  queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
}

export function pendingDeleteAt(domain: Domain) {
  return domain.pending_delete_at;
}

export function formatRelativeTime(value?: string, pastLabel = ''): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  const diff = date.getTime() - Date.now();
  if (diff <= 0) return pastLabel;
  const t = currentText();
  const minutes = Math.ceil(diff / 60000);
  if (minutes < 60) return t.domains.minutesLater.replace('{minutes}', String(minutes));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest
    ? t.domains.hoursMinLater.replace('{hours}', String(hours)).replace('{rest}', String(rest))
    : t.domains.hoursLater.replace('{hours}', String(hours));
}

export function isCheckReady(result: { mx_verified?: boolean; wildcard_enabled?: boolean; wildcard_checked?: boolean } | null | undefined) {
  return Boolean(result?.mx_verified || result?.wildcard_enabled);
}

type CheckResultLike = {
  mx_verified?: boolean;
  dns_status?: 'verified' | 'propagating' | 'misconfigured' | 'not_found' | 'error';
  wildcard_enabled?: boolean;
  wildcard_checked?: boolean;
  check_message?: string;
  mx_records?: string[];
};

// UX-10：后端 check_message 是硬编码文案（用户端路径中文、管理端路径英文），
// toast 文案改由前端按结构化字段本地化；仅在 dns_status 缺失时退回原文。
export function localizedCheckMessage(result: CheckResultLike, mxTarget: string): string {
  const t = currentText();
  const wildcardPending = Boolean(result.wildcard_checked) && !result.wildcard_enabled;
  if (result.mx_verified && wildcardPending) return t.domains.mxMsgWildcardPending;
  switch (result.dns_status) {
    case 'verified':
      return t.domains.mxMsgVerified;
    case 'propagating':
      return result.mx_verified ? t.domains.mxMsgPropagatingVerified : t.domains.mxMsgPropagatingPartial;
    case 'misconfigured':
      return result.mx_records && result.mx_records.length > 0
        ? t.domains.mxMsgMisconfigured.replace('[[records]]', result.mx_records.join(', ')).replace('[[mx]]', mxTarget)
        : t.domains.mxMsgMisconfiguredNone.replace('[[mx]]', mxTarget);
    case 'not_found':
      return t.domains.mxMsgNotFound.replace('[[mx]]', mxTarget);
    case 'error':
      return t.domains.mxMsgLookupError;
    default:
      return result.check_message || t.domains.mxNotReadyToast;
  }
}
