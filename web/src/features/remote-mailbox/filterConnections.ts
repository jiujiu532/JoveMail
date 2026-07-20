import type { RemoteConnection } from './types';
import { HEALTHY_STATUSES, REAUTH_STATUSES } from './types';

export type ConnectionStatusFilter = 'all' | 'healthy' | 'reauth' | 'other';

export function parseConnectionStatusFilter(value: string): ConnectionStatusFilter {
  switch (value) {
    case 'all':
    case 'healthy':
    case 'reauth':
    case 'other':
      return value;
    default:
      return 'all';
  }
}

export function filterConnections(
  connections: RemoteConnection[],
  query: string,
  statusFilter: ConnectionStatusFilter
): RemoteConnection[] {
  const normalizedQuery = query.trim().toLowerCase();
  return connections.filter((connection) => {
    if (statusFilter === 'healthy' && !HEALTHY_STATUSES.has(connection.status)) return false;
    if (statusFilter === 'reauth' && !REAUTH_STATUSES.has(connection.status)) return false;
    if (
      statusFilter === 'other' &&
      (HEALTHY_STATUSES.has(connection.status) || REAUTH_STATUSES.has(connection.status))
    ) {
      return false;
    }
    if (!normalizedQuery) return true;
    const tagNames = Array.isArray(connection.tags)
      ? connection.tags.map((tag) => tag.name || '').join(' ')
      : '';
    const haystack = [
      connection.address,
      connection.display_name || '',
      connection.provider_kind,
      connection.status,
      connection.last_error || '',
      connection.note || '',
      tagNames
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}
