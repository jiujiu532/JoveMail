import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import {
  countDateRangeDays,
  createCurrentMonthDateRange,
  createPresetDateRange,
  formatLocalDate,
  parseLocalDate,
  type DateRangeValue
} from '../../lib/dateRange';
import { DateRangePicker } from './DateRangePicker';

describe('DateRangePicker date helpers', () => {
  it('formats and parses local dates strictly without timezone drift', () => {
    const sample = new Date(2026, 11, 14);
    expect(formatLocalDate(sample)).toBe('2026-12-14');
    const parsed = parseLocalDate('2026-12-14');
    expect(parsed?.getFullYear()).toBe(2026);
    expect(parsed?.getMonth()).toBe(11);
    expect(parsed?.getDate()).toBe(14);
    expect(parseLocalDate('2026-02-30')).toBeNull();
    expect(parseLocalDate('not-a-date')).toBeNull();
  });

  it('computes preset and inclusive day counts accurately', () => {
    const today = new Date(2026, 11, 14);
    expect(createPresetDateRange(7, today)).toEqual({ start: '2026-12-08', end: '2026-12-14' });
    expect(createPresetDateRange(30, today)).toEqual({ start: '2026-11-15', end: '2026-12-14' });
    expect(createCurrentMonthDateRange(today)).toEqual({ start: '2026-12-01', end: '2026-12-14' });
    expect(countDateRangeDays({ start: '2026-12-08', end: '2026-12-14' })).toBe(7);
    expect(countDateRangeDays({ start: '2026-12-14', end: '2026-12-14' })).toBe(1);
    expect(countDateRangeDays({ start: '2026-12-15', end: '2026-12-14' })).toBe(0);
  });
});

describe('DateRangePicker component', () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderPicker(value: DateRangeValue, onChange = vi.fn(), maxDate = '2026-12-14') {
    act(() => {
      root.render(
        <DateRangePicker
          value={value}
          onChange={onChange}
          maxDate={maxDate}
        />
      );
    });
    return { onChange };
  }

  it('renders trigger text, days badge, and opens/closes via click and Escape', () => {
    renderPicker({ start: '2026-12-08', end: '2026-12-14' });
    const trigger = container.querySelector<HTMLButtonElement>('.date-range-trigger')!;
    expect(trigger.textContent).toContain('2026-12-08');
    expect(trigger.textContent).toContain('2026-12-14');
    expect(trigger.textContent).toContain('7 天');
    expect(document.querySelector('.date-range-popover')).toBeNull();

    act(() => trigger.click());
    expect(document.querySelector('.date-range-popover')).not.toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('.date-range-popover')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('applies quick presets immediately and closes the popover', () => {
    const onChange = vi.fn();
    renderPicker({ start: '2026-12-08', end: '2026-12-14' }, onChange, '2026-12-14');

    const trigger = container.querySelector<HTMLButtonElement>('.date-range-trigger')!;
    act(() => trigger.click());

    const presetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.date-range-preset-btn'));
    const thisMonthBtn = presetButtons.find((btn) => btn.textContent === '本月')!;
    act(() => thisMonthBtn.click());

    expect(onChange).toHaveBeenCalledWith({ start: '2026-12-01', end: '2026-12-14' });
    expect(document.querySelector('.date-range-popover')).toBeNull();
  });

  it('supports clicking start date, hovering to preview, and clicking end date (including reverse order)', () => {
    const onChange = vi.fn();
    renderPicker({ start: '2026-12-01', end: '2026-12-14' }, onChange, '2026-12-14');

    act(() => container.querySelector<HTMLButtonElement>('.date-range-trigger')!.click());

    // 先点 12-10，再悬停 12-05（反向预览），再点 12-05
    const day10 = document.querySelector<HTMLButtonElement>('button[data-date="2026-12-10"]')!;
    const day05 = document.querySelector<HTMLButtonElement>('button[data-date="2026-12-05"]')!;
    const day07 = document.querySelector<HTMLButtonElement>('button[data-date="2026-12-07"]')!;
    const futureDay = document.querySelector<HTMLButtonElement>('button[data-date="2026-12-20"]')!;

    expect(futureDay.disabled).toBe(true);

    act(() => day10.click());
    expect(onChange).not.toHaveBeenCalled();
    expect(document.querySelector('.date-range-footer')?.textContent).toContain('请选择结束日期');

    act(() => {
      day05.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(day07.classList.contains('is-in-range')).toBe(true);

    act(() => day05.click());
    expect(onChange).toHaveBeenCalledWith({ start: '2026-12-05', end: '2026-12-10' });
    expect(document.querySelector('.date-range-popover')).toBeNull();
  });

  it('supports month navigation and English locale copy', () => {
    act(() => useAppStore.setState({ language: 'en-US' }));
    renderPicker({ start: '2026-12-08', end: '2026-12-14' }, vi.fn(), '2026-12-14');

    const trigger = container.querySelector<HTMLButtonElement>('.date-range-trigger')!;
    expect(trigger.textContent).toContain('7d');

    act(() => trigger.click());
    expect(document.querySelector('.date-range-month-label')?.textContent).toBe('December 2026');

    const prevBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Previous month"]')!;
    const nextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Next month"]')!;
    expect(nextBtn.disabled).toBe(true);

    act(() => prevBtn.click());
    expect(document.querySelector('.date-range-month-label')?.textContent).toBe('November 2026');
    expect(nextBtn.disabled).toBe(false);
  });
});
