import { ArrowDown, ArrowUp, Calendar, ChevronDown, ChevronLeft, ChevronRight, Clock, List, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatLocalDate, parseLocalDate } from '../../lib/dateRange';
import { cn } from '../../lib/utils';
import { useAppStore } from '../../store';
import { FloatingDropdown } from './FloatingDropdown';
import '../../styles/date-range-picker.css';

export type DateTimePickerProps = {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
  clearable?: boolean;
  min?: string;
  max?: string;
  align?: 'start' | 'end';
  className?: string;
  required?: boolean;
};

type ParsedDateTime = {
  date: string;
  year: number;
  monthIndex: number;
  day: number;
  hour: number;
  minute: number;
};

type CalendarCell = {
  iso: string;
  day: number;
  inCurrentMonth: boolean;
  disabled: boolean;
  isToday: boolean;
};

type PanelMode = 'calendar' | 'year' | 'month' | 'time';

const EN_MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
] as const;

const EN_SHORT_MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
] as const;

const ZH_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const;
const EN_WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'] as const;
const HOURS = Array.from({ length: 24 }, (_, index) => index);
const MINUTES = Array.from({ length: 60 }, (_, index) => index);
const YEAR_PAGE_SIZE = 12;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function clampUnit(value: number, max: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(max, Math.max(0, Math.floor(value)));
}

/** 严格解析本地日期时间 YYYY-MM-DDTHH:mm（兼容带秒格式），非法返回 null */
function parseLocalDateTime(raw: string): ParsedDateTime | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (!match) return null;
  const datePart = match[1];
  const parsedDate = parseLocalDate(datePart);
  if (!parsedDate) return null;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return {
    date: datePart,
    year: parsedDate.getFullYear(),
    monthIndex: parsedDate.getMonth(),
    day: parsedDate.getDate(),
    hour,
    minute
  };
}

function formatLocalDateTime(dateISO: string, hour: number, minute: number): string {
  return `${dateISO}T${pad2(clampUnit(hour, 23))}:${pad2(clampUnit(minute, 59))}`;
}

function formatDateObjToDateTime(date: Date): string {
  return formatLocalDateTime(formatLocalDate(date), date.getHours(), date.getMinutes());
}

/** 解析 min/max 边界（同时支持 YYYY-MM-DD 与 YYYY-MM-DDTHH:mm） */
function parseBoundary(raw: string | undefined, edge: 'min' | 'max'): { date: string; dateTime: string } | null {
  if (!raw) return null;
  const full = parseLocalDateTime(raw);
  if (full) {
    return {
      date: full.date,
      dateTime: formatLocalDateTime(full.date, full.hour, full.minute)
    };
  }
  const dateOnly = parseLocalDate(raw);
  if (!dateOnly) return null;
  const iso = formatLocalDate(dateOnly);
  return {
    date: iso,
    dateTime: edge === 'min' ? `${iso}T00:00` : `${iso}T23:59`
  };
}

/** 生成固定 6×7 日历网格（周一为每周第一天），切月时高度稳定无抖动 */
function buildMonthGrid(year: number, monthIndex: number, todayISO: string, minDate?: string, maxDate?: string): CalendarCell[] {
  const firstOfMonth = new Date(year, monthIndex, 1);
  const mondayOffset = (firstOfMonth.getDay() + 6) % 7;
  const gridStart = new Date(year, monthIndex, 1 - mondayOffset);
  const cells: CalendarCell[] = [];

  for (let i = 0; i < 42; i += 1) {
    const current = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const iso = formatLocalDate(current);
    const disabled = (minDate !== undefined && iso < minDate) || (maxDate !== undefined && iso > maxDate);
    cells.push({
      iso,
      day: current.getDate(),
      inCurrentMonth: current.getMonth() === monthIndex,
      disabled,
      isToday: iso === todayISO
    });
  }
  return cells;
}

export function DateTimePicker({
  value,
  onChange,
  placeholder,
  id,
  ariaLabel,
  disabled = false,
  clearable = true,
  min,
  max,
  align = 'start',
  className,
  required = false
}: DateTimePickerProps) {
  const language = useAppStore((state) => state.language);
  const isEnglish = language === 'en-US';

  const copy = useMemo(() => (isEnglish ? {
    ariaLabel: 'Select date and time',
    dialogLabel: 'Date and time picker',
    placeholder: 'Select date & time',
    clear: 'Clear',
    confirm: 'Confirm',
    timeLabel: 'Time',
    hourLabel: 'Hour',
    minuteLabel: 'Minute',
    pickTime: 'List',
    backCalendar: 'Calendar',
    prevMonth: 'Previous month',
    nextMonth: 'Next month',
    selectYear: 'Select year',
    selectMonth: 'Select month',
    prevYears: 'Previous years',
    nextYears: 'Next years',
    incHour: 'Increase hour',
    decHour: 'Decrease hour',
    incMinute: 'Increase minute',
    decMinute: 'Decrease minute',
    preset24h: '+24h',
    preset7d: '+7d',
    preset30d: '+30d',
    presetTodayEnd: 'Today 23:59',
    weekdays: EN_WEEKDAYS
  } : {
    ariaLabel: '选择日期与时间',
    dialogLabel: '日期时间选择器',
    placeholder: '选择日期与时间',
    clear: '清除',
    confirm: '确定',
    timeLabel: '时间',
    hourLabel: '小时',
    minuteLabel: '分钟',
    pickTime: '滚轮',
    backCalendar: '日历',
    prevMonth: '上个月',
    nextMonth: '下个月',
    selectYear: '选择年份',
    selectMonth: '选择月份',
    prevYears: '上一组年份',
    nextYears: '下一组年份',
    incHour: '增加小时',
    decHour: '减少小时',
    incMinute: '增加分钟',
    decMinute: '减少分钟',
    preset24h: '+24 小时',
    preset7d: '+7 天',
    preset30d: '+30 天',
    presetTodayEnd: '今日 23:59',
    weekdays: ZH_WEEKDAYS
  }), [isEnglish]);

  const parsedValue = useMemo(() => parseLocalDateTime(value), [value]);
  const minBound = useMemo(() => parseBoundary(min, 'min'), [min]);
  const maxBound = useMemo(() => parseBoundary(max, 'max'), [max]);
  const minDateObj = useMemo(() => (minBound ? parseLocalDate(minBound.date) : null), [minBound]);
  const maxDateObj = useMemo(() => (maxBound ? parseLocalDate(maxBound.date) : null), [maxBound]);

  const [open, setOpen] = useState(false);
  const [panelMode, setPanelMode] = useState<PanelMode>('calendar');
  const [draftDate, setDraftDate] = useState<string>(() => parsedValue?.date ?? formatLocalDate(new Date()));
  const [draftHour, setDraftHour] = useState<number>(() => parsedValue?.hour ?? new Date().getHours());
  const [draftMinute, setDraftMinute] = useState<number>(() => parsedValue?.minute ?? new Date().getMinutes());
  const [hourText, setHourText] = useState<string>(() => pad2(parsedValue?.hour ?? new Date().getHours()));
  const [minuteText, setMinuteText] = useState<string>(() => pad2(parsedValue?.minute ?? new Date().getMinutes()));
  const [viewMonth, setViewMonth] = useState<{ year: number; monthIndex: number }>(() => {
    const initial = parsedValue ? new Date(parsedValue.year, parsedValue.monthIndex, 1) : new Date();
    return { year: initial.getFullYear(), monthIndex: initial.getMonth() };
  });
  const [yearPageStart, setYearPageStart] = useState<number>(() => viewMonth.year - 2);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const hourListRef = useRef<HTMLDivElement>(null);
  const minuteListRef = useRef<HTMLDivElement>(null);
  const dialogId = useId();

  const today = useMemo(() => new Date(), []);
  const todayISO = formatLocalDate(today);

  const closePopover = useCallback((refocusTrigger = false) => {
    setOpen(false);
    setPanelMode('calendar');
    if (refocusTrigger) {
      triggerRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closePopover(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (panelMode !== 'calendar') {
          setPanelMode('calendar');
          return;
        }
        closePopover(true);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closePopover, open, panelMode]);

  // 切入时间滚轮列时将选中项对齐到可视区
  useEffect(() => {
    if (!open || panelMode !== 'time') return;
    const activeHour = hourListRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    const activeMinute = minuteListRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeHour?.scrollIntoView?.({ block: 'nearest' });
    activeMinute?.scrollIntoView?.({ block: 'nearest' });
  }, [open, panelMode]);

  const initDraftFromValue = useCallback(() => {
    const currentParsed = parseLocalDateTime(value);
    if (currentParsed) {
      setDraftDate(currentParsed.date);
      setDraftHour(currentParsed.hour);
      setDraftMinute(currentParsed.minute);
      setHourText(pad2(currentParsed.hour));
      setMinuteText(pad2(currentParsed.minute));
      setViewMonth({ year: currentParsed.year, monthIndex: currentParsed.monthIndex });
      return;
    }

    const now = new Date();
    let initialDT = formatDateObjToDateTime(now);
    if (minBound && initialDT < minBound.dateTime) initialDT = minBound.dateTime;
    if (maxBound && initialDT > maxBound.dateTime) initialDT = maxBound.dateTime;
    const resolved = parseLocalDateTime(initialDT);
    const nextDate = resolved?.date ?? formatLocalDate(now);
    const nextHour = resolved?.hour ?? now.getHours();
    const nextMinute = resolved?.minute ?? now.getMinutes();

    setDraftDate(nextDate);
    setDraftHour(nextHour);
    setDraftMinute(nextMinute);
    setHourText(pad2(nextHour));
    setMinuteText(pad2(nextMinute));
    setViewMonth({
      year: resolved?.year ?? now.getFullYear(),
      monthIndex: resolved?.monthIndex ?? now.getMonth()
    });
  }, [maxBound, minBound, value]);

  const toggleOpen = () => {
    if (disabled) return;
    if (open) {
      closePopover(false);
      return;
    }
    initDraftFromValue();
    setPanelMode('calendar');
    setOpen(true);
  };

  const handleClear = (event?: React.MouseEvent) => {
    event?.preventDefault();
    event?.stopPropagation();
    if (disabled) return;
    onChange('');
    closePopover(false);
  };

  // 基于打开时刻计算快捷预设（+24 小时 / +7 天 / +30 天 / 今日 23:59）
  const presets = useMemo(() => {
    const now = new Date();
    const plus24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const plus7d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7, now.getHours(), now.getMinutes());
    const plus30d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 30, now.getHours(), now.getMinutes());
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59);

    const items = [
      { key: '24h', label: copy.preset24h, value: formatDateObjToDateTime(plus24h) },
      { key: '7d', label: copy.preset7d, value: formatDateObjToDateTime(plus7d) },
      { key: '30d', label: copy.preset30d, value: formatDateObjToDateTime(plus30d) },
      { key: 'today-end', label: copy.presetTodayEnd, value: formatDateObjToDateTime(todayEnd) }
    ];
    return items.map((item) => ({
      ...item,
      disabled:
        (minBound !== null && item.value < minBound.dateTime) ||
        (maxBound !== null && item.value > maxBound.dateTime)
    }));
  }, [copy.preset24h, copy.preset30d, copy.preset7d, copy.presetTodayEnd, maxBound, minBound]);

  const cells = useMemo(
    () => buildMonthGrid(viewMonth.year, viewMonth.monthIndex, todayISO, minBound?.date, maxBound?.date),
    [maxBound?.date, minBound?.date, todayISO, viewMonth.monthIndex, viewMonth.year]
  );

  const canGoPrevMonth = useMemo(() => {
    if (!minBound) return true;
    const prevMonthLast = new Date(viewMonth.year, viewMonth.monthIndex, 0);
    return formatLocalDate(prevMonthLast) >= minBound.date;
  }, [minBound, viewMonth.monthIndex, viewMonth.year]);

  const canGoNextMonth = useMemo(() => {
    if (!maxBound) return true;
    const nextMonthFirst = new Date(viewMonth.year, viewMonth.monthIndex + 1, 1);
    return formatLocalDate(nextMonthFirst) <= maxBound.date;
  }, [maxBound, viewMonth.monthIndex, viewMonth.year]);

  const shiftMonth = (delta: -1 | 1) => {
    setPanelMode('calendar');
    setViewMonth((prev) => {
      const shifted = new Date(prev.year, prev.monthIndex + delta, 1);
      return { year: shifted.getFullYear(), monthIndex: shifted.getMonth() };
    });
  };

  const minYear = minDateObj?.getFullYear();
  const maxYear = maxDateObj?.getFullYear();

  const toggleSubPanel = (target: 'year' | 'month' | 'time') => {
    setPanelMode((current) => {
      if (current === target) return 'calendar';
      if (target === 'year') {
        let start = maxYear !== undefined ? Math.min(viewMonth.year - 6, maxYear - (YEAR_PAGE_SIZE - 1)) : viewMonth.year - 2;
        if (viewMonth.year < start) start = viewMonth.year;
        if (viewMonth.year > start + YEAR_PAGE_SIZE - 1) start = viewMonth.year - (YEAR_PAGE_SIZE - 1);
        if (minYear !== undefined && start < minYear) start = minYear;
        setYearPageStart(start);
      }
      return target;
    });
  };

  const canPrevYearPage = minYear === undefined || yearPageStart > minYear;
  const canNextYearPage = maxYear === undefined || yearPageStart + YEAR_PAGE_SIZE - 1 < maxYear;

  const yearOptions = useMemo(() => (
    Array.from({ length: YEAR_PAGE_SIZE }, (_, index) => {
      const year = yearPageStart + index;
      const yearFirst = formatLocalDate(new Date(year, 0, 1));
      const yearLast = formatLocalDate(new Date(year, 11, 31));
      const isDisabled =
        (maxBound !== null && yearFirst > maxBound.date) ||
        (minBound !== null && yearLast < minBound.date);
      return { year, disabled: isDisabled };
    })
  ), [maxBound, minBound, yearPageStart]);

  const monthOptions = useMemo(() => (
    Array.from({ length: 12 }, (_, monthIndex) => {
      const monthFirst = formatLocalDate(new Date(viewMonth.year, monthIndex, 1));
      const monthLast = formatLocalDate(new Date(viewMonth.year, monthIndex + 1, 0));
      const isDisabled =
        (maxBound !== null && monthFirst > maxBound.date) ||
        (minBound !== null && monthLast < minBound.date);
      const label = isEnglish ? EN_SHORT_MONTH_NAMES[monthIndex] : `${monthIndex + 1}月`;
      return { monthIndex, label, disabled: isDisabled };
    })
  ), [isEnglish, maxBound, minBound, viewMonth.year]);

  const handleSelectYear = (year: number) => {
    const firstAllowedMonth = minDateObj && year === minDateObj.getFullYear() ? minDateObj.getMonth() : 0;
    const lastAllowedMonth = maxDateObj && year === maxDateObj.getFullYear() ? maxDateObj.getMonth() : 11;
    const clampedMonth = Math.min(Math.max(viewMonth.monthIndex, firstAllowedMonth), lastAllowedMonth);
    setViewMonth({ year, monthIndex: clampedMonth });
    setPanelMode('calendar');
  };

  const handleSelectMonth = (monthIndex: number) => {
    setViewMonth((prev) => ({ year: prev.year, monthIndex }));
    setPanelMode('calendar');
  };

  const handleSelectDay = (cell: CalendarCell) => {
    if (cell.disabled) return;
    setDraftDate(cell.iso);
    if (!cell.inCurrentMonth) {
      const clicked = parseLocalDate(cell.iso);
      if (clicked) {
        setViewMonth({ year: clicked.getFullYear(), monthIndex: clicked.getMonth() });
      }
    }
  };

  const applyHour = (next: number) => {
    const wrapped = ((next % 24) + 24) % 24;
    setDraftHour(wrapped);
    setHourText(pad2(wrapped));
  };

  const applyMinute = (next: number) => {
    const wrapped = ((next % 60) + 60) % 60;
    setDraftMinute(wrapped);
    setMinuteText(pad2(wrapped));
  };

  const handleHourInputChange = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 2);
    setHourText(digits);
    if (digits !== '') {
      const num = Number(digits);
      if (num >= 0 && num <= 23) {
        setDraftHour(num);
      }
    }
  };

  const commitHourText = (): number => {
    if (hourText.trim() === '') {
      setHourText(pad2(draftHour));
      return draftHour;
    }
    const clamped = clampUnit(Number(hourText), 23);
    setDraftHour(clamped);
    setHourText(pad2(clamped));
    return clamped;
  };

  const handleMinuteInputChange = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 2);
    setMinuteText(digits);
    if (digits !== '') {
      const num = Number(digits);
      if (num >= 0 && num <= 59) {
        setDraftMinute(num);
      }
    }
  };

  const commitMinuteText = (): number => {
    if (minuteText.trim() === '') {
      setMinuteText(pad2(draftMinute));
      return draftMinute;
    }
    const clamped = clampUnit(Number(minuteText), 59);
    setDraftMinute(clamped);
    setMinuteText(pad2(clamped));
    return clamped;
  };

  const handleConfirm = () => {
    const finalHour = commitHourText();
    const finalMinute = commitMinuteText();
    let candidate = formatLocalDateTime(draftDate, finalHour, finalMinute);
    if (minBound && candidate < minBound.dateTime) candidate = minBound.dateTime;
    if (maxBound && candidate > maxBound.dateTime) candidate = maxBound.dateTime;
    onChange(candidate);
    closePopover(true);
  };

  const handleSelectPreset = (presetValue: string) => {
    onChange(presetValue);
    closePopover(true);
  };

  const currentMonthName = EN_MONTH_NAMES[viewMonth.monthIndex] ?? String(viewMonth.monthIndex + 1);
  const monthHeading = isEnglish
    ? `${currentMonthName} ${viewMonth.year}`
    : `${viewMonth.year}年 ${viewMonth.monthIndex + 1}月`;

  const hasValue = parsedValue !== null;
  const draftPreview = `${draftDate} ${pad2(draftHour)}:${pad2(draftMinute)}`;

  return (
    <div className={cn('datetime-picker', className)}>
      <div className="datetime-trigger-wrap">
        <button
          ref={triggerRef}
          id={id}
          type="button"
          className={cn('datetime-trigger', hasValue && clearable && !disabled && 'has-clear')}
          aria-label={ariaLabel || copy.ariaLabel}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-controls={open ? dialogId : undefined}
          aria-required={required || undefined}
          disabled={disabled}
          onClick={toggleOpen}
        >
          <Calendar size={15} className="date-range-trigger-icon" aria-hidden="true" />
          <span className={cn('datetime-trigger-text', !hasValue && 'is-placeholder')}>
            {parsedValue ? (
              <>
                <span>{parsedValue.date}</span>
                <span className="datetime-trigger-time">{`${pad2(parsedValue.hour)}:${pad2(parsedValue.minute)}`}</span>
              </>
            ) : (
              placeholder || copy.placeholder
            )}
          </span>
          <ChevronDown
            size={14}
            className="date-range-chevron"
            data-open={open ? 'true' : undefined}
            aria-hidden="true"
          />
        </button>

        {hasValue && clearable && !disabled && (
          <button
            type="button"
            className="datetime-clear-btn"
            aria-label={copy.clear}
            title={copy.clear}
            onClick={handleClear}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      <FloatingDropdown
        open={open}
        anchorRef={triggerRef}
        menuRef={menuRef}
        align={align}
        width={328}
        id={dialogId}
        role="dialog"
        className="date-range-popover datetime-popover"
      >
        <div className="date-range-presets" role="group" aria-label={copy.dialogLabel}>
          {presets.map((preset) => (
            <button
              key={preset.key}
              type="button"
              className="date-range-preset-btn"
              disabled={preset.disabled}
              onClick={() => handleSelectPreset(preset.value)}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="date-range-header">
          <button
            type="button"
            className="date-range-nav-btn"
            aria-label={copy.prevMonth}
            disabled={!canGoPrevMonth}
            onClick={() => shiftMonth(-1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <div className="date-range-month-label">
            {isEnglish ? (
              <>
                <button
                  type="button"
                  className={cn('date-ym-trigger', panelMode === 'month' && 'is-active')}
                  aria-label={copy.selectMonth}
                  aria-expanded={panelMode === 'month'}
                  onClick={() => toggleSubPanel('month')}
                >
                  <span>{currentMonthName}</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={panelMode === 'month' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
                <span className="date-ym-sr-space" aria-hidden="true"> </span>
                <button
                  type="button"
                  className={cn('date-ym-trigger', panelMode === 'year' && 'is-active')}
                  aria-label={copy.selectYear}
                  aria-expanded={panelMode === 'year'}
                  onClick={() => toggleSubPanel('year')}
                >
                  <span>{viewMonth.year}</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={panelMode === 'year' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={cn('date-ym-trigger', panelMode === 'year' && 'is-active')}
                  aria-label={copy.selectYear}
                  aria-expanded={panelMode === 'year'}
                  onClick={() => toggleSubPanel('year')}
                >
                  <span>{viewMonth.year}年</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={panelMode === 'year' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
                <span className="date-ym-sr-space" aria-hidden="true"> </span>
                <button
                  type="button"
                  className={cn('date-ym-trigger', panelMode === 'month' && 'is-active')}
                  aria-label={copy.selectMonth}
                  aria-expanded={panelMode === 'month'}
                  onClick={() => toggleSubPanel('month')}
                >
                  <span>{viewMonth.monthIndex + 1}月</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={panelMode === 'month' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            className="date-range-nav-btn"
            aria-label={copy.nextMonth}
            disabled={!canGoNextMonth}
            onClick={() => shiftMonth(1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>

        {panelMode === 'year' ? (
          <div className="date-ym-panel" role="listbox" aria-label={copy.selectYear}>
            <div className="date-ym-panel-bar">
              <button
                type="button"
                className="date-range-nav-btn"
                aria-label={copy.prevYears}
                disabled={!canPrevYearPage}
                onClick={() => setYearPageStart((prev) => prev - YEAR_PAGE_SIZE)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
              <span className="date-ym-panel-title">
                {yearPageStart} – {yearPageStart + YEAR_PAGE_SIZE - 1}
              </span>
              <button
                type="button"
                className="date-range-nav-btn"
                aria-label={copy.nextYears}
                disabled={!canNextYearPage}
                onClick={() => setYearPageStart((prev) => prev + YEAR_PAGE_SIZE)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="date-ym-grid">
              {yearOptions.map((item) => (
                <button
                  key={item.year}
                  type="button"
                  role="option"
                  aria-selected={item.year === viewMonth.year}
                  className={cn(
                    'date-ym-option',
                    item.year === viewMonth.year && 'is-selected',
                    item.year === today.getFullYear() && 'is-current'
                  )}
                  data-year={item.year}
                  disabled={item.disabled}
                  onClick={() => handleSelectYear(item.year)}
                >
                  {item.year}
                </button>
              ))}
            </div>
          </div>
        ) : panelMode === 'month' ? (
          <div className="date-ym-panel" role="listbox" aria-label={copy.selectMonth}>
            <div className="date-ym-grid">
              {monthOptions.map((item) => (
                <button
                  key={item.monthIndex}
                  type="button"
                  role="option"
                  aria-selected={item.monthIndex === viewMonth.monthIndex}
                  className={cn(
                    'date-ym-option is-month',
                    item.monthIndex === viewMonth.monthIndex && 'is-selected',
                    viewMonth.year === today.getFullYear() && item.monthIndex === today.getMonth() && 'is-current'
                  )}
                  data-month={item.monthIndex + 1}
                  disabled={item.disabled}
                  onClick={() => handleSelectMonth(item.monthIndex)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        ) : panelMode === 'time' ? (
          <div className="datetime-wheel-panel" role="group" aria-label={copy.timeLabel}>
            <div className="datetime-wheel-columns">
              <div className="datetime-wheel-col">
                <span className="datetime-wheel-heading">{copy.hourLabel}</span>
                <div
                  ref={hourListRef}
                  className="datetime-wheel-list"
                  role="listbox"
                  aria-label={copy.hourLabel}
                >
                  {HOURS.map((hour) => {
                    const isSelected = hour === draftHour;
                    return (
                      <button
                        key={hour}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-hour={pad2(hour)}
                        className={cn('datetime-wheel-item', isSelected && 'is-active')}
                        onClick={() => applyHour(hour)}
                      >
                        {pad2(hour)}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="datetime-wheel-col">
                <span className="datetime-wheel-heading">{copy.minuteLabel}</span>
                <div
                  ref={minuteListRef}
                  className="datetime-wheel-list"
                  role="listbox"
                  aria-label={copy.minuteLabel}
                >
                  {MINUTES.map((minute) => {
                    const isSelected = minute === draftMinute;
                    return (
                      <button
                        key={minute}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-minute={pad2(minute)}
                        className={cn('datetime-wheel-item', isSelected && 'is-active')}
                        onClick={() => applyMinute(minute)}
                      >
                        {pad2(minute)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div>
            <div className="date-range-weekdays" aria-hidden="true">
              {copy.weekdays.map((dayLabel) => (
                <span key={dayLabel} className="date-range-weekday">{dayLabel}</span>
              ))}
            </div>

            <div className="date-range-grid" role="grid" aria-label={monthHeading}>
              {cells.map((cell) => {
                const isSelected = cell.iso === draftDate;
                return (
                  <div key={cell.iso} className="date-range-cell">
                    <button
                      type="button"
                      className={cn(
                        'date-range-day',
                        !cell.inCurrentMonth && 'is-outside',
                        cell.isToday && 'is-today',
                        isSelected && 'is-range-start'
                      )}
                      data-date={cell.iso}
                      disabled={cell.disabled}
                      aria-label={cell.iso}
                      aria-pressed={isSelected}
                      onClick={() => handleSelectDay(cell)}
                    >
                      <span>{cell.day}</span>
                      {cell.isToday && <span className="date-range-today-dot" aria-hidden="true" />}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="datetime-time-bar">
          <span className="datetime-time-label">
            <Clock size={14} aria-hidden="true" />
            <span>{copy.timeLabel}</span>
          </span>
          <div className="datetime-time-controls">
            <div className="datetime-unit">
              <input
                type="text"
                inputMode="numeric"
                maxLength={2}
                className="datetime-unit-input"
                aria-label={copy.hourLabel}
                value={hourText}
                onChange={(event) => handleHourInputChange(event.target.value)}
                onBlur={commitHourText}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    applyHour(draftHour + 1);
                  } else if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    applyHour(draftHour - 1);
                  } else if (event.key === 'Enter') {
                    event.preventDefault();
                    handleConfirm();
                  }
                }}
              />
              <span className="datetime-step-stack">
                <button
                  type="button"
                  className="datetime-step-btn"
                  aria-label={copy.incHour}
                  onClick={() => applyHour(draftHour + 1)}
                >
                  <ArrowUp size={10} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="datetime-step-btn"
                  aria-label={copy.decHour}
                  onClick={() => applyHour(draftHour - 1)}
                >
                  <ArrowDown size={10} aria-hidden="true" />
                </button>
              </span>
            </div>

            <span className="datetime-time-colon" aria-hidden="true">:</span>

            <div className="datetime-unit">
              <input
                type="text"
                inputMode="numeric"
                maxLength={2}
                className="datetime-unit-input"
                aria-label={copy.minuteLabel}
                value={minuteText}
                onChange={(event) => handleMinuteInputChange(event.target.value)}
                onBlur={commitMinuteText}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    applyMinute(draftMinute + 1);
                  } else if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    applyMinute(draftMinute - 1);
                  } else if (event.key === 'Enter') {
                    event.preventDefault();
                    handleConfirm();
                  }
                }}
              />
              <span className="datetime-step-stack">
                <button
                  type="button"
                  className="datetime-step-btn"
                  aria-label={copy.incMinute}
                  onClick={() => applyMinute(draftMinute + 1)}
                >
                  <ArrowUp size={10} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="datetime-step-btn"
                  aria-label={copy.decMinute}
                  onClick={() => applyMinute(draftMinute - 1)}
                >
                  <ArrowDown size={10} aria-hidden="true" />
                </button>
              </span>
            </div>

            <button
              type="button"
              className={cn('datetime-wheel-toggle', panelMode === 'time' && 'is-active')}
              aria-pressed={panelMode === 'time'}
              onClick={() => toggleSubPanel('time')}
            >
              <List size={12} aria-hidden="true" />
              <span>{panelMode === 'time' ? copy.backCalendar : copy.pickTime}</span>
            </button>
          </div>
        </div>

        <div className="datetime-footer">
          <span className="datetime-footer-preview" title={draftPreview}>
            {draftPreview}
          </span>
          <div className="datetime-footer-actions">
            {clearable && (
              <button
                type="button"
                className="datetime-footer-clear"
                onClick={() => handleClear()}
              >
                {copy.clear}
              </button>
            )}
            <button
              type="button"
              className="datetime-footer-confirm"
              onClick={handleConfirm}
            >
              {copy.confirm}
            </button>
          </div>
        </div>
      </FloatingDropdown>
    </div>
  );
}
