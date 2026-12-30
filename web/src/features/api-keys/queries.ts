import { useQuery } from '@tanstack/react-query';
import { api, patchJSON, postJSON } from '../../api';
import { queryKeys } from '../../lib/queryKeys';
import type { APIKey, CreateApiKeyPayload, CreateApiKeyResponse, KeyResource, MailboxStats, ResourceKind } from './types';

export const apiKeysQueryKey = queryKeys.apiKeys.all;
export const apiKeyMailboxStatsQueryKey = queryKeys.apiKeys.mailboxStats;

export type DeleteApiKeysResult = {
  deleted: APIKey[];
  failed: Array<{
    key: APIKey;
    error: Error;
  }>;
};

export function useApiKeysQuery() {
  return useQuery({
    queryKey: apiKeysQueryKey,
    queryFn: ({ signal }) => fetchApiKeys(signal),
    retry: false,
    staleTime: 30_000
  });
}

export function useKeyResources(kind: ResourceKind, q: string) {
  return useQuery({
    queryKey: [...apiKeysQueryKey, 'resources', kind, q],
    queryFn: ({ signal }) => api<KeyResource[]>(`/api/api-keys/resources?${new URLSearchParams({ kind, q })}`, { signal }),
    retry: false,
    gcTime: 0
  });
}

export function useApiKeyMailboxStatsQuery() {
  return useQuery({
    queryKey: apiKeyMailboxStatsQueryKey,
    queryFn: ({ signal }) => fetchApiKeyMailboxStats(signal),
    retry: false,
    staleTime: 30_000
  });
}

export function fetchApiKeys(signal?: AbortSignal) {
  return api<APIKey[]>('/api/api-keys', { signal });
}

export function fetchApiKeyMailboxStats(signal?: AbortSignal) {
  return api<MailboxStats>('/api/mailboxes/stats', { signal });
}

export function createApiKey(payload: CreateApiKeyPayload) {
  return postJSON<CreateApiKeyResponse>('/api/api-keys', payload);
}

export function setApiKeyEnabled(key: APIKey, enabled: boolean) {
  return patchJSON<APIKey>(`/api/api-keys/${key.id}`, { enabled });
}

export async function deleteApiKeys(targets: APIKey[]): Promise<DeleteApiKeysResult> {
  const results = await Promise.allSettled(
    targets.map((key) => api(`/api/api-keys/${key.id}`, { method: 'DELETE' }))
  );
  const deleted: APIKey[] = [];
  const failed: DeleteApiKeysResult['failed'] = [];
  results.forEach((result, index) => {
    const key = targets[index];
    if (result.status === 'fulfilled') {
      deleted.push(key);
      return;
    }
    failed.push({
      key,
      error: result.reason instanceof Error ? result.reason : new Error(String(result.reason))
    });
  });
  if (deleted.length === 0 && failed.length > 0) {
    throw failed[0].error;
  }
  return { deleted, failed };
}
