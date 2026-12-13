import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { DateRangePicker } from './DateRangePicker';
import { DateTimePicker, type DateTimePickerProps } from './DateTimePicker';

describe('DateTimePicker component', () => {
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderPicker(props: Partial<DateTimePickerProps> = {}) {
    const onChange = props.onChange ?? vi.fn();
    act(() => {
      root.render(
        <DateTimePicker
          value={props.value ?? ''}
          onChange={onChange}
          {...props}
        />
      );
    });
    return { onChange };
  }

  it('renders placeholder or formatted datetime value, and opens/closes with click and Escape', () => {
    renderPicker({ value: '', placeholder: '请选择到期时间' });
    const trigger = container.querySelector<HTMLButtonElement>('.datetime-trigger')!;
    expect(trigger.textContent).toContain('请选择到期时间');
    expect(container.querySelector('.datetime-clear-btn')).toBeNull();
    expect(document.querySelector('.datetime-popover')).toBeNull();

    renderPicker({ value: '2026-12-14T04:19' });
    expect(trigger.textContent).toContain('2026-12-14');
    expect(trigger.textContent).toContain('04:19');
    expect(container.querySelector('.datetime-clear-btn')).not.toBeNull();

    act(() => trigger.click());
    expect(document.querySelector('.datetime-popover')).not.toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('.datetime-popover')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('applies quick presets (+24h, +7d, +30d, today 23:59) immediately and closes popover', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 14, 9, 30, 0));

    const onChange = vi.fn();
    renderPicker({ value: '', onChange });
    const trigger = container.querySelector<HTMLButtonElement>('.datetime-trigger')!;

    act(() => trigger.click());
    const preset24h = Array.from(document.querySelectorAll<HTMLButtonElement>('.date-range-preset-btn'))
      .find((btn) => btn.textContent === '+24 小时')!;
    act(() => preset24h.click());
    expect(onChange).toHaveBeenLastCalledWith('2026-12-15T09:30');
    expect(document.querySelector('.datetime-popover')).toBeNull();

    act(() => trigger.click());
    const presetTodayEnd = Array.from(document.querySelectorAll<HTMLButtonElement>('.date-range-preset-btn'))
      .find((btn) => btn.textContent === '今日 23:59')!;
    act(() => presetTodayEnd.click());
    expect(onChange).toHaveBeenLastCalledWith('2026-12-14T23:59');
  });

  it('allows picking a date, stepping/typing hour and minute, and confirming output', () => {
    const onChange = vi.fn();
    renderPicker({ value: '2026-12-14T04:19', onChange });

    act(() => container.querySelector<HTMLButtonElement>('.datetime-trigger')!.click());

    const day20 = document.querySelector<HTMLButtonElement>('button[data-date="2026-12-20"]')!;
    act(() => day20.click());

    const incHourBtn = document.querySelector<HTMLButtonElement>('button[aria-label="增加小时"]')!;
    const decMinBtn = document.querySelector<HTMLButtonElement>('button[aria-label="减少分钟"]')!;
    act(() => {
      incHourBtn.click();
      decMinBtn.click();
    });

    const hourInput = document.querySelector<HTMLInputElement>('input[aria-label="小时"]')!;
    const minuteInput = document.querySelector<HTMLInputElement>('input[aria-label="分钟"]')!;
    expect(hourInput.value).toBe('05');
    expect(minuteInput.value).toBe('18');

    // 直接键入两位数字（不 blur 也应被确定按钮正确提交）
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      valueSetter.call(hourInput, '18');
      hourInput.dispatchEvent(new Event('input', { bubbles: true }));
      valueSetter.call(minuteInput, '45');
      minuteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const confirmBtn = document.querySelector<HTMLButtonElement>('.datetime-footer-confirm')!;
    act(() => confirmBtn.click());
    expect(onChange).toHaveBeenCalledWith('2026-12-20T18:45');
    expect(document.querySelector('.datetime-popover')).toBeNull();
  });

  it('supports dual-column hour and minute wheel selection', () => {
    const onChange = vi.fn();
    renderPicker({ value: '2026-12-14T08:00', onChange });

    act(() => container.querySelector<HTMLButtonElement>('.datetime-trigger')!.click());

    const wheelToggle = document.querySelector<HTMLButtonElement>('.datetime-wheel-toggle')!;
    act(() => wheelToggle.click());

    expect(document.querySelector('.datetime-wheel-panel')).not.toBeNull();
    const hour21 = document.querySelector<HTMLButtonElement>('button[data-hour="21"]')!;
    const minute55 = document.querySelector<HTMLButtonElement>('button[data-minute="55"]')!;
    act(() => {
      hour21.click();
      minute55.click();
    });

    const confirmBtn = document.querySelector<HTMLButtonElement>('.datetime-footer-confirm')!;
    act(() => confirmBtn.click());
    expect(onChange).toHaveBeenCalledWith('2026-12-14T21:55');
  });

  it('clears value via inline trigger button and popover footer button, and respects clearable=false', () => {
    const onChange = vi.fn();
    renderPicker({ value: '2026-12-14T04:19', onChange });

    const inlineClear = container.querySelector<HTMLButtonElement>('.datetime-clear-btn')!;
    act(() => inlineClear.click());
    expect(onChange).toHaveBeenCalledWith('');
    expect(document.querySelector('.datetime-popover')).toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('.datetime-trigger')!.click());
    const footerClear = document.querySelector<HTMLButtonElement>('.datetime-footer-clear')!;
    act(() => footerClear.click());
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith('');

    renderPicker({ value: '2026-12-14T04:19', clearable: false });
    expect(container.querySelector('.datetime-clear-btn')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('.datetime-trigger')!.click());
    expect(document.querySelector('.datetime-footer-clear')).toBeNull();
  });

  it('switches year and month quickly via header dropdown grids and respects min/max & English locale', () => {
    act(() => useAppStore.setState({ language: 'en-US' }));
    const onChange = vi.fn();
    renderPicker({
      value: '2026-12-14T10:00',
      min: '2025-03-01T00:00',
      max: '2028-08-31T23:59',
      onChange
    });

    act(() => container.querySelector<HTMLButtonElement>('.datetime-trigger')!.click());
    expect(document.querySelector('.date-range-month-label')?.textContent).toBe('December 2026');

    const yearBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Select year"]')!;
    act(() => yearBtn.click());
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Previous years"]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Next years"]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[data-year="2029"]')?.disabled).toBe(true);

    const year2028 = document.querySelector<HTMLButtonElement>('button[data-year="2028"]')!;
    act(() => year2028.click());
    // 2028 最大月份为 8 月，自动收敛到 August 2028
    expect(document.querySelector('.date-range-month-label')?.textContent).toBe('August 2028');

    const monthBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Select month"]')!;
    act(() => monthBtn.click());
    expect(document.querySelector<HTMLButtonElement>('button[data-month="9"]')?.disabled).toBe(true);
    act(() => document.querySelector<HTMLButtonElement>('button[data-month="6"]')!.click());
    expect(document.querySelector('.date-range-month-label')?.textContent).toBe('June 2028');

    // 再切到 2025（min 为 2025-03-01）校验下限月份禁用
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Select year"]')!.click());
    act(() => document.querySelector<HTMLButtonElement>('button[data-year="2025"]')!.click());
    act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Select month"]')!.click());
    expect(document.querySelector<HTMLButtonElement>('button[data-month="2"]')?.disabled).toBe(true);
    act(() => document.querySelector<HTMLButtonElement>('button[data-month="6"]')!.click());

    act(() => document.querySelector<HTMLButtonElement>('button[data-date="2025-06-15"]')!.click());
    act(() => document.querySelector<HTMLButtonElement>('.datetime-footer-confirm')!.click());
    expect(onChange).toHaveBeenCalledWith('2025-06-15T10:00');
  });

  it('upgrades DateRangePicker header with clickable year and month grids honoring minDate/maxDate', () => {
    const onChange = vi.fn();
    act(() => {
      root.render(
        <DateRangePicker
          value={{ start: '2026-12-08', end: '2026-12-14' }}
          onChange={onChange}
          minDate="2024-05-01"
          maxDate="2026-12-14"
        />
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('.date-range-trigger')!.click());

    const yearTrigger = document.querySelector<HTMLButtonElement>('button[aria-label="选择年份"]')!;
    act(() => yearTrigger.click());
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="上一组年份"]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[data-year="2027"]')?.disabled).toBe(true);
    act(() => document.querySelector<HTMLButtonElement>('button[data-year="2025"]')!.click());
    expect(document.querySelector('.date-range-month-label')?.textContent).toBe('2025年 12月');

    const monthTrigger = document.querySelector<HTMLButtonElement>('button[aria-label="选择月份"]')!;
    act(() => monthTrigger.click());
    act(() => document.querySelector<HTMLButtonElement>('button[data-month="3"]')!.click());
    expect(document.querySelector('.date-range-month-label')?.textContent).toBe('2025年 3月');
    expect(document.querySelector('button[data-date="2025-03-15"]')).not.toBeNull();
  });
});
