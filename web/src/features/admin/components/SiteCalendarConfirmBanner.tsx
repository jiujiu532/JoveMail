import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Clock3 } from 'lucide-react';
import { toast } from 'sonner';
import { postJSON, type SiteCalendarConfirmResult, type User } from '../../../api';
import {
  COMMON_BUSINESS_TIMEZONES,
  describeSiteMidnightConversion,
  detectBrowserTimezone,
  isValidCanonicalIANATimezone,
} from '../../../lib/businessTimezone';
import { notifySuccess } from '../../../lib/feedback';
import { useAppStore } from '../../../store';
import { isSiteRoot } from '../permissions';

const CUSTOM_TZ_VALUE = '__custom__';

export function SiteCalendarConfirmBanner({
  user,
  suggestedTimezone,
  calendarStatus = 'needs_confirmation',
  onConfirmed,
}: {
  user: User | null;
  suggestedTimezone?: string;
  calendarStatus?: 'needs_confirmation' | 'invalid';
  onConfirmed: () => Promise<void> | void;
}) {
  const queryClient = useQueryClient();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const root = isSiteRoot(user);
  const isInvalid = calendarStatus === 'invalid';
  const browserTZ = detectBrowserTimezone();
  // 宿主未返回可靠建议时区时绝不静默预选浏览器时区，强制站长显式选择以防异地浏览器误锁定。
  const validSuggested = suggestedTimezone && isValidCanonicalIANATimezone(suggestedTimezone)
    ? suggestedTimezone
    : '';
  const [selected, setSelected] = useState<string>(() => {
    if (!validSuggested) return '';
    return COMMON_BUSINESS_TIMEZONES.some((opt) => opt.value === validSuggested) ? validSuggested : CUSTOM_TZ_VALUE;
  });
  const [customTZ, setCustomTZ] = useState<string>(() => (
    validSuggested && !COMMON_BUSINESS_TIMEZONES.some((opt) => opt.value === validSuggested) ? validSuggested : ''
  ));
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (touched || !validSuggested) return;
    if (COMMON_BUSINESS_TIMEZONES.some((opt) => opt.value === validSuggested)) {
      setSelected(validSuggested);
      setCustomTZ('');
    } else {
      setSelected(CUSTOM_TZ_VALUE);
      setCustomTZ(validSuggested);
    }
  }, [validSuggested, touched]);

  const effectiveTimezone = (selected === CUSTOM_TZ_VALUE ? customTZ : selected).trim();
  const isValid = isValidCanonicalIANATimezone(effectiveTimezone);
  const conversion = isValid && browserTZ
    ? describeSiteMidnightConversion(effectiveTimezone, browserTZ)
    : null;

  const confirm = useMutation({
    mutationFn: () =>
      postJSON<SiteCalendarConfirmResult>('/api/admin/site-calendar/confirm', {
        business_timezone: effectiveTimezone,
      }),
    onSuccess: async (result) => {
      notifySuccess(
        isZh
          ? `站点业务时区已确认为 ${result.business_timezone}`
          : `Site business timezone confirmed as ${result.business_timezone}`
      );
      await onConfirmed();
      // 解锁后刷新全部因 503 SITE_CALENDAR_UNCONFIRMED 处于报错态的业务查询缓存。
      await queryClient.invalidateQueries();
    },
    onError: (error) => toast.error(error.message),
  });

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!isValid) {
      toast.error(
        isZh
          ? '请选择或输入合法的规范 IANA 时区（例如 Asia/Shanghai 或 UTC），不可使用 Local、缩写或纯偏移。'
          : 'Choose or enter a valid canonical IANA timezone (e.g. Asia/Shanghai or UTC).'
      );
      return;
    }
    confirm.mutate();
  };

  return (
    <div
      role="alert"
      data-site-calendar-unconfirmed={isInvalid ? undefined : 'true'}
      data-site-calendar-invalid={isInvalid ? 'true' : undefined}
      style={{
        backgroundColor: isInvalid
          ? 'color-mix(in srgb, var(--bad) 12%, var(--panel))'
          : 'color-mix(in srgb, var(--warn) 12%, var(--panel))',
        borderColor: isInvalid
          ? 'color-mix(in srgb, var(--bad) 42%, var(--border))'
          : 'color-mix(in srgb, var(--warn) 42%, var(--border))',
      }}
      className="border-b px-4 py-3 text-sm text-[var(--foreground)] shadow-sm"
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-2.5">
        <div className="flex flex-wrap items-start gap-2">
          <AlertTriangle
            size={16}
            className="mt-0.5 shrink-0"
            style={{ color: isInvalid ? 'var(--bad)' : 'var(--warn)' }}
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <strong>
              {isInvalid
                ? (isZh
                  ? '站点业务时区规则异常：系统已进入只读保护态'
                  : 'Site business timezone rule invalid: service paused for safety')
                : (isZh
                  ? '旧站升级待确认：请先一次性确认站点业务时区'
                  : 'Upgrade action required: confirm the site business timezone once')}
            </strong>
            <p className="mt-0.5 text-xs text-[var(--muted)]">
              {isInvalid
                ? (isZh
                  ? '数据库中的站点业务时区记录损坏或无法解析，系统已暂停所有业务写入、计费与周期作业，且禁止在线覆写。请运维通过 CLI 或备份恢复修复后重启服务。'
                  : 'The stored site business timezone is corrupted or unreadable. Business writes, billing, and scheduled jobs are paused and cannot be overwritten online. Repair via CLI or backup restore.')
                : root
                  ? (isZh
                    ? '在站长确认站点业务时区前，系统已暂停业务写入、配额消费、计费与周期作业，绝不私自猜测默认时区。确认落库后将永久锁定且不可在线修改。'
                    : 'Business writes, quota consumption, billing, and calendar jobs are paused until the site owner confirms the canonical IANA timezone. Once confirmed, it cannot be changed online.')
                  : (isZh
                    ? '站点正在等待站长登录并一次性确认业务时区，确认完成前所有业务写入、计费与统计接口暂不可用。'
                    : 'Waiting for the site owner to sign in and confirm the site business timezone. Business writes, billing, and stats are temporarily paused.')}
            </p>
          </div>
        </div>

        {!isInvalid && root && (
          <form className="flex flex-wrap items-center gap-2" onSubmit={handleSubmit}>
            <label className="inline-flex items-center gap-1.5 text-xs font-medium" htmlFor="site-calendar-confirm-select">
              <Clock3 size={14} aria-hidden="true" />
              <span>{isZh ? '站点业务时区' : 'Business timezone'}</span>
            </label>
            <select
              id="site-calendar-confirm-select"
              className="input h-8 min-w-[240px] py-1 text-xs"
              value={selected}
              onChange={(event) => {
                setTouched(true);
                setSelected(event.target.value);
              }}
              disabled={confirm.isPending}
            >
              <option value="">{isZh ? '请显式选择规范 IANA 时区…' : 'Explicitly select canonical IANA timezone…'}</option>
              {COMMON_BUSINESS_TIMEZONES.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {isZh ? opt.labelZh : opt.labelEn}
                </option>
              ))}
              <option value={CUSTOM_TZ_VALUE}>
                {isZh ? '自定义 IANA 时区…' : 'Custom IANA timezone…'}
              </option>
            </select>
            {selected === CUSTOM_TZ_VALUE && (
              <input
                type="text"
                className="input h-8 w-52 py-1 text-xs"
                placeholder="Asia/Shanghai"
                aria-label={isZh ? '自定义 IANA 时区' : 'Custom IANA timezone'}
                value={customTZ}
                onChange={(event) => {
                  setTouched(true);
                  setCustomTZ(event.target.value);
                }}
                disabled={confirm.isPending}
              />
            )}
            <button
              type="submit"
              className="btn-primary h-8 px-3 text-xs"
              disabled={!isValid || confirm.isPending}
            >
              <Check size={14} aria-hidden="true" />
              {confirm.isPending
                ? (isZh ? '确认中…' : 'Confirming…')
                : (isZh ? '确认并锁定站点时区' : 'Confirm & lock timezone')}
            </button>
            {!validSuggested && !effectiveTimezone && (
              <span className="text-xs text-[var(--muted)]">
                {isZh
                  ? '宿主未提供可靠时区，系统不会自动预选浏览器时区，请人工核对后选择。'
                  : 'Host timezone unavailable; browser timezone is intentionally not pre-selected.'}
              </span>
            )}
            {isValid && browserTZ && conversion && (
              <span className="text-xs text-[var(--muted)]">
                {isZh
                  ? `（${effectiveTimezone} 00:00 在当前浏览器 ${browserTZ} 中显示为 ${conversion.displayZh}${conversion.hasDST ? '，含夏令时随季节变化' : ''}）`
                  : `(${effectiveTimezone} 00:00 renders as ${conversion.displayEn} in ${browserTZ}${conversion.hasDST ? ', DST varies by season' : ''})`}
              </span>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
