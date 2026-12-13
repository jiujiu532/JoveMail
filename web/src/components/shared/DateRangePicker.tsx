import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  countDateRangeDays,
  createCurrentMonthDateRange,
  createPresetDateRange,
  formatLocalDate,
  parseLocalDate,
  type DateRangeValue
} from '../../lib/dateRange';
import { cn } from '../../lib/utils';
import { useText } from '../../locales';
import { FloatingDropdown } from './FloatingDropdown';
import '../../styles/date-range-picker.css';

export type DateRangePickerProps = {
  value: DateRangeValue;
  onChange: (value: DateRangeValue) => void;
  ariaLabel?: string;
  align?: 'start' | 'end';
  className?: string;
  maxDate?: string;
  minDate?: string;
  maxSpanDays?: number;
  disabled?: boolean;
};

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

const DEFAULT_MAX_SPAN_DAYS = 366;

function normalizePair(a: string, b: string): DateRangeValue {
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

type CalendarCell = {
  iso: string;
  day: number;
  inCurrentMonth: boolean;
  disabled: boolean;
  isToday: boolean;
};

/** 生成固定 6×7 日历网格（周一为每周第一天），切月时高度稳定无抖动 */
function buildMonthGrid(year: number, monthIndex: number, todayISO: string, maxISO: string, minISO?: string): CalendarCell[] {
  const firstOfMonth = new Date(year, monthIndex, 1);
  const mondayOffset = (firstOfMonth.getDay() + 6) % 7;
  const gridStart = new Date(year, monthIndex, 1 - mondayOffset);
  const cells: CalendarCell[] = [];

  for (let i = 0; i < 42; i += 1) {
    const current = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const iso = formatLocalDate(current);
    const disabled = iso > maxISO || (minISO !== undefined && iso < minISO);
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

export function DateRangePicker({
  value,
  onChange,
  ariaLabel,
  align = 'end',
  className,
  maxDate,
  minDate,
  maxSpanDays = DEFAULT_MAX_SPAN_DAYS,
  disabled = false
}: DateRangePickerProps) {
  const text = useText();
  const [open, setOpen] = useState(false);
  const [draftStart, setDraftStart] = useState<string | null>(null);
  const [hoverDate, setHoverDate] = useState<string | null>(null);
  const [spanError, setSpanError] = useState(false);

  const todayISO = formatLocalDate(new Date());
  const effectiveMaxISO = maxDate ?? todayISO;

  const anchorMonthFromValue = useCallback((range: DateRangeValue) => {
    const endDate = parseLocalDate(range.end) || parseLocalDate(effectiveMaxISO) || new Date();
    return { year: endDate.getFullYear(), monthIndex: endDate.getMonth() };
  }, [effectiveMaxISO]);

  const [viewMonth, setViewMonth] = useState<{ year: number; monthIndex: number }>(() => anchorMonthFromValue(value));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogId = useId();

  const closePopover = useCallback((refocusTrigger = false) => {
    setOpen(false);
    setDraftStart(null);
    setHoverDate(null);
    setSpanError(false);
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
        closePopover(true);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closePopover, open]);

  const toggleOpen = () => {
    if (disabled) return;
    if (open) {
      closePopover(false);
      return;
    }
    setViewMonth(anchorMonthFromValue(value));
    setDraftStart(null);
    setHoverDate(null);
    setSpanError(false);
    setOpen(true);
  };

  const referenceToday = useMemo(
    () => parseLocalDate(effectiveMaxISO) || new Date(),
    [effectiveMaxISO]
  );

  const presets = useMemo(() => ([
    { key: '7d', label: text.dateRange.preset7d, range: createPresetDateRange(7, referenceToday) },
    { key: '30d', label: text.dateRange.preset30d, range: createPresetDateRange(30, referenceToday) },
    { key: '90d', label: text.dateRange.preset90d, range: createPresetDateRange(90, referenceToday) },
    { key: 'month', label: text.dateRange.presetThisMonth, range: createCurrentMonthDateRange(referenceToday) }
  ]), [referenceToday, text.dateRange]);

  const selectedDays = Math.max(1, countDateRangeDays(value));

  // 预览区间：已选起始日时用 [draftStart, hoverDate]，否则用当前生效值
  const activeRange = useMemo<DateRangeValue>(() => {
    if (draftStart) {
      return normalizePair(draftStart, hoverDate ?? draftStart);
    }
    return normalizePair(value.start, value.end);
  }, [draftStart, hoverDate, value.end, value.start]);

  const isPreviewing = draftStart !== null;
  const activeDays = Math.max(1, countDateRangeDays(activeRange));

  const cells = useMemo(
    () => buildMonthGrid(viewMonth.year, viewMonth.monthIndex, todayISO, effectiveMaxISO, minDate),
    [effectiveMaxISO, minDate, todayISO, viewMonth.monthIndex, viewMonth.year]
  );

  const canGoNextMonth = useMemo(() => {
    const nextMonthFirst = new Date(viewMonth.year, viewMonth.monthIndex + 1, 1);
    return formatLocalDate(nextMonthFirst) <= effectiveMaxISO;
  }, [effectiveMaxISO, viewMonth.monthIndex, viewMonth.year]);

  const canGoPrevMonth = useMemo(() => {
    if (!minDate) return true;
    const prevMonthLast = new Date(viewMonth.year, viewMonth.monthIndex, 0);
    return formatLocalDate(prevMonthLast) >= minDate;
  }, [minDate, viewMonth.monthIndex, viewMonth.year]);

  const shiftMonth = (delta: -1 | 1) => {
    setViewMonth((prev) => {
      const shifted = new Date(prev.year, prev.monthIndex + delta, 1);
      return { year: shifted.getFullYear(), monthIndex: shifted.getMonth() };
    });
  };

  const monthHeading = useMemo(() => {
    const monthNumber = viewMonth.monthIndex + 1;
    const monthName = EN_MONTH_NAMES[viewMonth.monthIndex] ?? String(monthNumber);
    return text.dateRange.monthTitle
      .replace('{year}', String(viewMonth.year))
      .replace('{month}', String(monthNumber))
      .replace('{monthName}', monthName);
  }, [text.dateRange.monthTitle, viewMonth.monthIndex, viewMonth.year]);

  const handleSelectPreset = (range: DateRangeValue) => {
    onChange(range);
    closePopover(true);
  };

  const handleDayClick = (cell: CalendarCell) => {
    if (cell.disabled) return;
    setSpanError(false);

    if (!draftStart) {
      setDraftStart(cell.iso);
      setHoverDate(cell.iso);
      if (!cell.inCurrentMonth) {
        const clicked = parseLocalDate(cell.iso);
        if (clicked) {
          setViewMonth({ year: clicked.getFullYear(), monthIndex: clicked.getMonth() });
        }
      }
      return;
    }

    const candidate = normalizePair(draftStart, cell.iso);
    if (countDateRangeDays(candidate) > maxSpanDays) {
      setSpanError(true);
      return;
    }
    onChange(candidate);
    closePopover(true);
  };

  return (
    <div className={cn('date-range-picker', className)}>
      <button
        ref={triggerRef}
        type="button"
        className="date-range-trigger"
        aria-label={ariaLabel || text.dateRange.ariaLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? dialogId : undefined}
        disabled={disabled}
        onClick={toggleOpen}
      >
        <Calendar size={15} className="date-range-trigger-icon" aria-hidden="true" />
        <span className="date-range-trigger-text">
          {value.start}
          <span className="date-range-trigger-sep" aria-hidden="true">—</span>
          {value.end}
        </span>
        <span className="date-range-days-pill">
          {text.dateRange.daysBadge.replace('{days}', String(selectedDays))}
        </span>
        <ChevronDown
          size={14}
          className="date-range-chevron"
          data-open={open ? 'true' : undefined}
          aria-hidden="true"
        />
      </button>

      <FloatingDropdown
        open={open}
        anchorRef={triggerRef}
        menuRef={menuRef}
        align={align}
        width={328}
        id={dialogId}
        role="dialog"
        className="date-range-popover"
      >
        <div className="date-range-presets" role="group" aria-label={text.dateRange.dialogLabel}>
          {presets.map((preset) => {
            const isMatched = !draftStart && value.start === preset.range.start && value.end === preset.range.end;
            return (
              <button
                key={preset.key}
                type="button"
                className={cn('date-range-preset-btn', isMatched && 'is-active')}
                aria-pressed={isMatched}
                onClick={() => handleSelectPreset(preset.range)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        <div className="date-range-header">
          <button
            type="button"
            className="date-range-nav-btn"
            aria-label={text.dateRange.prevMonth}
            disabled={!canGoPrevMonth}
            onClick={() => shiftMonth(-1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <span className="date-range-month-label">{monthHeading}</span>
          <button
            type="button"
            className="date-range-nav-btn"
            aria-label={text.dateRange.nextMonth}
            disabled={!canGoNextMonth}
            onClick={() => shiftMonth(1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>

        <div>
          <div className="date-range-weekdays" aria-hidden="true">
            {text.dateRange.weekdays.map((dayLabel) => (
              <span key={dayLabel} className="date-range-weekday">{dayLabel}</span>
            ))}
          </div>

          <div
            className="date-range-grid"
            role="grid"
            aria-label={monthHeading}
            onMouseLeave={() => {
              if (draftStart) setHoverDate(draftStart);
            }}
          >
            {cells.map((cell) => {
              const isStart = cell.iso === activeRange.start;
              const isEnd = cell.iso === activeRange.end;
              const isSpan = activeRange.start !== activeRange.end;
              const isInRange = cell.iso > activeRange.start && cell.iso < activeRange.end;
              return (
                <div
                  key={cell.iso}
                  className={cn(
                    'date-range-cell',
                    isStart && 'is-range-start',
                    isEnd && 'is-range-end',
                    isSpan && 'is-span-range',
                    isInRange && 'is-in-range',
                    isPreviewing && 'is-preview'
                  )}
                >
                  <button
                    type="button"
                    className={cn(
                      'date-range-day',
                      !cell.inCurrentMonth && 'is-outside',
                      cell.isToday && 'is-today',
                      isStart && 'is-range-start',
                      isEnd && 'is-range-end',
                      isInRange && 'is-in-range'
                    )}
                    data-date={cell.iso}
                    disabled={cell.disabled}
                    aria-label={cell.iso}
                    aria-pressed={isStart || isEnd || isInRange}
                    onMouseEnter={() => {
                      if (draftStart && !cell.disabled) {
                        setHoverDate(cell.iso);
                      }
                    }}
                    onClick={() => handleDayClick(cell)}
                  >
                    <span>{cell.day}</span>
                    {cell.isToday && <span className="date-range-today-dot" aria-hidden="true" />}
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="date-range-footer">
          <div className="date-range-footer-range">
            {spanError ? (
              <span className="date-range-footer-error">
                {text.dateRange.rangeTooLong.replace('{max}', String(maxSpanDays))}
              </span>
            ) : draftStart ? (
              <>
                <span>{draftStart}</span>
                <span aria-hidden="true">→</span>
                <span className="date-range-footer-hint">{text.dateRange.pickEndDate}</span>
              </>
            ) : (
              <>
                <span>{value.start}</span>
                <span aria-hidden="true">—</span>
                <span>{value.end}</span>
              </>
            )}
          </div>
          <span className="date-range-footer-badge">
            {text.dateRange.selectedSummary.replace('{days}', String(draftStart ? activeDays : selectedDays))}
          </span>
        </div>
      </FloatingDropdown>
    </div>
  );
}
