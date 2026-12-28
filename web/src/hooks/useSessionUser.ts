import { useCallback, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { User } from '../api';
import {
  getAuthzStateSnapshot,
  subscribeAuthzGeneration,
  type AuthzStateSnapshot,
} from '../lib/authzGeneration';
import { queryKeys } from '../lib/queryKeys';
import type { MeResponse } from '../types';

function readCachedSessionUser(queryClient: ReturnType<typeof useQueryClient>): User | null | undefined {
  return queryClient.getQueryData<MeResponse>(queryKeys.me)?.user;
}

/**
 * 由 App 负责会话请求。此处以只读方式订阅同一 `['me']` 缓存，
 * 不覆盖主查询的 queryFn、不产生伪活跃观察者，切换账号或撤权时实时同步更新。
 */
export function useSessionUser(): User | null | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      queryClient.getQueryCache().subscribe((event) => {
        if (
          event.query.queryKey.length === 1 &&
          event.query.queryKey[0] === queryKeys.me[0]
        ) {
          onStoreChange();
        }
      }),
    [queryClient]
  );
  const getSnapshot = useCallback(() => readCachedSessionUser(queryClient), [queryClient]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 订阅当前 QueryClient 的客户端授权代次与快照，用于通知流重建与失权联动。 */
export function useAuthzGeneration(): AuthzStateSnapshot {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeAuthzGeneration(queryClient, onStoreChange),
    [queryClient]
  );
  const getSnapshot = useCallback(() => getAuthzStateSnapshot(queryClient), [queryClient]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
