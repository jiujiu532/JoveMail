import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  computeTourPopoverLayout,
  expandSpotlightRect,
  type TourPopoverLayout,
  type TourPreferredPlacement,
  type TourRect
} from '../../lib/tourPosition';
import '../../styles/tour-spotlight.css';

export type TourSpotlightProps = {
  open: boolean;
  /** 按优先级依次查找的目标选择器，首个可见且尺寸有效的元素作为锚点 */
  selectors: string[];
  /** 步骤唯一键，变化时重置平滑滑行状态 */
  stepKey: string;
  preferredPlacement?: TourPreferredPlacement;
  spotlightPadding?: number;
  /** 切步后目标不在视口内时是否自动滚入视口（OnboardingGuide 已有专用 watchGuideTarget，可设为 false） */
  autoScrollTarget?: boolean;
  onEscape?: () => void;
  wrapperClassName?: string;
  panelClassName?: string;
  ariaLive?: 'polite' | 'off';
  ariaModal?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  children: ReactNode;
};

function findVisibleTarget(selectors: string[]): HTMLElement | null {
  for (const selector of selectors) {
    if (!selector) continue;
    let element: HTMLElement | null;
    try {
      element = document.querySelector<HTMLElement>(selector);
    } catch {
      continue;
    }
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
    return element;
  }
  return null;
}

export function TourSpotlight({
  open,
  selectors,
  stepKey,
  preferredPlacement = 'auto',
  spotlightPadding = 8,
  autoScrollTarget = true,
  onEscape,
  wrapperClassName,
  panelClassName,
  ariaLive = 'polite',
  ariaModal,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  children
}: TourSpotlightProps) {
  const panelRef = useRef<HTMLElement | null>(null);
  const scrolledStepRef = useRef<string>('');
  const scrollTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const [layout, setLayout] = useState<TourPopoverLayout>(() =>
    computeTourPopoverLayout(
      null,
      { width: 380, height: 220 },
      { width: typeof window !== 'undefined' ? window.innerWidth : 1280, height: typeof window !== 'undefined' ? window.innerHeight : 800 },
      preferredPlacement
    )
  );
  const [isScrolling, setIsScrolling] = useState(false);

  const selectorList = selectors.join('||');

  const measure = useCallback(() => {
    const activeSelectors = selectorList ? selectorList.split('||') : [];
    const viewport = {
      width: window.innerWidth || 1280,
      height: window.innerHeight || 800
    };
    const panelEl = panelRef.current;
    const panelBounds = panelEl?.getBoundingClientRect();
    const panelSize = {
      width: panelBounds && panelBounds.width > 10 ? panelBounds.width : Math.min(392, viewport.width - 28),
      height: panelBounds && panelBounds.height > 10 ? panelBounds.height : 220
    };

    const targetEl = findVisibleTarget(activeSelectors);
    if (!targetEl) {
      setTargetRect(null);
      setLayout(computeTourPopoverLayout(null, panelSize, viewport, preferredPlacement));
      return;
    }

    const rawRect = targetEl.getBoundingClientRect();
    if (
      autoScrollTarget &&
      scrolledStepRef.current !== stepKey &&
      (rawRect.top < 64 || rawRect.bottom > viewport.height - 64)
    ) {
      scrolledStepRef.current = stepKey;
      targetEl.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'smooth' });
    }

    const nextRect: TourRect = {
      top: rawRect.top,
      left: rawRect.left,
      width: rawRect.width,
      height: rawRect.height
    };
    setTargetRect(nextRect);
    setLayout(computeTourPopoverLayout(nextRect, panelSize, viewport, preferredPlacement));
  }, [autoScrollTarget, preferredPlacement, selectorList, stepKey]);

  const scheduleMeasure = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      measure();
    });
  }, [measure]);

  useLayoutEffect(() => {
    if (!open) return;
    measure();

    const activeSelectors = selectorList ? selectorList.split('||') : [];

    const handleScroll = () => {
      setIsScrolling(true);
      if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = window.setTimeout(() => {
        scrollTimerRef.current = null;
        setIsScrolling(false);
      }, 120);
      scheduleMeasure();
    };

    const handleResize = () => scheduleMeasure();

    window.addEventListener('resize', handleResize);
    document.addEventListener('scroll', handleScroll, { capture: true, passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleMeasure());
      if (panelRef.current) resizeObserver.observe(panelRef.current);
      const targetEl = findVisibleTarget(activeSelectors);
      if (targetEl) resizeObserver.observe(targetEl);
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(() => scheduleMeasure());
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'data-nav-page', 'data-onboarding-target']
      });
    }

    // 切页与懒加载组件完成布局后补测两次，保证精准落地
    const t1 = window.setTimeout(measure, 90);
    const t2 = window.setTimeout(measure, 280);

    return () => {
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('scroll', handleScroll, true);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [measure, open, scheduleMeasure, selectorList, stepKey]);

  useEffect(() => {
    if (!open || !onEscape) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscape();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onEscape, open]);

  if (!open) return null;

  const viewport = {
    width: typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight || 800 : 800
  };
  const spotlight = targetRect ? expandSpotlightRect(targetRect, spotlightPadding, viewport) : null;

  const popoverStyle = {
    top: `${layout.top}px`,
    left: `${layout.left}px`,
    '--tour-arrow-offset': `${layout.arrowOffset}px`
  } as CSSProperties;

  return (
    <div
      className={['tour-spotlight-layer', wrapperClassName].filter(Boolean).join(' ')}
      data-scrolling={isScrolling ? 'true' : 'false'}
      data-anchored={spotlight ? 'true' : 'false'}
      aria-live={ariaLive}
    >
      {spotlight ? (
        <div
          className="tour-spotlight-ring"
          aria-hidden="true"
          style={{
            top: `${spotlight.top}px`,
            left: `${spotlight.left}px`,
            width: `${spotlight.width}px`,
            height: `${spotlight.height}px`
          }}
        />
      ) : (
        <div className="tour-spotlight-backdrop" aria-hidden="true" />
      )}
      <section
        ref={panelRef}
        className={['tour-popover', panelClassName].filter(Boolean).join(' ')}
        style={popoverStyle}
        data-placement={layout.placement}
        role="dialog"
        aria-modal={ariaModal}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
      >
        <span className="tour-popover-arrow" aria-hidden="true" />
        {children}
      </section>
    </div>
  );
}
