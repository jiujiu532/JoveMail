/**
 * 列表秒级本地时间范围工具（T05.2 / UX Q7 / 架构 Q24）：
 * - 输入使用浏览器本地时间（精度到秒 YYYY-MM-DD HH:mm:ss）；
 * - 提交时将包含末秒的闭区间转为下秒排他上界（[start, end + 1s)）并输出绝对 ISO 时间戳；
 * - 完整处理夏令时（DST）春跳不存在时刻（覆盖全球 UTC-12 至 UTC+14，提示修正并给出跳后首秒）
 *   与秋拨歧义时刻（显式列出双偏移选项）；
 * - 严格按 RFC 3339 校验 URL/参数中的绝对时刻，杜绝非法日期静默进位或模糊格式逃逸。
 */

export type LocalWallDateTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

export type TimeRangeIsoValue = {
  /** 起始时刻（包含该秒起始 .000，UTC ISO） */
  createdFrom: string;
  /** 排他上界（结束秒 + 1 秒的起始 .000，UTC ISO） */
  createdBefore: string;
};

export type TimeRangePresetKey = 'today' | '7d' | 'this_week' | '30d' | 'this_month';

export type LocalTimeRangeDraft = {
  start: string;
  end: string;
  startOffsetMinutes?: number | null;
  endOffsetMinutes?: number | null;
};

export type TimeZoneResolverOptions = {
  /** 可选指定 IANA 时区名称（默认使用浏览器本地时区） */
  timeZone?: string;
  /** 可选自定义偏移函数，返回指定 UTC 毫秒下的偏移分钟数（UTC+8 为 +480，UTC-4 为 -240） */
  getOffsetMinutes?: (utcMs: number) => number;
};

export type ResolvedWallInstant = {
  utcMs: number;
  iso: string;
  offsetMinutes: number;
  offsetLabel: string;
};

export type WallTimeResolution =
  | {
      status: 'invalid';
    }
  | {
      status: 'nonexistent';
      parts: LocalWallDateTime;
      suggestedLocalText: string;
      suggestedUtcMs: number;
      suggestedOffsetMinutes: number;
    }
  | {
      status: 'ambiguous';
      parts: LocalWallDateTime;
      candidates: ResolvedWallInstant[];
    }
  | {
      status: 'resolved';
      parts: LocalWallDateTime;
      instant: ResolvedWallInstant;
      wasAmbiguous: boolean;
      candidates: ResolvedWallInstant[];
    };

export type LocalDateTimeRangeValidation = {
  valid: boolean;
  errorKind: 'invalid_format' | 'invalid_order' | 'dst_nonexistent' | 'dst_ambiguous' | null;
  startResolution: WallTimeResolution;
  endResolution: WallTimeResolution;
  range: TimeRangeIsoValue | null;
};

export type LocalTimeZoneInfo = {
  timeZone: string;
  offsetMinutes: number;
  offsetLabel: string;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DST_SEARCH_HALF_WINDOW_MS = 36 * HOUR_MS;

function pad2(value: number): string {
  return String(Math.floor(Math.abs(value))).padStart(2, '0');
}

function pad4(value: number): string {
  return String(Math.floor(Math.abs(value))).padStart(4, '0');
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * 严格解析 RFC 3339 绝对时间戳（必须带 Z 或 ±HH:MM 时区偏移，并回验公历年月日），
 * 拒绝 Date.parse 可宽松接收的数字串、无时区本地串或 2026-02-30 等静默进位日期。
 */
export function parseStrictRfc3339Ms(raw: string): number | null {
  const trimmed = raw.trim();
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      trimmed
    );
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? '';
  const tzToken = match[8];

  if (!isValidGregorianDate(year, month, day)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  let offsetMinutes = 0;
  if (tzToken !== 'Z') {
    const sign = match[9] === '-' ? -1 : 1;
    const offH = Number(match[10]);
    const offM = Number(match[11]);
    if (offH < 0 || offH > 23 || offM < 0 || offM > 59) return null;
    offsetMinutes = sign * (offH * 60 + offM);
  }

  const ms = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0;
  const utcBase = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  return utcBase - offsetMinutes * MINUTE_MS;
}

/** 格式化偏移分钟数为标准标签（如 UTC+08:00、UTC-04:00、UTC+05:30） */
export function formatOffsetMinutes(offsetMinutes: number): string {
  const safe = Math.round(normalizeZero(offsetMinutes));
  const sign = safe >= 0 ? '+' : '-';
  const abs = Math.abs(safe);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return `UTC${sign}${pad2(hours)}:${pad2(minutes)}`;
}

/** 严格解析本地秒级时间字符串 YYYY-MM-DD HH:mm:ss（兼容 T 分隔符） */
export function parseLocalWallDateTime(raw: string): LocalWallDateTime | null {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (!isValidGregorianDate(year, month, day)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  return { year, month, day, hour, minute, second };
}

export function formatLocalWallDateTime(parts: LocalWallDateTime): string {
  return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getIanaFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function wallPartsInIanaTimeZone(utcMs: number, timeZone: string): LocalWallDateTime {
  const parts = getIanaFormatter(timeZone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

/** 构造偏移分钟数解析器（默认读取运行环境本地时区，支持注入指定 IANA 时区或测试解析器） */
export function createTimeZoneOffsetProvider(
  options?: TimeZoneResolverOptions
): (utcMs: number) => number {
  if (options?.getOffsetMinutes) {
    const custom = options.getOffsetMinutes;
    return (utcMs: number) => Math.round(normalizeZero(custom(utcMs)));
  }

  if (options?.timeZone) {
    const tz = options.timeZone;
    return (utcMs: number) => {
      const wholeSecMs = Math.floor(utcMs / 1000) * 1000;
      const wall = wallPartsInIanaTimeZone(wholeSecMs, tz);
      const asUtcMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
      return Math.round(normalizeZero((asUtcMs - wholeSecMs) / MINUTE_MS));
    };
  }

  return (utcMs: number) => Math.round(normalizeZero(-new Date(utcMs).getTimezoneOffset()));
}

/** 将绝对 UTC 毫秒按指定/本地时区格式化为本地钟面结构 */
export function utcMsToLocalWallParts(
  utcMs: number,
  options?: TimeZoneResolverOptions
): { parts: LocalWallDateTime; offsetMinutes: number } {
  const getOffset = createTimeZoneOffsetProvider(options);
  const offsetMinutes = getOffset(utcMs);
  const shifted = new Date(utcMs + offsetMinutes * MINUTE_MS);
  return {
    offsetMinutes,
    parts: {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    },
  };
}

/** 获取当前浏览器（或指定）时区标识与当前偏移 */
export function getLocalTimeZoneInfo(
  options?: TimeZoneResolverOptions,
  referenceDate: Date = new Date()
): LocalTimeZoneInfo {
  const getOffset = createTimeZoneOffsetProvider(options);
  const offsetMinutes = getOffset(referenceDate.getTime());
  const offsetLabel = formatOffsetMinutes(offsetMinutes);
  let timeZone = options?.timeZone;
  if (!timeZone) {
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || offsetLabel;
    } catch {
      timeZone = offsetLabel;
    }
  }
  return { timeZone, offsetMinutes, offsetLabel };
}

/**
 * 解析本地钟面时间至精确 UTC 瞬间，并识别 DST 跳变：
 * - 正常时刻 -> status: 'resolved'
 * - 夏令时春跳缺失时刻 -> status: 'nonexistent'（以 ±36h 窗口覆盖 UTC-12 至 UTC+14，给出跳变后首个有效整秒）
 * - 夏令时秋拨重叠时刻 -> status: 'ambiguous'（列出全部真实候选偏移；传入 preferredOffsetMinutes 后确定唯一瞬间）
 */
export function resolveLocalWallDateTime(
  input: string | LocalWallDateTime,
  options?: TimeZoneResolverOptions & { preferredOffsetMinutes?: number | null }
): WallTimeResolution {
  const parts = typeof input === 'string' ? parseLocalWallDateTime(input) : input;
  if (!parts) return { status: 'invalid' };

  const getOffset = createTimeZoneOffsetProvider(options);
  const wallUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );

  // 在目标钟面前后采样偏移，覆盖全球所有时区（UTC-12..UTC+14）及 30/45/60 分钟夏令时跳变
  const probeOffsets = [
    -DST_SEARCH_HALF_WINDOW_MS,
    -18 * HOUR_MS,
    -12 * HOUR_MS,
    -3 * HOUR_MS,
    0,
    3 * HOUR_MS,
    12 * HOUR_MS,
    18 * HOUR_MS,
    DST_SEARCH_HALF_WINDOW_MS,
  ];
  const candidateOffsets = new Set<number>();
  for (const delta of probeOffsets) {
    candidateOffsets.add(getOffset(wallUtcMs + delta));
  }

  // 按偏移降序排列，使得对应 UTC 时刻按时间先后升序（夏令时靠前、标准时靠后）
  const sortedOffsets = [...candidateOffsets].sort((a, b) => b - a);
  const matches: ResolvedWallInstant[] = [];
  for (const offsetMinutes of sortedOffsets) {
    const candidateUtcMs = wallUtcMs - offsetMinutes * MINUTE_MS;
    if (getOffset(candidateUtcMs) === offsetMinutes) {
      matches.push({
        utcMs: candidateUtcMs,
        iso: new Date(candidateUtcMs).toISOString(),
        offsetMinutes,
        offsetLabel: formatOffsetMinutes(offsetMinutes),
      });
    }
  }

  if (matches.length === 0) {
    // 春跳间隙：使用 ±36h 窗口覆盖 UTC+12/+13/+14（如 Pacific/Auckland、Pacific/Chatham）并二分定位跳后首秒
    let low = Math.floor((wallUtcMs - DST_SEARCH_HALF_WINDOW_MS) / 1000) * 1000;
    let high = Math.ceil((wallUtcMs + DST_SEARCH_HALF_WINDOW_MS) / 1000) * 1000;
    const offsetBefore = getOffset(low);
    const offsetAfter = getOffset(high);
    let suggestedUtcMs = wallUtcMs - offsetBefore * MINUTE_MS;
    if (offsetAfter > offsetBefore) {
      while (high - low > 1000) {
        const mid = low + Math.floor((high - low) / 2000) * 1000;
        if (getOffset(mid) === offsetBefore) low = mid;
        else high = mid;
      }
      suggestedUtcMs = high;
    }
    const suggested = utcMsToLocalWallParts(suggestedUtcMs, options);
    return {
      status: 'nonexistent',
      parts,
      suggestedLocalText: formatLocalWallDateTime(suggested.parts),
      suggestedUtcMs,
      suggestedOffsetMinutes: suggested.offsetMinutes,
    };
  }

  if (matches.length === 1) {
    return {
      status: 'resolved',
      parts,
      instant: matches[0],
      wasAmbiguous: false,
      candidates: matches,
    };
  }

  const preferred = options?.preferredOffsetMinutes;
  if (typeof preferred === 'number' && Number.isFinite(preferred)) {
    const picked = matches.find((item) => item.offsetMinutes === preferred);
    if (picked) {
      return {
        status: 'resolved',
        parts,
        instant: picked,
        wasAmbiguous: true,
        candidates: matches,
      };
    }
  }

  return {
    status: 'ambiguous',
    parts,
    candidates: matches,
  };
}

/**
 * 校验本地秒级起止草稿，并将包含末秒的闭区间 [start, end] 转为排他上界 [start, end + 1s)。
 * 保证末秒的 .000 ~ .999 毫秒记录不会漏查。
 */
export function validateLocalDateTimeRange(
  draft: LocalTimeRangeDraft,
  options?: TimeZoneResolverOptions
): LocalDateTimeRangeValidation {
  const startResolution = resolveLocalWallDateTime(draft.start, {
    ...options,
    preferredOffsetMinutes: draft.startOffsetMinutes,
  });
  const endResolution = resolveLocalWallDateTime(draft.end, {
    ...options,
    preferredOffsetMinutes: draft.endOffsetMinutes,
  });

  if (startResolution.status === 'invalid' || endResolution.status === 'invalid') {
    return {
      valid: false,
      errorKind: 'invalid_format',
      startResolution,
      endResolution,
      range: null,
    };
  }

  if (startResolution.status === 'nonexistent' || endResolution.status === 'nonexistent') {
    return {
      valid: false,
      errorKind: 'dst_nonexistent',
      startResolution,
      endResolution,
      range: null,
    };
  }

  if (startResolution.status === 'ambiguous' || endResolution.status === 'ambiguous') {
    return {
      valid: false,
      errorKind: 'dst_ambiguous',
      startResolution,
      endResolution,
      range: null,
    };
  }

  if (startResolution.instant.utcMs > endResolution.instant.utcMs) {
    return {
      valid: false,
      errorKind: 'invalid_order',
      startResolution,
      endResolution,
      range: null,
    };
  }

  // 闭区间末秒转下秒开区间：created_before = end + 1s
  const exclusiveEndUtcMs = endResolution.instant.utcMs + 1000;
  return {
    valid: true,
    errorKind: null,
    startResolution,
    endResolution,
    range: {
      createdFrom: startResolution.instant.iso,
      createdBefore: new Date(exclusiveEndUtcMs).toISOString(),
    },
  };
}

/** 将已生效的排他上界 ISO 范围还原为本地秒级闭区间草稿（end = createdBefore - 1s） */
export function formatExclusiveRangeToLocalDraft(
  range: TimeRangeIsoValue | null | undefined,
  options?: TimeZoneResolverOptions
): LocalTimeRangeDraft | null {
  if (!range?.createdFrom || !range?.createdBefore) return null;
  const startMs = parseStrictRfc3339Ms(range.createdFrom);
  const beforeMs = parseStrictRfc3339Ms(range.createdBefore);
  if (startMs === null || beforeMs === null || beforeMs <= startMs) {
    return null;
  }
  const inclusiveEndMs = Math.max(startMs, beforeMs - 1000);
  const startLocal = utcMsToLocalWallParts(startMs, options);
  const endLocal = utcMsToLocalWallParts(inclusiveEndMs, options);
  return {
    start: formatLocalWallDateTime(startLocal.parts),
    end: formatLocalWallDateTime(endLocal.parts),
    startOffsetMinutes: startLocal.offsetMinutes,
    endOffsetMinutes: endLocal.offsetMinutes,
  };
}

function resolvePresetEndpoint(
  wallText: string,
  edge: 'start' | 'end',
  options?: TimeZoneResolverOptions
): { text: string; offsetMinutes: number | null } {
  const resolution = resolveLocalWallDateTime(wallText, options);
  if (resolution.status === 'nonexistent') {
    return {
      text: resolution.suggestedLocalText,
      offsetMinutes: resolution.suggestedOffsetMinutes,
    };
  }
  if (resolution.status === 'ambiguous') {
    // 起点取最早偏移、终点取最晚偏移，覆盖完整自然日且预设 100% 可直接确认
    const picked =
      edge === 'start'
        ? resolution.candidates[0]
        : resolution.candidates[resolution.candidates.length - 1];
    return {
      text: wallText,
      offsetMinutes: picked?.offsetMinutes ?? null,
    };
  }
  return { text: wallText, offsetMinutes: null };
}

/** 生成 UX Q7 规定的 5 档本地快捷时间区间草稿（今天 / 近 7 天 / 本周 / 近 30 天 / 本月），自动兼容午夜 DST 跳变 */
export function createSecondRangePreset(
  preset: TimeRangePresetKey,
  now: Date = new Date(),
  options?: TimeZoneResolverOptions
): LocalTimeRangeDraft {
  const todayLocal = utcMsToLocalWallParts(now.getTime(), options).parts;
  const todayMidnightUtc = Date.UTC(todayLocal.year, todayLocal.month - 1, todayLocal.day);

  let startUtcDate = todayMidnightUtc;
  if (preset === '7d') {
    startUtcDate = todayMidnightUtc - 6 * DAY_MS;
  } else if (preset === '30d') {
    startUtcDate = todayMidnightUtc - 29 * DAY_MS;
  } else if (preset === 'this_week') {
    const weekday = new Date(todayMidnightUtc).getUTCDay(); // 0=Sun..6=Sat
    const mondayOffset = (weekday + 6) % 7;
    startUtcDate = todayMidnightUtc - mondayOffset * DAY_MS;
  } else if (preset === 'this_month') {
    startUtcDate = Date.UTC(todayLocal.year, todayLocal.month - 1, 1);
  }

  const startDay = new Date(startUtcDate);
  const rawStartText = formatLocalWallDateTime({
    year: startDay.getUTCFullYear(),
    month: startDay.getUTCMonth() + 1,
    day: startDay.getUTCDate(),
    hour: 0,
    minute: 0,
    second: 0,
  });
  const rawEndText = formatLocalWallDateTime({
    year: todayLocal.year,
    month: todayLocal.month,
    day: todayLocal.day,
    hour: 23,
    minute: 59,
    second: 59,
  });

  const resolvedStart = resolvePresetEndpoint(rawStartText, 'start', options);
  const resolvedEnd = resolvePresetEndpoint(rawEndText, 'end', options);

  return {
    start: resolvedStart.text,
    end: resolvedEnd.text,
    startOffsetMinutes: resolvedStart.offsetMinutes,
    endOffsetMinutes: resolvedEnd.offsetMinutes,
  };
}

/** 严格按 RFC 3339 校验 URL 或参数中的绝对 ISO 时间区间是否合法（双空合法；单边缺失、非法格式、非法日历或 from >= before 均非法） */
export function isValidIsoTimeRange(createdFrom: string, createdBefore: string): boolean {
  const from = createdFrom.trim();
  const before = createdBefore.trim();
  if (!from && !before) return true;
  if (!from || !before) return false;
  const fromMs = parseStrictRfc3339Ms(from);
  const beforeMs = parseStrictRfc3339Ms(before);
  if (fromMs === null || beforeMs === null) return false;
  return fromMs < beforeMs;
}

/** 判断记录创建时间是否落入排他上界区间 [createdFrom, createdBefore) */
export function matchesTimeRange(
  isoTimestamp: string,
  range: Partial<TimeRangeIsoValue> | null | undefined
): boolean {
  if (!range?.createdFrom && !range?.createdBefore) return true;
  const ts = parseStrictRfc3339Ms(isoTimestamp) ?? Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return false;
  if (range.createdFrom) {
    const fromMs = parseStrictRfc3339Ms(range.createdFrom);
    if (fromMs === null || ts < fromMs) return false;
  }
  if (range.createdBefore) {
    const beforeMs = parseStrictRfc3339Ms(range.createdBefore);
    if (beforeMs === null || ts >= beforeMs) return false;
  }
  return true;
}
