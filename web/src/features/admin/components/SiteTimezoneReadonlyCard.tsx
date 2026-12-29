import { Clock3, Lock } from 'lucide-react';
import {
  describeSiteMidnightConversion,
  detectBrowserTimezone,
} from '../../../lib/businessTimezone';
import { useAppStore } from '../../../store';

export type SiteTimezoneReadonlyCardProps = {
  businessTimezone?: string;
  calendarSource?: string;
  confirmedAt?: string | null;
  /** 仅用于展示换算示例或测试覆写；省略时使用浏览器当前本地时区。 */
  viewerTimezone?: string;
  /** 可选参考日期（默认使用当前日期，测试可固定日期验证夏令时或跨日偏移）。 */
  referenceDate?: Date;
};

/**
 * 独立只读站点业务时区展示卡（与全局策略可编辑表单严格物理隔离，绝不进入草稿或 PATCH 提交体）。
 * 后续阶段（如 T13 全局策略页）可直接复用本组件。
 */
export function SiteTimezoneReadonlyCard({
  businessTimezone,
  calendarSource,
  confirmedAt,
  viewerTimezone,
  referenceDate,
}: SiteTimezoneReadonlyCardProps) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const resolvedViewer = viewerTimezone || detectBrowserTimezone();
  const conversion = businessTimezone && resolvedViewer
    ? describeSiteMidnightConversion(businessTimezone, resolvedViewer, referenceDate)
    : null;

  const formattedConfirmedAt = formatConfirmedTimestamp(confirmedAt, resolvedViewer, isZh);
  const sourceLabel = formatCalendarSource(calendarSource, isZh);

  return (
    <div
      className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--soft)] p-3.5"
      data-testid="site-timezone-readonly-card"
      aria-label={isZh ? '站点业务时区（只读）' : 'Site business timezone (read-only)'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium text-[var(--foreground)]">
          <Clock3 size={15} aria-hidden="true" />
          <span>{isZh ? '站点业务时区' : 'Site business timezone'}</span>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--panel)] px-2 py-0.5 text-xs text-[var(--muted)]">
          <Lock size={12} aria-hidden="true" />
          {isZh ? '只读 · 不可在线修改' : 'Read-only · Immutable online'}
        </span>
      </div>

      <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
        <code className="rounded bg-[var(--panel)] px-2 py-0.5 font-mono text-sm font-semibold text-[var(--foreground)]">
          {businessTimezone || (isZh ? '未确认' : 'Unconfirmed')}
        </code>
        {sourceLabel && (
          <span className="text-xs text-[var(--muted)]">
            {isZh ? `来源：${sourceLabel}` : `Source: ${sourceLabel}`}
          </span>
        )}
        {formattedConfirmedAt && (
          <span className="text-xs text-[var(--muted)]">
            {isZh ? `确认时间：${formattedConfirmedAt}` : `Confirmed at: ${formattedConfirmedAt}`}
          </span>
        )}
      </div>

      <p className="mt-2 text-xs leading-relaxed text-[var(--muted)]">
        {isZh
          ? '自然日/自然月额度重置与全站按日统计归桶均固定按此站点业务时区计算，迁机或更换主机时区不会漂移；控制台列表与筛选时间仍按当前浏览器本地时区显示。站点业务时区在安装/升级确认后永久锁定，不提供在线更改入口。'
          : 'Daily/monthly quota resets and daily statistics buckets follow this fixed site business timezone regardless of host migration. Console tables and filters still render in your browser timezone. Once confirmed, the site business timezone cannot be changed online.'}
      </p>

      {businessTimezone && resolvedViewer && conversion && (
        <p
          className="mt-1.5 text-xs text-[var(--foreground)]"
          data-testid="site-timezone-viewer-conversion"
        >
          {isZh
            ? `换算示例：${businessTimezone} 零点（00:00）重置在 ${resolvedViewer} 浏览器中显示为 ${conversion.displayZh}${conversion.hasDST ? '（含夏令时，随季节变化）' : ''}。`
            : `Conversion example: 00:00 reset in ${businessTimezone} displays as ${conversion.displayEn} in ${resolvedViewer}${conversion.hasDST ? ' (DST varies by season)' : ''}.`}
        </p>
      )}
    </div>
  );
}

function formatCalendarSource(source: string | undefined, isZh: boolean): string {
  switch ((source || '').trim()) {
    case 'install':
      return isZh ? '首次安装确认' : 'Initial setup';
    case 'upgrade_confirm':
      return isZh ? '旧站升级站长确认' : 'Upgrade owner confirmation';
    case 'upgrade_auto':
      return isZh ? '升级自动沿用' : 'Upgrade inherited';
    case 'cli':
      return isZh ? '离线 CLI 确认' : 'Offline CLI confirmation';
    default:
      return '';
  }
}

function formatConfirmedTimestamp(
  raw: string | null | undefined,
  viewerTimezone: string,
  isZh: boolean
): string {
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(isZh ? 'zh-CN' : 'en-US', {
      timeZone: viewerTimezone || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}
