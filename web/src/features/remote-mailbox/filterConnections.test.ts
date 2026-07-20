import { describe, expect, it } from 'vitest';
import { filterConnections, parseConnectionStatusFilter } from './filterConnections';
import type { RemoteConnection } from './types';

const rows: RemoteConnection[] = [
  {
    id: 1,
    provider_kind: 'gmail_imap',
    address: 'a@gmail.com',
    display_name: 'Work',
    status: 'healthy',
    note: 'billing inbox',
    tags: [{ id: 11, owner_id: 1, name: 'finance' }]
  },
  {
    id: 2,
    provider_kind: 'microsoft_graph',
    address: 'b@outlook.com',
    status: 'reauthorization_required',
    last_error: 'invalid_grant',
    note: 'primary msft'
  },
  {
    id: 3,
    provider_kind: 'generic_imap',
    address: 'c@example.com',
    status: 'degraded',
    last_error: 'timeout',
    tags: [{ id: 12, owner_id: 1, name: 'ops-tag' }]
  }
];

describe('filterConnections', () => {
  it('filters by free-text across address, name, provider and status', () => {
    expect(filterConnections(rows, 'work', 'all').map((row) => row.id)).toEqual([1]);
    expect(filterConnections(rows, 'outlook', 'all').map((row) => row.id)).toEqual([2]);
    expect(filterConnections(rows, 'timeout', 'all').map((row) => row.id)).toEqual([3]);
  });

  it('filters by note and tag names', () => {
    expect(filterConnections(rows, 'billing', 'all').map((row) => row.id)).toEqual([1]);
    expect(filterConnections(rows, 'finance', 'all').map((row) => row.id)).toEqual([1]);
    expect(filterConnections(rows, 'ops-tag', 'all').map((row) => row.id)).toEqual([3]);
    expect(filterConnections(rows, 'primary msft', 'all').map((row) => row.id)).toEqual([2]);
  });

  it('filters by health buckets', () => {
    expect(filterConnections(rows, '', 'healthy').map((row) => row.id)).toEqual([1]);
    expect(filterConnections(rows, '', 'reauth').map((row) => row.id)).toEqual([2]);
    expect(filterConnections(rows, '', 'other').map((row) => row.id)).toEqual([3]);
  });

  it('parses status filter values safely', () => {
    expect(parseConnectionStatusFilter('healthy')).toBe('healthy');
    expect(parseConnectionStatusFilter('nope')).toBe('all');
  });
});
