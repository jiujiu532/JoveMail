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
import { useAppStore } from '../../store';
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

const YEAR_PAGE_SIZE = 12;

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
  const language = useAppStore((state) => state.language);
  const isEnglish = language === 'en-US';
  const [open, setOpen] = useState(false);
  const [draftStart, setDraftStart] = useState<string | null>(null);
  const [hoverDate, setHoverDate] = useState<string | null>(null);
  const [spanError, setSpanError] = useState(false);
  const [ymPanel, setYmPanel] = useState<'year' | 'month' | null>(null);

  const todayISO = formatLocalDate(new Date());
  const todayDate = useMemo(() => parseLocalDate(todayISO) || new Date(), [todayISO]);
  const effectiveMaxISO = maxDate ?? todayISO;
  const maxDateObj = useMemo(() => parseLocalDate(effectiveMaxISO), [effectiveMaxISO]);
  const minDateObj = useMemo(() => (minDate ? parseLocalDate(minDate) : null), [minDate]);

  const anchorMonthFromValue = useCallback((range: DateRangeValue) => {
    const endDate = parseLocalDate(range.end) || parseLocalDate(effectiveMaxISO) || new Date();
    return { year: endDate.getFullYear(), monthIndex: endDate.getMonth() };
  }, [effectiveMaxISO]);

  const [viewMonth, setViewMonth] = useState<{ year: number; monthIndex: number }>(() => anchorMonthFromValue(value));
  const [yearPageStart, setYearPageStart] = useState<number>(() => viewMonth.year - (YEAR_PAGE_SIZE - 1));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogId = useId();

  const closePopover = useCallback((refocusTrigger = false) => {
    setOpen(false);
    setDraftStart(null);
    setHoverDate(null);
    setSpanError(false);
    setYmPanel(null);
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
        if (ymPanel !== null) {
          setYmPanel(null);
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
  }, [closePopover, open, ymPanel]);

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
    setYmPanel(null);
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
    setYmPanel(null);
    setViewMonth((prev) => {
      const shifted = new Date(prev.year, prev.monthIndex + delta, 1);
      return { year: shifted.getFullYear(), monthIndex: shifted.getMonth() };
    });
  };

  const minYear = minDateObj?.getFullYear();
  const maxYear = maxDateObj?.getFullYear();

  const toggleYmPanel = (panel: 'year' | 'month') => {
    setYmPanel((current) => {
      if (current === panel) return null;
      if (panel === 'year') {
        let start = maxYear !== undefined ? Math.min(viewMonth.year - 6, maxYear - (YEAR_PAGE_SIZE - 1)) : viewMonth.year - 5;
        if (viewMonth.year < start) start = viewMonth.year;
        if (viewMonth.year > start + YEAR_PAGE_SIZE - 1) start = viewMonth.year - (YEAR_PAGE_SIZE - 1);
        if (minYear !== undefined && start < minYear) start = minYear;
        setYearPageStart(start);
      }
      return panel;
    });
  };

  const canPrevYearPage = minYear === undefined || yearPageStart > minYear;
  const canNextYearPage = maxYear === undefined || yearPageStart + YEAR_PAGE_SIZE - 1 < maxYear;

  const yearOptions = useMemo(() => (
    Array.from({ length: YEAR_PAGE_SIZE }, (_, index) => {
      const year = yearPageStart + index;
      const yearFirst = formatLocalDate(new Date(year, 0, 1));
      const yearLast = formatLocalDate(new Date(year, 11, 31));
      const isDisabled = yearFirst > effectiveMaxISO || (minDate !== undefined && yearLast < minDate);
      return { year, disabled: isDisabled };
    })
  ), [effectiveMaxISO, minDate, yearPageStart]);

  const monthOptions = useMemo(() => (
    Array.from({ length: 12 }, (_, monthIndex) => {
      const monthFirst = formatLocalDate(new Date(viewMonth.year, monthIndex, 1));
      const monthLast = formatLocalDate(new Date(viewMonth.year, monthIndex + 1, 0));
      const isDisabled = monthFirst > effectiveMaxISO || (minDate !== undefined && monthLast < minDate);
      const label = isEnglish ? EN_SHORT_MONTH_NAMES[monthIndex] : `${monthIndex + 1}月`;
      return { monthIndex, label, disabled: isDisabled };
    })
  ), [effectiveMaxISO, isEnglish, minDate, viewMonth.year]);

  const handleSelectYear = (year: number) => {
    const firstAllowedMonth = minDateObj && year === minDateObj.getFullYear() ? minDateObj.getMonth() : 0;
    const lastAllowedMonth = maxDateObj && year === maxDateObj.getFullYear() ? maxDateObj.getMonth() : 11;
    const clampedMonth = Math.min(Math.max(viewMonth.monthIndex, firstAllowedMonth), lastAllowedMonth);
    setViewMonth({ year, monthIndex: clampedMonth });
    setYmPanel(null);
  };

  const handleSelectMonth = (monthIndex: number) => {
    setViewMonth((prev) => ({ year: prev.year, monthIndex }));
    setYmPanel(null);
  };

  const currentMonthName = EN_MONTH_NAMES[viewMonth.monthIndex] ?? String(viewMonth.monthIndex + 1);

  const monthHeading = useMemo(() => {
    const monthNumber = viewMonth.monthIndex + 1;
    return text.dateRange.monthTitle
      .replace('{year}', String(viewMonth.year))
      .replace('{month}', String(monthNumber))
      .replace('{monthName}', currentMonthName);
  }, [currentMonthName, text.dateRange.monthTitle, viewMonth.monthIndex, viewMonth.year]);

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
          <div className="date-range-month-label">
            {isEnglish ? (
              <>
                <button
                  type="button"
                  className={cn('date-ym-trigger', ymPanel === 'month' && 'is-active')}
                  aria-label="Select month"
                  aria-expanded={ymPanel === 'month'}
                  onClick={() => toggleYmPanel('month')}
                >
                  <span>{currentMonthName}</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={ymPanel === 'month' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
                <span className="date-ym-sr-space" aria-hidden="true"> </span>
                <button
                  type="button"
                  className={cn('date-ym-trigger', ymPanel === 'year' && 'is-active')}
                  aria-label="Select year"
                  aria-expanded={ymPanel === 'year'}
                  onClick={() => toggleYmPanel('year')}
                >
                  <span>{viewMonth.year}</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={ymPanel === 'year' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={cn('date-ym-trigger', ymPanel === 'year' && 'is-active')}
                  aria-label="选择年份"
                  aria-expanded={ymPanel === 'year'}
                  onClick={() => toggleYmPanel('year')}
                >
                  <span>{viewMonth.year}年</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={ymPanel === 'year' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
                <span className="date-ym-sr-space" aria-hidden="true"> </span>
                <button
                  type="button"
                  className={cn('date-ym-trigger', ymPanel === 'month' && 'is-active')}
                  aria-label="选择月份"
                  aria-expanded={ymPanel === 'month'}
                  onClick={() => toggleYmPanel('month')}
                >
                  <span>{viewMonth.monthIndex + 1}月</span>
                  <ChevronDown
                    size={13}
                    className="date-ym-caret"
                    data-open={ymPanel === 'month' ? 'true' : undefined}
                    aria-hidden="true"
                  />
                </button>
              </>
            )}
          </div>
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

        {ymPanel === 'year' ? (
          <div className="date-ym-panel" role="listbox" aria-label={isEnglish ? 'Select year' : '选择年份'}>
            <div className="date-ym-panel-bar">
              <button
                type="button"
                className="date-range-nav-btn"
                aria-label={isEnglish ? 'Previous years' : '上一组年份'}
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
                aria-label={isEnglish ? 'Next years' : '下一组年份'}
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
                    item.year === todayDate.getFullYear() && 'is-current'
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
        ) : ymPanel === 'month' ? (
          <div className="date-ym-panel" role="listbox" aria-label={isEnglish ? 'Select month' : '选择月份'}>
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
                    viewMonth.year === todayDate.getFullYear() && item.monthIndex === todayDate.getMonth() && 'is-current'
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
        ) : (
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
        )}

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
