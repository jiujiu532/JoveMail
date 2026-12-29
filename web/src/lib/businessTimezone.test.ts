import { describe, expect, it } from 'vitest';
import {
  COMMON_BUSINESS_TIMEZONES,
  describeSiteMidnightConversion,
  formatSiteMidnightInViewerTimezone,
  isValidCanonicalIANATimezone,
} from './businessTimezone';

describe('businessTimezone utilities', () => {
  it('accepts all common canonical IANA timezones and strict multi-level regions', () => {
    for (const opt of COMMON_BUSINESS_TIMEZONES) {
      expect(isValidCanonicalIANATimezone(opt.value)).toBe(true);
    }
    expect(isValidCanonicalIANATimezone('Asia/Beirut')).toBe(true);
    expect(isValidCanonicalIANATimezone('Asia/Kolkata')).toBe(true);
    expect(isValidCanonicalIANATimezone('Europe/Kyiv')).toBe(true);
    expect(isValidCanonicalIANATimezone('Asia/Ho_Chi_Minh')).toBe(true);
    expect(isValidCanonicalIANATimezone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isValidCanonicalIANATimezone('America/Port-au-Prince')).toBe(true);
  });

  it('rejects wrong-case names, legacy country aliases, whitespace, offsets, and abbreviations', () => {
    for (const bad of [
      '',
      '   ',
      ' Asia/Shanghai',
      'Asia/Shanghai ',
      'Asia/shanghai',
      'ASIA/SHANGHAI',
      'Asia/kolkata',
      'Asia/KOLKATA',
      'Europe/kyiv',
      'America/Argentina/buenos_aires',
      'America/Port-Au-Prince',
      'utc',
      'Local',
      'CST',
      'EST',
      '+08:00',
      'Etc/UTC',
      'Etc/GMT-8',
      'US/Eastern',
      'Canada/Eastern',
      'Brazil/East',
      'Mars/Olympus',
    ]) {
      expect(isValidCanonicalIANATimezone(bad), `expected ${JSON.stringify(bad)} rejected`).toBe(false);
    }
  });

  it('resolves midnight DST spring-forward transitions accurately without oscillating to 23:00', () => {
    // Asia/Beirut 2026-03-29 午夜春跳（00:00 不存在，直接跳到 01:00+03:00）
    const beirutSpring = new Date(Date.UTC(2026, 2, 29, 12, 0, 0));
    expect(formatSiteMidnightInViewerTimezone('Asia/Beirut', 'Asia/Beirut', beirutSpring)).toBe('01:00');
    const beirutDetail = describeSiteMidnightConversion('Asia/Beirut', 'Asia/Beirut', beirutSpring);
    expect(beirutDetail?.time).toBe('01:00');
    expect(beirutDetail?.dayOffset).toBe(0);
    expect(beirutDetail?.hasDST).toBe(true);

    // America/Havana 2024-03-10 午夜春跳（00:00 不存在，直接跳到 01:00-04:00）
    const havanaSpring = new Date(Date.UTC(2024, 2, 10, 12, 0, 0));
    expect(formatSiteMidnightInViewerTimezone('America/Havana', 'America/Havana', havanaSpring)).toBe('01:00');
  });

  it('reports cross-day offset explicitly for Asia/Shanghai -> UTC (previous day 16:00) and Asia/Tokyo (same day 01:00)', () => {
    const ref = new Date(Date.UTC(2026, 2, 31, 12, 0, 0));

    const toUTC = describeSiteMidnightConversion('Asia/Shanghai', 'UTC', ref);
    expect(toUTC).not.toBeNull();
    expect(toUTC?.time).toBe('16:00');
    expect(toUTC?.dayOffset).toBe(-1);
    expect(toUTC?.displayZh).toBe('前一日 16:00');
    expect(toUTC?.displayEn).toBe('previous day 16:00');
    expect(toUTC?.hasDST).toBe(false);

    const toTokyo = describeSiteMidnightConversion('Asia/Shanghai', 'Asia/Tokyo', ref);
    expect(toTokyo).not.toBeNull();
    expect(toTokyo?.time).toBe('01:00');
    expect(toTokyo?.dayOffset).toBe(0);
    expect(toTokyo?.displayZh).toBe('01:00');
  });
});
