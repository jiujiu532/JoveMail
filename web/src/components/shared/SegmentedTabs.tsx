import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from 'react';
import { cn } from '../../lib/utils';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type SliderMetrics = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type SegmentedTabItem<T extends string> = {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
};

export type SegmentedTabsProps<T extends string> = {
  value: T;
  items: Array<SegmentedTabItem<T>>;
  onValueChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
  size?: 'sm' | 'md';
};

/** 物理弹簧滑轨分段切换，测量激活项位置并驱动底层滑块平滑弹跳滑行 */
export function SegmentedTabs<T extends string>({
  value,
  items,
  onValueChange,
  ariaLabel,
  className,
  size = 'md'
}: SegmentedTabsProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hasMeasuredRef = useRef(false);
  const [slider, setSlider] = useState<SliderMetrics | null>(null);
  const [sliderAnimated, setSliderAnimated] = useState(false);

  const enabledItems = items.filter((item) => !item.disabled);

  const measureSlider = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const activeTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    // jsdom 或隐藏容器下无有效布局尺寸时，降级为纯 CSS 激活态
    if (!activeTab || activeTab.offsetWidth <= 0) {
      setSlider(null);
      return;
    }

    const next: SliderMetrics = {
      left: activeTab.offsetLeft,
      top: activeTab.offsetTop,
      width: activeTab.offsetWidth,
      height: activeTab.offsetHeight
    };

    setSlider((prev) => {
      if (
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.height === next.height
      ) {
        return prev;
      }
      return next;
    });

    if (hasMeasuredRef.current) {
      setSliderAnimated(true);
    } else {
      hasMeasuredRef.current = true;
    }
  }, []);

  useIsomorphicLayoutEffect(() => {
    measureSlider();
  }, [value, items, size, measureSlider]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return undefined;

    const observer = new ResizeObserver(() => {
      measureSlider();
    });
    observer.observe(container);

    const activeTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    if (activeTab) {
      observer.observe(activeTab);
    }

    return () => {
      observer.disconnect();
    };
  }, [value, items, size, measureSlider]);

  const focusTab = useCallback((nextValue: T) => {
    window.requestAnimationFrame(() => {
      const selector = `[data-segmented-tab-value="${cssEscape(nextValue)}"]`;
      const target =
        containerRef.current?.querySelector<HTMLButtonElement>(selector) ??
        document.querySelector<HTMLButtonElement>(selector);
      target?.focus();
    });
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (enabledItems.length === 0) return;
    const currentIndex = Math.max(0, enabledItems.findIndex((item) => item.value === value));
    let nextItem: SegmentedTabItem<T> | undefined;

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextItem = enabledItems[(currentIndex + 1) % enabledItems.length];
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextItem = enabledItems[(currentIndex - 1 + enabledItems.length) % enabledItems.length];
    } else if (event.key === 'Home') {
      nextItem = enabledItems[0];
    } else if (event.key === 'End') {
      nextItem = enabledItems[enabledItems.length - 1];
    }

    if (!nextItem) return;
    event.preventDefault();
    onValueChange(nextItem.value);
    focusTab(nextItem.value);
  };

  return (
    <div
      ref={containerRef}
      className={cn('segmented-tabs', `segmented-tabs-${size}`, className)}
      role="tablist"
      aria-label={ariaLabel}
      data-slider-ready={slider ? 'true' : undefined}
      onKeyDown={handleKeyDown}
    >
      {slider ? (
        <span
          className="segmented-tabs-slider"
          aria-hidden="true"
          data-animated={sliderAnimated ? 'true' : undefined}
          style={{
            top: `${slider.top}px`,
            width: `${slider.width}px`,
            height: `${slider.height}px`,
            transform: `translate3d(${slider.left}px, 0, 0)`
          }}
        />
      ) : null}
      {items.map((item) => {
        const active = item.value === value;
        return (
          <button
            key={item.value}
            className="segmented-tab"
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            disabled={item.disabled}
            data-segmented-tab-value={item.value}
            onClick={() => onValueChange(item.value)}
          >
            {item.icon ? <span className="segmented-tab-icon">{item.icon}</span> : null}
            <span className="segmented-tab-label">{item.label}</span>
            {item.badge ? <span className="segmented-tab-badge">{item.badge}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function cssEscape(value: string) {
  if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}
