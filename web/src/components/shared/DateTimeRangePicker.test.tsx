import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimeRangeIsoValue } from '../../lib/timeRange';
import { useAppStore } from '../../store';
import { DateTimeRangePicker } from './DateTimeRangePicker';

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('DateTimeRangePicker (T05.2 second-precision local time range & DST)', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('displays local timezone, manages initial focus & Esc focus return, keeps draft decoupled until confirm, and converts last second to exclusive end + 1s', () => {
    const onChange = vi.fn();
    const fixedNow = () => new Date('2026-05-14T04:00:00.000Z'); // 12:00:00 Asia/Shanghai

    function Harness() {
      const [range, setRange] = useState<TimeRangeIsoValue | null>(null);
      return (
        <DateTimeRangePicker
          value={range}
          onChange={(next) => {
            onChange(next);
            setRange(next);
          }}
          timeZone="Asia/Shanghai"
          now={fixedNow}
        />
      );
    }

    act(() => root.render(<Harness />));

    const trigger = container.querySelector<HTMLButtonElement>('[data-time-range-trigger="true"]')!;
    expect(trigger.textContent).toContain('全部时间');
    expect(trigger.textContent).toContain('UTC+08:00');

    // 打开弹层：初始焦点落到起始输入框
    act(() => trigger.click());
    const startInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-start-input"]')!;
    const endInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-end-input"]')!;
    expect(startInput).not.toBeNull();
    expect(document.activeElement).toBe(startInput);
    expect(document.body.querySelector('[data-testid="dtr-timezone-detail"]')?.textContent).toContain(
      'Asia/Shanghai (UTC+08:00)'
    );

    // 点击「近 7 天」快捷预设仅改草稿，不触发 onChange
    const preset7d = document.body.querySelector<HTMLButtonElement>('[data-preset="7d"]')!;
    act(() => preset7d.click());
    expect(onChange).not.toHaveBeenCalled();
    expect(startInput.value).toBe('2026-05-08 00:00:00');
    expect(endInput.value).toBe('2026-05-14 23:59:59');

    // 按 Esc 关闭弹层，丢弃草稿并将焦点返回触发按钮
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.dtr-popover')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // 重新打开并输入自定义秒级区间 -> 点击确认输出 [start, end + 1s)
    act(() => trigger.click());
    const startInput2 = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-start-input"]')!;
    const endInput2 = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-end-input"]')!;
    act(() => {
      setInputValue(startInput2, '2026-05-01 08:00:00');
      setInputValue(endInput2, '2026-05-01 23:59:59');
    });
    expect(onChange).not.toHaveBeenCalled();

    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="dtr-confirm-btn"]')!;
    expect(confirmBtn.disabled).toBe(false);
    act(() => confirmBtn.click());

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({
      createdFrom: '2026-05-01T00:00:00.000Z',
      createdBefore: '2026-05-01T16:00:00.000Z', // 23:59:59 + 1s
    });
    expect(trigger.textContent).toContain('2026-05-01 08:00:00 — 2026-05-01 23:59:59');
    expect(document.activeElement).toBe(trigger);

    // 点击行内清除恢复「全部时间」且将焦点稳妥返回触发按钮（R2-M4）
    const clearInline = container.querySelector<HTMLButtonElement>('.dtr-clear-btn')!;
    act(() => clearInline.click());
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(trigger.textContent).toContain('全部时间');
    expect(document.activeElement).toBe(trigger);
  });

  it('rejects reversed order, catches DST nonexistent spring-forward time with 1-click fix, and requires explicit offset choice on DST fall-back ambiguous time', () => {
    const onChange = vi.fn();

    act(() =>
      root.render(
        <DateTimeRangePicker
          value={null}
          onChange={onChange}
          timeZone="America/New_York"
          now={() => new Date('2026-03-08T12:00:00.000Z')}
        />
      )
    );

    const trigger = container.querySelector<HTMLButtonElement>('[data-time-range-trigger="true"]')!;
    act(() => trigger.click());

    const startInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-start-input"]')!;
    const endInput = document.body.querySelector<HTMLInputElement>('[data-testid="dtr-end-input"]')!;
    const confirmBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="dtr-confirm-btn"]')!;

    // 1. 非法顺序（起 > 止）禁用确认并报错
    act(() => {
      setInputValue(startInput, '2026-05-10 12:00:01');
      setInputValue(endInput, '2026-05-10 12:00:00');
    });
    expect(confirmBtn().disabled).toBe(true);
    expect(document.body.querySelector('[data-time-range-error="invalid_order"]')).not.toBeNull();

    // 2. 夏令时春跳不存在时刻（2026-03-08 02:30:00 America/New_York）禁用确认并给出修正按钮
    act(() => {
      setInputValue(startInput, '2026-03-08 02:30:00');
      setInputValue(endInput, '2026-03-08 05:00:00');
    });
    expect(confirmBtn().disabled).toBe(true);
    expect(document.body.querySelector('[data-dst-error="start-nonexistent"]')).not.toBeNull();

    const fixBtn = document.body.querySelector<HTMLButtonElement>('[data-dst-fix="start"]')!;
    expect(fixBtn.textContent).toContain('2026-03-08 03:00:00');
    act(() => fixBtn.click());
    expect(startInput.value).toBe('2026-03-08 03:00:00');
    expect(confirmBtn().disabled).toBe(false);

    // 3. 夏令时秋拨歧义时刻（2026-11-01 01:30:00 America/New_York）显式提供两个偏移，选择后方可确认
    act(() => {
      setInputValue(startInput, '2026-11-01 01:30:00');
      setInputValue(endInput, '2026-11-01 03:00:00');
    });
    expect(confirmBtn().disabled).toBe(true);
    expect(document.body.querySelector('[data-dst-ambiguous="start"]')).not.toBeNull();

    const estOffsetBtn = document.body.querySelector<HTMLButtonElement>('[data-dst-offset-start="-300"]')!;
    expect(estOffsetBtn.textContent).toContain('UTC-05:00');
    act(() => estOffsetBtn.click());
    expect(confirmBtn().disabled).toBe(false);

    act(() => confirmBtn().click());
    expect(onChange).toHaveBeenCalledWith({
      createdFrom: '2026-11-01T06:30:00.000Z',
      createdBefore: '2026-11-01T08:00:01.000Z',
    });
  });

  it('switches labels cleanly to English when store language is en-US', () => {
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'en-US' });
    act(() =>
      root.render(
        <DateTimeRangePicker value={null} onChange={vi.fn()} timeZone="UTC" />
      )
    );
    const trigger = container.querySelector<HTMLButtonElement>('[data-time-range-trigger="true"]')!;
    expect(trigger.textContent).toContain('All time');
    expect(trigger.querySelector('.dtr-chevron')).not.toBeNull();
    act(() => trigger.click());
    expect(document.body.querySelector('.dtr-popover')?.textContent).toContain('Browser local time');
    expect(document.body.querySelector('[data-testid="dtr-confirm-btn"]')?.textContent).toBe('Confirm');
  });

  it('R1-L4: automatically closes an open popover when disabled becomes true', () => {
    act(() =>
      root.render(
        <DateTimeRangePicker value={null} onChange={vi.fn()} timeZone="UTC" disabled={false} />
      )
    );
    const trigger = container.querySelector<HTMLButtonElement>('[data-time-range-trigger="true"]')!;
    act(() => trigger.click());
    expect(document.body.querySelector('.dtr-popover')).not.toBeNull();

    act(() =>
      root.render(
        <DateTimeRangePicker value={null} onChange={vi.fn()} timeZone="UTC" disabled={true} />
      )
    );
    expect(document.body.querySelector('.dtr-popover')).toBeNull();
    expect(trigger.disabled).toBe(true);
  });
});
