import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SegmentedTabs, type SegmentedTabItem } from './SegmentedTabs';

type TabValue = 'overview' | 'rules' | 'logs';

const ITEMS: Array<SegmentedTabItem<TabValue>> = [
  { value: 'overview', label: 'Overview' },
  { value: 'rules', label: 'Rules' },
  { value: 'logs', label: 'Logs' }
];

const TAB_LAYOUT: Record<TabValue, { left: number; top: number; width: number; height: number }> = {
  overview: { left: 4, top: 4, width: 88, height: 32 },
  rules: { left: 96, top: 4, width: 72, height: 32 },
  logs: { left: 172, top: 4, width: 68, height: 32 }
};

describe('SegmentedTabs', () => {
  let container: HTMLDivElement;
  let root: Root;

  const originalOffsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetLeft');
  const originalOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');
  const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');

  function mockTabMetrics() {
    const readMetric = (el: HTMLElement, key: 'left' | 'top' | 'width' | 'height') => {
      const value = el.getAttribute('data-segmented-tab-value') as TabValue | null;
      return value && value in TAB_LAYOUT ? TAB_LAYOUT[value][key] : 0;
    };

    Object.defineProperty(HTMLElement.prototype, 'offsetLeft', {
      configurable: true,
      get() {
        return readMetric(this as HTMLElement, 'left');
      }
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
      configurable: true,
      get() {
        return readMetric(this as HTMLElement, 'top');
      }
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        return readMetric(this as HTMLElement, 'width');
      }
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        return readMetric(this as HTMLElement, 'height');
      }
    });
  }

  function restoreTabMetrics() {
    if (originalOffsetLeft) Object.defineProperty(HTMLElement.prototype, 'offsetLeft', originalOffsetLeft);
    if (originalOffsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', originalOffsetTop);
    if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
    if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    mockTabMetrics();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    restoreTabMetrics();
    vi.useRealTimers();
  });

  it('does not trigger hopping class on initial mount, then hops for 260ms on value switch', () => {
    const onValueChange = vi.fn();

    act(() => {
      root.render(
        <SegmentedTabs<TabValue>
          value="overview"
          items={ITEMS}
          onValueChange={onValueChange}
          ariaLabel="Section tabs"
        />
      );
    });

    const slider = container.querySelector<HTMLElement>('.segmented-tabs-slider')!;
    expect(slider).not.toBeNull();
    expect(slider.classList.contains('segmented-tabs-slider-hopping')).toBe(false);
    expect(slider.getAttribute('data-animated')).toBeNull();
    expect(slider.style.transform).toBe('translate3d(4px, 0, 0)');

    // 仅重渲染但 value 不变时，不应误触发 hopping
    act(() => {
      root.render(
        <SegmentedTabs<TabValue>
          value="overview"
          items={ITEMS}
          onValueChange={onValueChange}
          ariaLabel="Section tabs"
          className="extra-class"
        />
      );
    });
    expect(slider.classList.contains('segmented-tabs-slider-hopping')).toBe(false);

    // 切换 value 后附加换档微弹类名并更新滑块位置
    act(() => {
      root.render(
        <SegmentedTabs<TabValue>
          value="rules"
          items={ITEMS}
          onValueChange={onValueChange}
          ariaLabel="Section tabs"
        />
      );
    });

    expect(slider.classList.contains('segmented-tabs-slider-hopping')).toBe(true);
    expect(slider.getAttribute('data-animated')).toBe('true');
    expect(slider.style.transform).toBe('translate3d(96px, 0, 0)');
    expect(slider.style.width).toBe('72px');

    // 260ms 动画窗口结束后自动清除 hopping 类
    act(() => {
      vi.advanceTimersByTime(260);
    });
    expect(slider.classList.contains('segmented-tabs-slider-hopping')).toBe(false);
  });

  it('clears hopping class immediately on animationend and supports keyboard switching', () => {
    const onValueChange = vi.fn();

    act(() => {
      root.render(
        <SegmentedTabs<TabValue>
          value="overview"
          items={ITEMS}
          onValueChange={onValueChange}
          ariaLabel="Section tabs"
        />
      );
    });

    act(() => {
      root.render(
        <SegmentedTabs<TabValue>
          value="logs"
          items={ITEMS}
          onValueChange={onValueChange}
          ariaLabel="Section tabs"
        />
      );
    });

    const slider = container.querySelector<HTMLElement>('.segmented-tabs-slider')!;
    expect(slider.classList.contains('segmented-tabs-slider-hopping')).toBe(true);

    // jsdom 缺少 AnimationEvent 时 React 会回退绑定 webkitAnimationEnd，按环境派发对应动画结束事件
    const animEndEventName = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
    act(() => {
      slider.dispatchEvent(new Event(animEndEventName, { bubbles: true }));
    });
    expect(slider.classList.contains('segmented-tabs-slider-hopping')).toBe(false);

    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    act(() => {
      tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(onValueChange).toHaveBeenCalledWith('overview', expect.any(HTMLButtonElement));
  });
});
