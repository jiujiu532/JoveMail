import { describe, expect, it } from 'vitest';
import { quotaDimensionLabelKey } from '../api';
import { isQuotaDimensionKey, QUOTA_DIMENSION_KEYS } from './quotaDimensions';

describe('QUOTA_DIMENSION_KEYS', () => {
  it('covers the same whitelist keys as quotaDimensionLabelKey', () => {
    expect(QUOTA_DIMENSION_KEYS).toHaveLength(19);
    expect(QUOTA_DIMENSION_KEYS).toContain('domain_mailbox_batch');
    expect(QUOTA_DIMENSION_KEYS).toContain('advanced_lease_batch');
    expect(isQuotaDimensionKey('domain_free_monthly')).toBe(false);
    expect(QUOTA_DIMENSION_KEYS).toContain('domain_mailbox_daily');
    expect(isQuotaDimensionKey('public_mailbox_daily')).toBe(false);
    for (const key of QUOTA_DIMENSION_KEYS) {
      expect(quotaDimensionLabelKey(key)).not.toBeNull();
      expect(isQuotaDimensionKey(key)).toBe(true);
    }
    expect(isQuotaDimensionKey('api_call_total')).toBe(false);
    expect(quotaDimensionLabelKey('api_call_total')).toBeNull();
  });
});
