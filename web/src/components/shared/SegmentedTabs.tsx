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
  title?: string;
};

export type SegmentedTabsProps<T extends string> = {
  value: T;
  items: Array<SegmentedTabItem<T>>;
  onValueChange: (value: T, origin?: HTMLButtonElement) => void;
  ariaLabel: string;
  className?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  /** surface: 工具栏/视图切换（暖白滑块）；solid: 内容/表单内功能属性选择（深暖炭滑块） */
  variant?: 'surface' | 'solid';
  fullWidth?: boolean;
  disabled?: boolean;
  busy?: boolean;
};

/** 物理弹簧滑轨分段切换，测量激活项位置并驱动底层滑块平滑弹跳滑行 */
export function SegmentedTabs<T extends string>({
  value,
  items,
  onValueChange,
  ariaLabel,
  className,
  size = 'md',
  variant = 'surface',
  fullWidth = false,
  disabled = false,
  busy = false
}: SegmentedTabsProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hasMeasuredRef = useRef(false);
  const prevValueRef = useRef(value);
  const hopTimerRef = useRef<number | null>(null);
  const [slider, setSlider] = useState<SliderMetrics | null>(null);
  const [sliderAnimated, setSliderAnimated] = useState(false);
  const [sliderHopping, setSliderHopping] = useState(false);

  const enabledItems = disabled ? [] : items.filter((item) => !item.disabled);

  const clearHopTimer = useCallback(() => {
    if (hopTimerRef.current !== null) {
      window.clearTimeout(hopTimerRef.current);
      hopTimerRef.current = null;
    }
  }, []);

  const measureSlider = useCallback((): boolean => {
    const container = containerRef.current;
    if (!container) return false;

    const activeTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    // jsdom 或隐藏容器下无有效布局尺寸时，降级为纯 CSS 激活态
    if (!activeTab || activeTab.offsetWidth <= 0) {
      setSlider(null);
      return false;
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
    return true;
  }, []);

  useIsomorphicLayoutEffect(() => {
    const valueChanged = prevValueRef.current !== value;
    prevValueRef.current = value;
    const wasMeasured = hasMeasuredRef.current;
    const measured = measureSlider();

    // 仅在已完成首帧测量且 value 实际切换时叠加换档果冻微弹，260ms 后自动清除
    if (valueChanged && wasMeasured && measured) {
      clearHopTimer();
      setSliderHopping(true);
      hopTimerRef.current = window.setTimeout(() => {
        setSliderHopping(false);
        hopTimerRef.current = null;
      }, 260);
    }
  }, [value, items, size, variant, fullWidth, measureSlider, clearHopTimer]);

  useEffect(() => () => clearHopTimer(), [clearHopTimer]);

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
  }, [value, items, size, variant, fullWidth, measureSlider]);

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
    if (disabled || enabledItems.length === 0) return;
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
    const targetBtn = containerRef.current?.querySelector<HTMLButtonElement>(
      `[data-segmented-tab-value="${cssEscape(nextItem.value)}"]`
    ) ?? undefined;
    onValueChange(nextItem.value, targetBtn);
    focusTab(nextItem.value);
  };

  return (
    <div
      ref={containerRef}
      className={cn(
        'segmented-tabs',
        `segmented-tabs-${size}`,
        `segmented-tabs-${variant}`,
        fullWidth && 'segmented-tabs-full',
        disabled && 'is-disabled',
        className
      )}
      role="tablist"
      aria-label={ariaLabel}
      aria-busy={busy ? 'true' : undefined}
      data-slider-ready={slider ? 'true' : undefined}
      data-variant={variant}
      onKeyDown={handleKeyDown}
    >
      {items.map((item) => {
        const active = item.value === value;
        const itemDisabled = disabled || Boolean(item.disabled);
        return (
          <button
            key={item.value}
            className="segmented-tab"
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            disabled={itemDisabled}
            title={item.title}
            data-segmented-tab-value={item.value}
            onClick={(event) => {
              if (itemDisabled) return;
              onValueChange(item.value, event.currentTarget);
            }}
          >
            {item.icon ? <span className="segmented-tab-icon">{item.icon}</span> : null}
            <span className="segmented-tab-label">{item.label}</span>
            {item.badge ? <span className="segmented-tab-badge">{item.badge}</span> : null}
          </button>
        );
      })}
      {/* 滑轨置后确保按钮始终保持连续 nth-child 索引，同时以 z-index: 0 处于文字下方 */}
      {slider ? (
        <span
          className={cn('segmented-tabs-slider', sliderHopping && 'segmented-tabs-slider-hopping')}
          aria-hidden="true"
          data-animated={sliderAnimated ? 'true' : undefined}
          onAnimationEnd={() => {
            clearHopTimer();
            setSliderHopping(false);
          }}
          style={{
            top: `${slider.top}px`,
            width: `${slider.width}px`,
            height: `${slider.height}px`,
            transform: `translate3d(${slider.left}px, 0, 0)`
          }}
        />
      ) : null}
    </div>
  );
}

function cssEscape(value: string) {
  if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}
