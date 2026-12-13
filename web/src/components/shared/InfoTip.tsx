import { useEffect, useId, useLayoutEffect, useRef, useState, useCallback, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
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

export function InfoTip({ text, label, wide = false }: InfoTipProps) {
  const copy = useText();
  const [visible, setVisible] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<InfoTipPosition>({});
  const [placement, setPlacement] = useState<InfoTipPlacement>('top');
  const iconRef = useRef<HTMLSpanElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const hoverRef = useRef(false);
  const tooltipId = useId();
  const accessibleLabel = label || text.split('\n')[0] || copy.common.help;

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
    if (!pinned) return;
    const dismiss = (event: MouseEvent) => {
      const target = event.target as Node;
      if (iconRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      setPinned(false);
      if (!hoverRef.current) setVisible(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinned(false);
        setVisible(false);
      }
    };
    document.addEventListener('mousedown', dismiss);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', dismiss);
      document.removeEventListener('keydown', key);
    };
  }, [pinned]);

  const togglePinned = useCallback(() => {
    setPinned((current) => {
      const next = !current;
      setVisible(next || hoverRef.current);
      return next;
    });
  }, []);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    togglePinned();
  }, [togglePinned]);

  const show = pinned || visible;
  const active = pinned || hoverRef.current;

  return (
    <span
      ref={iconRef}
      className={`info-tip info-tip-trigger ${active ? 'info-tip-active' : ''}`}
      onMouseEnter={() => { hoverRef.current = true; setVisible(true); }}
      onMouseLeave={() => { hoverRef.current = false; if (!pinned) setVisible(false); }}
      onClick={(event) => { event.stopPropagation(); togglePinned(); }}
      onKeyDown={handleKeyDown}
      role="button"
      tabIndex={0}
      aria-label={accessibleLabel}
      aria-describedby={show ? tooltipId : undefined}
      aria-expanded={show}
    >
      <svg
        className="info-tip-glyph"
        width="11"
        height="11"
        viewBox="0 0 12 12"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M4.2 4.35a1.85 1.85 0 0 1 3.58.62c0 1.25-1.78 1.53-1.78 2.63"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="6" cy="9.65" r="0.8" fill="currentColor" />
      </svg>
      {show && createPortal(
        <div
          ref={popupRef}
          id={tooltipId}
          role="tooltip"
          className={`info-tip-popup info-tip-surface ${wide ? 'info-tip-popup-wide' : ''} ${pinned ? 'info-tip-popup-pinned' : ''}`}
          data-placement={placement}
          style={pos}
        >
          {text}
        </div>,
        document.body
      )}
    </span>
  );
}
