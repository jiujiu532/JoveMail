export type BusinessTimezoneOption = {
  value: string;
  labelZh: string;
  labelEn: string;
};

export const COMMON_BUSINESS_TIMEZONES: readonly BusinessTimezoneOption[] = [
  { value: 'Asia/Shanghai', labelZh: 'Asia/Shanghai（中国标准时间 / 北京时间）', labelEn: 'Asia/Shanghai (China Standard Time)' },
  { value: 'Asia/Tokyo', labelZh: 'Asia/Tokyo（日本标准时间）', labelEn: 'Asia/Tokyo (Japan Standard Time)' },
  { value: 'Asia/Singapore', labelZh: 'Asia/Singapore（新加坡时间）', labelEn: 'Asia/Singapore (Singapore Time)' },
  { value: 'Asia/Hong_Kong', labelZh: 'Asia/Hong_Kong（香港时间）', labelEn: 'Asia/Hong_Kong (Hong Kong Time)' },
  { value: 'Asia/Taipei', labelZh: 'Asia/Taipei（台北时间）', labelEn: 'Asia/Taipei (Taipei Time)' },
  { value: 'Asia/Seoul', labelZh: 'Asia/Seoul（首尔时间）', labelEn: 'Asia/Seoul (Korea Standard Time)' },
  { value: 'UTC', labelZh: 'UTC（协调世界时）', labelEn: 'UTC (Coordinated Universal Time)' },
  { value: 'America/New_York', labelZh: 'America/New_York（美国东部 / 含夏令时）', labelEn: 'America/New_York (US Eastern, DST)' },
  { value: 'America/Chicago', labelZh: 'America/Chicago（美国中部 / 含夏令时）', labelEn: 'America/Chicago (US Central, DST)' },
  { value: 'America/Los_Angeles', labelZh: 'America/Los_Angeles（美国太平洋 / 含夏令时）', labelEn: 'America/Los_Angeles (US Pacific, DST)' },
  { value: 'America/Toronto', labelZh: 'America/Toronto（多伦多 / 含夏令时）', labelEn: 'America/Toronto (Eastern Time, DST)' },
  { value: 'America/Havana', labelZh: 'America/Havana（哈瓦那 / 午夜夏令时）', labelEn: 'America/Havana (Cuba Time, DST)' },
  { value: 'Europe/London', labelZh: 'Europe/London（伦敦 / 含夏令时）', labelEn: 'Europe/London (UK Time, DST)' },
  { value: 'Europe/Berlin', labelZh: 'Europe/Berlin（柏林 / 含夏令时）', labelEn: 'Europe/Berlin (Central European, DST)' },
  { value: 'Europe/Paris', labelZh: 'Europe/Paris（巴黎 / 含夏令时）', labelEn: 'Europe/Paris (Central European, DST)' },
  { value: 'Australia/Sydney', labelZh: 'Australia/Sydney（悉尼 / 含夏令时）', labelEn: 'Australia/Sydney (Australian Eastern, DST)' },
];

// 与后端 localday.canonicalIANAAreas 严格对齐的十大 IANA 标准洲际/洋区前缀集合。
const CANONICAL_IANA_AREAS = new Set([
  'Africa',
  'America',
  'Antarctica',
  'Arctic',
  'Asia',
  'Atlantic',
  'Australia',
  'Europe',
  'Indian',
  'Pacific',
]);

/**
 * 严格校验输入是否为规范 IANA 业务时区名（与后端 localday.ParseTimezone 规则 100% 对齐）：
 * - 仅接受 "UTC" 或以十大洲际/洋区为首段的 Area/Location（最多三级）；
 * - 拒绝空串、首尾空白与控制字符、大小写不规范（如 Asia/shanghai）、Local、纯数字偏移、缩写、
 *   Etc/ 固定偏移及 US/Eastern 等历史国家别名。
 */
export function isValidCanonicalIANATimezone(value: string): boolean {
  if (!value || value.length > 128 || value !== value.trim()) return false;
  if (value === 'UTC') return true;
  if (!value.includes('/')) return false;
  if (!/^[A-Z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_-]+){1,2}$/.test(value)) return false;
  const firstSegment = value.split('/')[0];
  if (!CANONICAL_IANA_AREAS.has(firstSegment)) return false;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: value });
    const resolved = fmt.resolvedOptions().timeZone;
    if (!resolved) return false;
    // 若与浏览器 ICU 规范名仅存在大小写差异（如 Asia/shanghai、America/Port-Au-Prince），严格拒绝。
    if (resolved.toLowerCase() === value.toLowerCase()) {
      return resolved === value;
    }
    // 浏览器 CLDR 可能把现代规范 IANA 名映射为历史主名（如 Asia/Kolkata -> Asia/Calcutta、
    // Europe/Kyiv -> Europe/Kiev、America/Argentina/Buenos_Aires -> America/Buenos_Aires）；
    // 此时按 IANA 段与下划线词元大小写规范放行现代规范名，同时拦截 Asia/kolkata、Asia/KOLKATA 等错误大小写。
    return hasCanonicalIANASegmentCasing(value);
  } catch {
    return false;
  }
}

const IANA_LOWERCASE_PARTICLES = new Set(['of', 'au', 'de', 'da', 'du', 'es', 'la', 'le', 'des']);

function hasCanonicalIANASegmentCasing(value: string): boolean {
  const segments = value.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!/^[A-Z]/.test(seg)) return false;
    // 拒绝整段全大写错误拼写（如 Asia/KOLKATA），保留罕见短缩写以外的正常词形。
    if (seg.length > 3 && seg === seg.toUpperCase()) return false;
    const words = seg.split('_');
    for (let j = 0; j < words.length; j += 1) {
      const word = words[j];
      if (!word) return false;
      if (j > 0 && IANA_LOWERCASE_PARTICLES.has(word)) continue;
      if (!/^[A-Z]/.test(word)) return false;
    }
  }
  return true;
}

/**
 * 尝试读取浏览器当前 IANA 时区；若不可可靠识别则返回空串，绝不私自猜测默认值。
 */
export function detectBrowserTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isValidCanonicalIANATimezone(resolved)) {
      return resolved;
    }
  } catch {
    // ignore unsupported environment
  }
  return '';
}

export type SiteMidnightConversion = {
  /** 观察者时区中的 HH:mm 显示值 */
  time: string;
  /** 相对站点业务自然日的日期偏移：-1 前一日、0 当日、+1 次日 */
  dayOffset: -1 | 0 | 1;
  siteDayKey: string;
  viewerDayKey: string;
  /** 站点或观察者时区是否含夏令时，换算结果可能随季节变化 */
  hasDST: boolean;
  /** 中文可读摘要，例如「前一日 16:00」或「01:00」 */
  displayZh: string;
  /** 英文可读摘要，例如 "previous day 16:00" 或 "01:00" */
  displayEn: string;
};

/**
 * 返回站点业务时区在参考日零点（或午夜 DST 春跳日首个合法瞬间）对应到观察者时区的 HH:mm 展示文本。
 * 例如 siteTimezone='Asia/Shanghai'、viewerTimezone='Asia/Tokyo' 返回 '01:00'；
 * siteTimezone='Asia/Beirut'、viewerTimezone='Asia/Beirut' 在 2026-03-29 春跳日返回 '01:00'。
 */
export function formatSiteMidnightInViewerTimezone(
  siteTimezone: string,
  viewerTimezone?: string,
  referenceDate: Date = new Date()
): string {
  const detail = describeSiteMidnightConversion(siteTimezone, viewerTimezone, referenceDate);
  return detail ? detail.time : '';
}

/**
 * 计算站点业务时区自然日首个合法瞬间在观察者时区中的完整换算详情（含跨日偏移与夏令时提示）。
 */
export function describeSiteMidnightConversion(
  siteTimezone: string,
  viewerTimezone?: string,
  referenceDate: Date = new Date()
): SiteMidnightConversion | null {
  if (!isValidCanonicalIANATimezone(siteTimezone)) return null;
  const targetViewer = viewerTimezone && isValidCanonicalIANATimezone(viewerTimezone)
    ? viewerTimezone
    : detectBrowserTimezone();
  if (!targetViewer) return null;
  try {
    const siteDayKey = formatDateKeyInZone(referenceDate, siteTimezone);
    if (!siteDayKey) return null;
    const midnightInstant = resolveSiteMidnightInstant(siteTimezone, siteDayKey);
    if (!midnightInstant) return null;

    const time = new Intl.DateTimeFormat('en-GB', {
      timeZone: targetViewer,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(midnightInstant);
    const viewerDayKey = formatDateKeyInZone(midnightInstant, targetViewer);
    const diffDays = calendarDayDiff(siteDayKey, viewerDayKey);
    const dayOffset: -1 | 0 | 1 = diffDays < 0 ? -1 : diffDays > 0 ? 1 : 0;
    const refYear = Number(siteDayKey.slice(0, 4)) || referenceDate.getUTCFullYear();
    const hasDST = timezoneObservesDST(siteTimezone, refYear) || timezoneObservesDST(targetViewer, refYear);

    const displayZh =
      dayOffset === -1 ? `前一日 ${time}` : dayOffset === 1 ? `次日 ${time}` : time;
    const displayEn =
      dayOffset === -1 ? `previous day ${time}` : dayOffset === 1 ? `next day ${time}` : time;

    return {
      time,
      dayOffset,
      siteDayKey,
      viewerDayKey,
      hasDST,
      displayZh,
      displayEn,
    };
  } catch {
    return null;
  }
}

function formatDateKeyInZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  if (!year || !month || !day) return '';
  return `${year}-${month}-${day}`;
}

function calendarDayDiff(baseDayKey: string, targetDayKey: string): number {
  const parse = (k: string) => {
    const [y, m, d] = k.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((parse(targetDayKey) - parse(baseDayKey)) / 86_400_000);
}

function timezoneObservesDST(timeZone: string, year: number): boolean {
  try {
    const jan = utcOffsetMinutes(new Date(Date.UTC(year, 0, 1, 12, 0, 0)), timeZone);
    const jul = utcOffsetMinutes(new Date(Date.UTC(year, 6, 1, 12, 0, 0)), timeZone);
    return jan !== jul;
  } catch {
    return false;
  }
}

function utcOffsetMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const localAsUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((localAsUTC - instant.getTime()) / 60_000);
}

/**
 * 与后端 localday.Calendar.startOfDate 一致的单调二分查找：
 * 在覆盖目标自然日 ±36h 的安全区间内按秒二分定位首个满足 formatDateKeyInZone(t) >= targetDayKey 的精确瞬间。
 * 彻底杜绝午夜 DST 春跳日（如 Asia/Beirut 2026-03-29 或 America/Havana 2024-03-10，00:00 不存在跳至 01:00）
 * 迭代振荡误返回前一日 23:00 的缺陷。
 */
function resolveSiteMidnightInstant(siteTimezone: string, targetDayKey: string): Date | null {
  const [year, month, day] = targetDayKey.split('-').map(Number);
  if (!year || !month || !day) return null;

  const noonUTCSeconds = Math.floor(Date.UTC(year, month - 1, day, 12, 0, 0) / 1000);
  // 全球时区偏移在 [-12h, +14h] 之间，±36h 必严格包夹目标自然日的起止边界。
  let lo = noonUTCSeconds - 36 * 3600;
  let hi = noonUTCSeconds + 36 * 3600;

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const midKey = formatDateKeyInZone(new Date(mid * 1000), siteTimezone);
    if (midKey < targetDayKey) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const resolved = new Date(lo * 1000);
  return formatDateKeyInZone(resolved, siteTimezone) === targetDayKey ? resolved : null;
}
