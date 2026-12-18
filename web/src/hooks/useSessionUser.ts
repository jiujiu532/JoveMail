import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { queryKeys } from '../lib/queryKeys';
import type { MeResponse } from '../types';

// 由 App 负责会话请求。此处只订阅同一缓存，切换账号或撤权时同步更新。
export function useSessionUser() {
  const me = useQuery({
    queryKey: queryKeys.me,
    queryFn: () => api<MeResponse>('/api/auth/me'),
    retry: false,
    enabled: false
  });
  return me.data?.user;
}
