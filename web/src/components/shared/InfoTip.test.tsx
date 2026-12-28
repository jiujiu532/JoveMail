import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogShell } from './DialogShell';
import { InfoTip } from './InfoTip';

let baseClock = new Date('2026-12-14T12:00:00Z').getTime();

describe('InfoTip', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    baseClock += 10_000;
    vi.setSystemTime(baseClock);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('renders a Lucide CircleHelp icon and opens after hover intent, then follows warmly', () => {
    act(() => {
      root.render(
        <div>
          <InfoTip text="First hint" label="First" />
          <InfoTip text="Second hint" label="Second" />
        </div>
      );
    });

    const [first, second] = Array.from(container.querySelectorAll<HTMLElement>('.info-tip-trigger'));
    expect(first.querySelector('svg.lucide-circle-help')).not.toBeNull();

    // 冷悬停：80ms 意图确认前不闪烁
    act(() => {
      first.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(85);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('First hint');

    // 离开后 90ms 过渡关闭，但 500ms 内仍处于预热窗口
    act(() => {
      first.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(100);
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // 预热窗口内悬停第二个 InfoTip，0ms 即时跟随打开
    act(() => {
      second.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Second hint');
  });

  it('opens immediately on click pin and closes on Escape', () => {
    act(() => {
      root.render(<InfoTip text="Pinned details" wide />);
    });

    const trigger = container.querySelector<HTMLElement>('.info-tip-trigger')!;
    act(() => trigger.click());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Pinned details');
    expect(trigger.classList.contains('info-tip-pinned')).toBe(true);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('does not auto-open tooltip when focused programmatically or placed first in DialogShell', () => {
    act(() => {
      root.render(
        <DialogShell open onClose={vi.fn()} ariaLabel="Test dialog">
          <div className="modal-header">
            <h2>
              添加连接 <InfoTip text="不应该自动弹出的说明" />
            </h2>
            <button type="button" className="modal-close-btn">关闭</button>
          </div>
          <input type="text" aria-label="连接名" />
        </DialogShell>
      );
    });

    // 模拟真实浏览器尺寸以便 DialogShell 识别可聚焦元素
    document.querySelectorAll<HTMLElement>('.info-tip-trigger, .modal-close-btn, input').forEach((el) => {
      el.getClientRects = () => [{ width: 20, height: 20 } as DOMRect] as unknown as DOMRectList;
    });

    act(() => {
      vi.advanceTimersByTime(10);
    });

    const tip = document.querySelector<HTMLElement>('.info-tip-trigger')!;
    expect(document.activeElement).not.toBe(tip);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // 即使程序式调用 focus()（非键盘 :focus-visible），也不得在无悬停时自动弹出 Tooltip
    const origMatches = tip.matches.bind(tip);
    tip.matches = (selector: string) => (selector === ':focus-visible' ? false : origMatches(selector));
    act(() => {
      tip.focus();
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // 真正键盘 :focus-visible 聚焦时仍可无障碍打开
    tip.matches = (selector: string) => (selector === ':focus-visible' ? true : origMatches(selector));
    act(() => {
      tip.blur();
      tip.focus();
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('不应该自动弹出的说明');
  });
});
