export type DateRangeValue = {
  start: string;
  end: string;
};

const DAY_MS = 86_400_000;

/** 将本地 Date 格式化为 YYYY-MM-DD（不使用 UTC，避免跨时区日期漂移） */
export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 严格解析本地 YYYY-MM-DD，非法日期（如 2026-02-30）返回 null */
export function parseLocalDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed;
}

/** 生成包含今日在内的近 N 天日期区间 */
export function createPresetDateRange(days: number, today: Date = new Date()): DateRangeValue {
  const safeDays = Math.max(1, Math.floor(days));
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (safeDays - 1));
  return {
    start: formatLocalDate(start),
    end: formatLocalDate(end)
  };
}

/** 生成本月 1 日至今日的日期区间 */
export function createCurrentMonthDateRange(today: Date = new Date()): DateRangeValue {
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const start = new Date(end.getFullYear(), end.getMonth(), 1);
  return {
    start: formatLocalDate(start),
    end: formatLocalDate(end)
  };
}

/** 精确计算起止日期包含的天数（基于日历天，不受夏令时影响） */
export function countDateRangeDays(range: DateRangeValue): number {
  const start = parseLocalDate(range.start);
  const end = parseLocalDate(range.end);
  if (!start || !end) return 0;
  const startUTC = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const endUTC = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  if (endUTC < startUTC) return 0;
  return Math.round((endUTC - startUTC) / DAY_MS) + 1;
}
