import { describe, expect, it } from 'vitest';
import {
  createSecondRangePreset,
  formatExclusiveRangeToLocalDraft,
  formatOffsetMinutes,
  getLocalTimeZoneInfo,
  isValidIsoTimeRange,
  matchesTimeRange,
  parseLocalWallDateTime,
  resolveLocalWallDateTime,
  validateLocalDateTimeRange,
} from './timeRange';

describe('timeRange second-precision local datetime utilities', () => {
  it('parses valid local wall datetimes and rejects invalid calendar dates or time fields', () => {
    expect(parseLocalWallDateTime('2026-05-01 09:05:59')).toEqual({
      year: 2026,
      month: 5,
      day: 1,
      hour: 9,
      minute: 5,
      second: 59,
    });
    expect(parseLocalWallDateTime('2026-05-01T09:05:59')).not.toBeNull();
    expect(parseLocalWallDateTime('2026-02-29 12:00:00')).toBeNull(); // 2026 非闰年
    expect(parseLocalWallDateTime('2024-02-29 12:00:00')).not.toBeNull(); // 2024 闰年
    expect(parseLocalWallDateTime('2026-02-30 12:00:00')).toBeNull();
    expect(parseLocalWallDateTime('2026-05-01 24:00:00')).toBeNull();
    expect(parseLocalWallDateTime('2026-05-01 12:60:00')).toBeNull();
    expect(parseLocalWallDateTime('2026-05-01 12:00')).toBeNull();
  });

  it('converts inclusive last second to exclusive next-second upper bound [start, end + 1s) without dropping sub-second records', () => {
    const result = validateLocalDateTimeRange(
      {
        start: '2026-05-01 00:00:00',
        end: '2026-05-01 23:59:59',
      },
      { timeZone: 'Asia/Shanghai' }
    );

    expect(result.valid).toBe(true);
    expect(result.errorKind).toBeNull();
    expect(result.range).toEqual({
      createdFrom: '2026-04-30T16:00:00.000Z',
      createdBefore: '2026-05-01T16:00:00.000Z',
    });

    // 末秒 .999 毫秒记录必须命中，下一秒 .000 必须排除
    expect(matchesTimeRange('2026-05-01T15:59:59.999Z', result.range)).toBe(true);
    expect(matchesTimeRange('2026-05-01T16:00:00.000Z', result.range)).toBe(false);
    expect(matchesTimeRange('2026-04-30T16:00:00.000Z', result.range)).toBe(true);
    expect(matchesTimeRange('2026-04-30T15:59:59.999Z', result.range)).toBe(false);

    // 反向回显草稿精确还原为含末秒的 23:59:59
    const restored = formatExclusiveRangeToLocalDraft(result.range, { timeZone: 'Asia/Shanghai' });
    expect(restored?.start).toBe('2026-05-01 00:00:00');
    expect(restored?.end).toBe('2026-05-01 23:59:59');
  });

  it('allows single-second window [t, t + 1s) and rejects reversed start > end order', () => {
    const single = validateLocalDateTimeRange(
      { start: '2026-05-01 12:30:45', end: '2026-05-01 12:30:45' },
      { timeZone: 'UTC' }
    );
    expect(single.valid).toBe(true);
    expect(single.range).toEqual({
      createdFrom: '2026-05-01T12:30:45.000Z',
      createdBefore: '2026-05-01T12:30:46.000Z',
    });

    const reversed = validateLocalDateTimeRange(
      { start: '2026-05-01 12:30:46', end: '2026-05-01 12:30:45' },
      { timeZone: 'UTC' }
    );
    expect(reversed.valid).toBe(false);
    expect(reversed.errorKind).toBe('invalid_order');
    expect(reversed.range).toBeNull();
  });

  it('detects DST spring-forward nonexistent local wall time and suggests first valid local time after jump', () => {
    // America/New_York 2026-03-08 02:00:00 跳至 03:00:00
    const resolution = resolveLocalWallDateTime('2026-03-08 02:30:00', {
      timeZone: 'America/New_York',
    });
    expect(resolution.status).toBe('nonexistent');
    if (resolution.status === 'nonexistent') {
      expect(resolution.suggestedLocalText).toBe('2026-03-08 03:00:00');
      expect(resolution.suggestedOffsetMinutes).toBe(-240);
    }

    const rangeCheck = validateLocalDateTimeRange(
      { start: '2026-03-08 02:30:00', end: '2026-03-08 05:00:00' },
      { timeZone: 'America/New_York' }
    );
    expect(rangeCheck.valid).toBe(false);
    expect(rangeCheck.errorKind).toBe('dst_nonexistent');
  });

  it('detects DST fall-back ambiguous local wall time and resolves deterministically once offset is selected', () => {
    // America/New_York 2026-11-01 01:30:00 出现两次：EDT (-240 / 05:30Z) 与 EST (-300 / 06:30Z)
    const ambiguous = resolveLocalWallDateTime('2026-11-01 01:30:00', {
      timeZone: 'America/New_York',
    });
    expect(ambiguous.status).toBe('ambiguous');
    if (ambiguous.status === 'ambiguous') {
      expect(ambiguous.candidates).toHaveLength(2);
      expect(ambiguous.candidates[0]).toMatchObject({
        offsetMinutes: -240,
        offsetLabel: 'UTC-04:00',
        iso: '2026-11-01T05:30:00.000Z',
      });
      expect(ambiguous.candidates[1]).toMatchObject({
        offsetMinutes: -300,
        offsetLabel: 'UTC-05:00',
        iso: '2026-11-01T06:30:00.000Z',
      });
    }

    const unresolvedRange = validateLocalDateTimeRange(
      { start: '2026-11-01 01:30:00', end: '2026-11-01 03:00:00' },
      { timeZone: 'America/New_York' }
    );
    expect(unresolvedRange.valid).toBe(false);
    expect(unresolvedRange.errorKind).toBe('dst_ambiguous');

    const pickedEarlier = validateLocalDateTimeRange(
      {
        start: '2026-11-01 01:30:00',
        end: '2026-11-01 03:00:00',
        startOffsetMinutes: -240,
      },
      { timeZone: 'America/New_York' }
    );
    expect(pickedEarlier.valid).toBe(true);
    expect(pickedEarlier.range?.createdFrom).toBe('2026-11-01T05:30:00.000Z');

    const pickedLater = validateLocalDateTimeRange(
      {
        start: '2026-11-01 01:30:00',
        end: '2026-11-01 03:00:00',
        startOffsetMinutes: -300,
      },
      { timeZone: 'America/New_York' }
    );
    expect(pickedLater.valid).toBe(true);
    expect(pickedLater.range?.createdFrom).toBe('2026-11-01T06:30:00.000Z');
  });

  it('builds deterministic second-precision presets and validates ISO bounds & timezone formatting', () => {
    // 2026-05-14 为周四（Asia/Shanghai）
    const now = new Date('2026-05-14T04:20:00.000Z'); // 12:20:00+08:00
    expect(createSecondRangePreset('today', now, { timeZone: 'Asia/Shanghai' })).toMatchObject({
      start: '2026-05-14 00:00:00',
      end: '2026-05-14 23:59:59',
    });
    expect(createSecondRangePreset('7d', now, { timeZone: 'Asia/Shanghai' })).toMatchObject({
      start: '2026-05-08 00:00:00',
      end: '2026-05-14 23:59:59',
    });
    expect(createSecondRangePreset('this_week', now, { timeZone: 'Asia/Shanghai' })).toMatchObject({
      start: '2026-05-11 00:00:00',
      end: '2026-05-14 23:59:59',
    });
    expect(createSecondRangePreset('30d', now, { timeZone: 'Asia/Shanghai' })).toMatchObject({
      start: '2026-04-15 00:00:00',
      end: '2026-05-14 23:59:59',
    });
    expect(createSecondRangePreset('this_month', now, { timeZone: 'Asia/Shanghai' })).toMatchObject({
      start: '2026-05-01 00:00:00',
      end: '2026-05-14 23:59:59',
    });

    expect(formatOffsetMinutes(480)).toBe('UTC+08:00');
    expect(formatOffsetMinutes(-240)).toBe('UTC-04:00');
    expect(formatOffsetMinutes(330)).toBe('UTC+05:30');
    expect(getLocalTimeZoneInfo({ timeZone: 'Asia/Shanghai' }, now)).toEqual({
      timeZone: 'Asia/Shanghai',
      offsetMinutes: 480,
      offsetLabel: 'UTC+08:00',
    });

    expect(isValidIsoTimeRange('', '')).toBe(true);
    expect(isValidIsoTimeRange('2026-05-01T00:00:00.000Z', '')).toBe(false);
    expect(isValidIsoTimeRange('2026-05-01T00:00:01.000Z', '2026-05-01T00:00:01.000Z')).toBe(false);
    expect(isValidIsoTimeRange('2026-05-01T00:00:00.000Z', '2026-05-01T00:00:01.000Z')).toBe(true);
    expect(isValidIsoTimeRange('2026-05-01T08:00:00+08:00', '2026-05-01T08:00:01+08:00')).toBe(true);
  });

  it('R1-H2: strictly validates RFC 3339 timestamps and rejects numeric strings, local naive strings, English dates, and calendar rollovers', () => {
    // 拒绝 Date.parse 可宽松接收的畸形字符串
    expect(isValidIsoTimeRange('1', '2')).toBe(false);
    expect(isValidIsoTimeRange('2026-05-01 00:00:00', '2026-05-02 00:00:00')).toBe(false);
    expect(isValidIsoTimeRange('2026-05-01T00:00:00', '2026-05-02T00:00:00')).toBe(false);
    expect(isValidIsoTimeRange('May 1, 2026', 'May 2, 2026')).toBe(false);
    // 拒绝 2026-02-30 / 非闰年 2026-02-29 静默进位
    expect(isValidIsoTimeRange('2026-02-30T00:00:00Z', '2026-03-05T00:00:00Z')).toBe(false);
    expect(isValidIsoTimeRange('2026-02-29T00:00:00Z', '2026-03-01T00:00:00Z')).toBe(false);
    // 拒绝非法时分秒与非法偏移
    expect(isValidIsoTimeRange('2026-05-01T25:00:00Z', '2026-05-02T00:00:00Z')).toBe(false);
    expect(isValidIsoTimeRange('2026-05-01T00:00:00+25:00', '2026-05-02T00:00:00Z')).toBe(false);
    // 闰年 2024-02-29 合法
    expect(isValidIsoTimeRange('2024-02-29T00:00:00Z', '2024-03-01T00:00:00Z')).toBe(true);
  });

  it('R1-H3 & R2-M2: accurately suggests post-jump first second for UTC+12/+13/+14 DST zones (Pacific/Auckland & Pacific/Chatham)', () => {
    // Pacific/Auckland: 2026-09-27 02:00:00 (+12:00) -> 03:00:00 (+13:00)
    const auckland = resolveLocalWallDateTime('2026-09-27 02:30:00', {
      timeZone: 'Pacific/Auckland',
    });
    expect(auckland.status).toBe('nonexistent');
    if (auckland.status === 'nonexistent') {
      expect(auckland.suggestedLocalText).toBe('2026-09-27 03:00:00');
      expect(auckland.suggestedOffsetMinutes).toBe(780);
    }

    // Pacific/Chatham: 2026-09-27 02:45:00 (+12:45) -> 03:45:00 (+13:45)
    const chatham = resolveLocalWallDateTime('2026-09-27 03:00:00', {
      timeZone: 'Pacific/Chatham',
    });
    expect(chatham.status).toBe('nonexistent');
    if (chatham.status === 'nonexistent') {
      expect(chatham.suggestedLocalText).toBe('2026-09-27 03:45:00');
      expect(chatham.suggestedOffsetMinutes).toBe(825);
    }
  });

  it('R1-M4: keeps presets confirmable on midnight DST spring-forward and fall-back days (America/Havana)', () => {
    // America/Havana 春跳日 2026-03-08 00:00:00 跳至 01:00:00
    const springPreset = createSecondRangePreset(
      'today',
      new Date('2026-03-08T16:00:00.000Z'),
      { timeZone: 'America/Havana' }
    );
    expect(springPreset.start).toBe('2026-03-08 01:00:00');
    expect(
      validateLocalDateTimeRange(springPreset, { timeZone: 'America/Havana' }).valid
    ).toBe(true);

    // America/Havana 秋拨日 2026-11-01 00:00:00 重复两次，起点自动选最早偏移使预设可直接确认
    const fallPreset = createSecondRangePreset(
      'today',
      new Date('2026-11-01T16:00:00.000Z'),
      { timeZone: 'America/Havana' }
    );
    const fallValidated = validateLocalDateTimeRange(fallPreset, { timeZone: 'America/Havana' });
    expect(fallValidated.valid).toBe(true);
    expect(fallPreset.startOffsetMinutes).toBe(-240);
  });
});
