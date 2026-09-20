import { describe, expect, it } from 'vitest';
import { formatQuotaValue } from './pricingQuota';

// H5 回归：后端语义 0 = 不限，定价页不得把 0 渲染成数字 0；负值按不限容错。
describe('formatQuotaValue', () => {
  it('treats 0 and negative values as unlimited', () => {
    expect(formatQuotaValue(0, 'zh-CN')).toBeNull();
    expect(formatQuotaValue(-1, 'zh-CN')).toBeNull();
    expect(formatQuotaValue(undefined, 'zh-CN')).toBeNull();
  });

  it('formats positive values with locale grouping', () => {
    expect(formatQuotaValue(2000, 'zh-CN')).toBe('2,000');
    expect(formatQuotaValue(2000, 'en-US')).toBe('2,000');
    expect(formatQuotaValue(7, 'en-US')).toBe('7');
  });
});
