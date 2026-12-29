import { useQuery } from '@tanstack/react-query';
import { api, type AdvancedCatalog, type MailPlanes } from '../api';
import { queryKeys } from '../lib/queryKeys';

export function useMailPlanes() {
  return useQuery({
    queryKey: queryKeys.mailPlanes,
    queryFn: () => api<MailPlanes>('/api/mail-planes'),
    staleTime: 30_000
  });
}

export function useAdminMailPlanes(enabled = true) {
  return useQuery({
    queryKey: queryKeys.admin.mailPlanes,
    queryFn: () => api<MailPlanes>('/api/admin/mail-planes'),
    enabled,
    staleTime: 30_000
  });
}

export function useAdvancedCatalog(enabled = true) {
  return useQuery({
    queryKey: queryKeys.advancedCatalog,
    queryFn: () => api<AdvancedCatalog>('/api/advanced-catalog'),
    enabled,
    staleTime: 15_000
  });
}

export function mailPlaneNavFlags(planes?: MailPlanes) {
  return {
    domainEnabled: planes?.domain_enabled !== false,
    advancedEnabled: planes?.advanced_enabled !== false
  };
}
