import { isCancelledError, MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ApiError, clearPendingGetRequests } from '../api';
import { clearStoredRequestHistory } from '../hooks/useRequestHistory';
import { useAppStore } from '../store';
import type { MeResponse } from '../types';
import { captureException } from './monitoring';
import { buildLoginRedirectHref } from './legacyRouteAdapter';
import { navigatePublic } from './publicNav';
import {
  attachAuthzQueryGuard,
  createAuthzQueryBehavior,
  evictAllAdminQueries,
  resetAuthzSession,
} from './authzGeneration';

const SESSION_EXPIRED_MESSAGE = 'Session expired. Please sign in again.';
const DEFAULT_ERROR_MESSAGE = 'Request failed. Please try again.';
const AUTH_PROBE_QUERY_KEY = ['me'] as const;
const SHARE_QUERY_ROOTS = new Set([
  'shared-resource',
  'shared-mailbox-messages',
  'shared-mailbox-message',
]);

/**
 * 登出/会话过期时默认清空全部 query cache，仅保留下列公共/匿名面。
 * 用「默认全清 + 显式保留」避免白名单漏维护导致换账号串读用户数据。
 */
const PUBLIC_QUERY_ROOTS = new Set([
  'me',
  'install-status',
  'login-settings',
  'register-captcha',
  'oauth-providers',
  ...SHARE_QUERY_ROOTS,
  'api-openapi-json',
  'api-docs-md',
  'public-stats'
]);

let sessionExpiredNotified = false;

export function createAppQueryClient() {
  const queryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        handleQueryError(error, queryClient, query.queryKey);
      }
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        handleMutationError(error, queryClient, Boolean(mutation.options.onError));
      }
    }),
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        behavior: createAuthzQueryBehavior(),
        retry: (failureCount, error) => {
          if (isCancelledError(error)) return false;
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
          return failureCount < 1;
        }
      },
      mutations: {
        retry: false
      }
    }
  });

  attachAuthzQueryGuard(queryClient, {
    onAccountSwitch: () => {
      clearUserQueryCache(queryClient, { keepAuthProbe: true });
      useAppStore.getState().resetAccountScopedState();
    },
  });

  return queryClient;
}

function handleQueryError(error: unknown, queryClient: QueryClient, queryKey: readonly unknown[]) {
  if (isCancelledError(error)) return;
  // 公开分享的访问错误由分享页提示重新输入，不能终止控制台会话或上报输入内容。
  const [root] = queryKey;
  if (typeof root === 'string' && SHARE_QUERY_ROOTS.has(root) && error instanceof ApiError &&
    (error.status === 401 || error.status === 403)) return;
  if (handleAuthProbeUnauthorized(error, queryClient, queryKey)) return;
  if (handleAuthError(error, queryClient)) return;
  // Non-auth query errors are reported globally. Noise is filtered in captureException.
  captureException(error, {
    source: 'react-query',
    kind: 'query',
    queryKey: typeof queryKey[0] === 'string' ? queryKey[0] : String(queryKey[0] ?? 'unknown')
  });
}

function handleMutationError(error: unknown, queryClient: QueryClient, hasLocalHandler: boolean) {
  if (handleAuthError(error, queryClient)) return;
  // Local handlers keep their own UI, but unexpected failures are still observable.
  captureException(error, { source: 'react-query', kind: 'mutation', handledLocally: hasLocalHandler });
  if (hasLocalHandler) return;
  toast.error(readErrorMessage(error));
}

function handleAuthError(error: unknown, queryClient: QueryClient) {
  if (!(error instanceof ApiError) || error.status !== 401) return false;

  expireUserSession(queryClient);
  return true;
}

export function expireUserSession(queryClient: QueryClient) {
  clearPendingGetRequests();
  resetAuthzSession(queryClient);
  useAppStore.getState().logout();
  clearUserQueryCache(queryClient);
  clearStoredRequestHistory();
  notifySessionExpired();

  if (typeof window !== 'undefined' && !isAuthPathname(window.location.pathname)) {
    // 公共页用 pathname；#/login 写在 /faq 上会被公共短路吃掉，登录打不开。
    // 复用 buildLoginRedirectHref 保留 401 过期前的受保护深链（公开页自动回落为 /login），replace 避免污染历史栈。
    const loginHref = buildLoginRedirectHref(`${window.location.pathname}${window.location.search}`);
    navigatePublic(loginHref, { sessionEnded: true, replace: true });
  }
}

function isAuthPathname(pathname: string) {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return normalized === '/login' || normalized === '/register';
}

export function clearUserSession(queryClient: QueryClient) {
  clearPendingGetRequests();
  resetAuthzSession(queryClient);
  useAppStore.getState().logout();
  clearUserQueryCache(queryClient, { keepAuthProbe: true });
  setAnonymousAuthProbe(queryClient);
  clearStoredRequestHistory();
}

export function clearUserQueryCache(queryClient: QueryClient, options: { keepAuthProbe?: boolean } = {}) {
  const predicate = (query: { queryKey: readonly unknown[] }) => {
    // me 虽在公共面列表，但会话过期须清掉已登录用户；主动登出由 keepAuthProbe 保留后再写匿名 probe
    if (isAuthProbeQueryKey(query.queryKey)) {
      return !options.keepAuthProbe;
    }
    const [root] = query.queryKey;
    // 非字符串 root 一律清；公共 root 白名单保留，其余默认清
    if (typeof root !== 'string') return true;
    return !PUBLIC_QUERY_ROOTS.has(root);
  };
  void queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });
}

export function clearAdminQueryCache(queryClient: QueryClient) {
  evictAllAdminQueries(queryClient);
}

function notifySessionExpired() {
  if (sessionExpiredNotified) return;

  sessionExpiredNotified = true;
  toast.error(SESSION_EXPIRED_MESSAGE);
  window.setTimeout(() => {
    sessionExpiredNotified = false;
  }, 5000);
}

function handleAuthProbeUnauthorized(error: unknown, queryClient: QueryClient, queryKey: readonly unknown[]) {
  if (!(error instanceof ApiError) || error.status !== 401 || queryKey[0] !== 'me') return false;
  clearUserSession(queryClient);
  return true;
}

function setAnonymousAuthProbe(queryClient: QueryClient) {
  queryClient.setQueryData<MeResponse>(AUTH_PROBE_QUERY_KEY, { installed: true, user: null });
}

function isAuthProbeQueryKey(queryKey: readonly unknown[]) {
  return queryKey.length === AUTH_PROBE_QUERY_KEY.length && queryKey[0] === AUTH_PROBE_QUERY_KEY[0];
}

function readErrorMessage(error: unknown) {
  if (error instanceof Error && error.message.trim()) return error.message;
  return DEFAULT_ERROR_MESSAGE;
}
