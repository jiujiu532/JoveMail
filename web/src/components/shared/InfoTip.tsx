import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react';
import { createPortal } from 'react-dom';
import { CircleHelp } from 'lucide-react';
import { useText } from '../../locales';

interface InfoTipProps {
  text: string;
  /** Accessible short name; defaults to first line of text */
  label?: string;
  /** Wider multi-line popup for full usage guides */
  wide?: boolean;
}

type InfoTipPlacement = 'top' | 'bottom';
type InfoTipPosition = CSSProperties & {
  '--info-tip-arrow-x'?: string;
};

const TOOLTIP_GAP = 8;
const VIEWPORT_MARGIN = 12;
const FALLBACK_TOOLTIP_WIDTH = 220;
const FALLBACK_TOOLTIP_HEIGHT = 36;
const FALLBACK_WIDE_TOOLTIP_WIDTH = 360;
const FALLBACK_WIDE_TOOLTIP_HEIGHT = 160;

// 复用 DawnUI 07-19 Intent Tooltip 的“预热组”延迟机制：冷悬停短暂防误触，500ms 内连续扫过即时跟随。
const COLD_INTENT_DELAY_MS = 80;
const WARM_GROUP_WINDOW_MS = 500;
const HOVER_BRIDGE_GRACE_MS = 90;

let lastWarmTimestamp = 0;

export function InfoTip({ text, label, wide = false }: InfoTipProps) {
  const copy = useText();
  const [visible, setVisible] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [pos, setPos] = useState<InfoTipPosition>({});
  const [placement, setPlacement] = useState<InfoTipPlacement>('top');
  const iconRef = useRef<HTMLSpanElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const hoverTriggerRef = useRef(false);
  const hoverPopupRef = useRef(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const tooltipId = useId();
  const accessibleLabel = label || text.split('\n')[0] || copy.common.help;

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const recalc = useCallback(() => {
    if (!iconRef.current) return;
    const rect = iconRef.current.getBoundingClientRect();
    const popupRect = popupRef.current?.getBoundingClientRect();
    const popupWidth = popupRect?.width || (wide ? FALLBACK_WIDE_TOOLTIP_WIDTH : FALLBACK_TOOLTIP_WIDTH);
    const popupHeight = popupRect?.height || (wide ? FALLBACK_WIDE_TOOLTIP_HEIGHT : FALLBACK_TOOLTIP_HEIGHT);
    const idealLeft = rect.left + rect.width / 2;
    const minLeft = VIEWPORT_MARGIN + popupWidth / 2;
    const maxLeft = window.innerWidth - VIEWPORT_MARGIN - popupWidth / 2;
    const left = Math.min(Math.max(idealLeft, minLeft), Math.max(minLeft, maxLeft));
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    const nextPlacement = spaceAbove < popupHeight + TOOLTIP_GAP + VIEWPORT_MARGIN && spaceBelow > spaceAbove
      ? 'bottom'
      : 'top';
    const arrowLimit = Math.max(0, popupWidth / 2 - 14);
    const arrowOffset = Math.min(Math.max(idealLeft - left, -arrowLimit), arrowLimit);

    setPlacement(nextPlacement);
    setPos({
      position: 'fixed',
      left: Math.round(left),
      top: Math.round(nextPlacement === 'bottom' ? rect.bottom + TOOLTIP_GAP : rect.top - TOOLTIP_GAP),
      transform: nextPlacement === 'bottom' ? 'translateX(-50%)' : 'translateX(-50%) translateY(-100%)',
      '--info-tip-arrow-x': `${Math.round(arrowOffset)}px`
    });
  }, [wide]);

  useLayoutEffect(() => {
    if (!visible && !pinned) return;
    recalc();
  }, [visible, pinned, recalc, text, wide]);

  useEffect(() => {
    if (!visible && !pinned) return;
    recalc();
    window.addEventListener('scroll', recalc, { passive: true });
    window.addEventListener('resize', recalc);
    return () => {
      window.removeEventListener('scroll', recalc);
      window.removeEventListener('resize', recalc);
    };
  }, [visible, pinned, recalc]);

  useEffect(() => {
    if (!pinned && !visible) return;
    const dismiss = (event: MouseEvent) => {
      if (!pinned) return;
      const target = event.target as Node;
      if (iconRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      setPinned(false);
      if (!hoverTriggerRef.current && !hoverPopupRef.current) {
        setVisible(false);
        lastWarmTimestamp = Date.now();
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearTimers();
        setPinned(false);
        setVisible(false);
        setHovered(false);
        lastWarmTimestamp = Date.now();
      }
    };
    document.addEventListener('mousedown', dismiss);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', dismiss);
      document.removeEventListener('keydown', key);
    };
  }, [pinned, visible, clearTimers]);

  const scheduleOpen = useCallback((immediate = false) => {
    clearTimers();
    const isWarm = Date.now() - lastWarmTimestamp < WARM_GROUP_WINDOW_MS;
    if (immediate || isWarm) {
      setVisible(true);
      lastWarmTimestamp = Date.now();
      return;
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      if (hoverTriggerRef.current) {
        setVisible(true);
        lastWarmTimestamp = Date.now();
      }
    }, COLD_INTENT_DELAY_MS);
  }, [clearTimers]);

  const scheduleClose = useCallback(() => {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (!hoverTriggerRef.current && !hoverPopupRef.current) {
        setHovered(false);
        setVisible((current) => {
          if (current) lastWarmTimestamp = Date.now();
          return false;
        });
      }
    }, HOVER_BRIDGE_GRACE_MS);
  }, [clearTimers]);

  const togglePinned = useCallback(() => {
    clearTimers();
    setPinned((current) => {
      const next = !current;
      setVisible(next || hoverTriggerRef.current);
      lastWarmTimestamp = Date.now();
      return next;
    });
  }, [clearTimers]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    togglePinned();
  }, [togglePinned]);

  const show = pinned || visible;
  const active = pinned || hovered;

  return (
    <span
      ref={iconRef}
      className={`info-tip info-tip-trigger ${active ? 'info-tip-active' : ''} ${pinned ? 'info-tip-pinned' : ''}`}
      onMouseEnter={() => {
        hoverTriggerRef.current = true;
        setHovered(true);
        scheduleOpen(false);
      }}
      onMouseLeave={() => {
        hoverTriggerRef.current = false;
        if (!pinned) scheduleClose();
      }}
      onFocus={(event) => {
        // 仅在键盘可见聚焦（:focus-visible）时随焦点弹出，避免弹窗自动聚焦或切回标签页恢复焦点时在无悬停状态下误弹 Tooltip。
        try {
          if (!event.currentTarget.matches(':focus-visible')) return;
        } catch {
          return;
        }
        setHovered(true);
        scheduleOpen(true);
      }}
      onBlur={() => {
        if (!pinned && !hoverTriggerRef.current && !hoverPopupRef.current) {
          setHovered(false);
          setVisible(false);
          lastWarmTimestamp = Date.now();
        }
      }}
      onClick={(event) => { event.stopPropagation(); togglePinned(); }}
      onKeyDown={handleKeyDown}
      role="button"
      tabIndex={0}
      aria-label={accessibleLabel}
      aria-describedby={show ? tooltipId : undefined}
      aria-expanded={show}
    >
      <CircleHelp className="info-tip-glyph" strokeWidth={1.75} aria-hidden="true" />
      {show && createPortal(
        <div
          ref={popupRef}
          id={tooltipId}
          role="tooltip"
          className={`info-tip-popup info-tip-surface ${wide ? 'info-tip-popup-wide' : ''} ${pinned ? 'info-tip-popup-pinned' : ''}`}
          data-placement={placement}
          style={pos}
          onMouseEnter={() => {
            hoverPopupRef.current = true;
            if (closeTimerRef.current !== null) {
              window.clearTimeout(closeTimerRef.current);
              closeTimerRef.current = null;
            }
          }}
          onMouseLeave={() => {
            hoverPopupRef.current = false;
            if (!pinned && !hoverTriggerRef.current) scheduleClose();
          }}
        >
          {text}
        </div>,
        document.body
      )}
    </span>
  );
}
