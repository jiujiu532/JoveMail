import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';

type FloatingDropdownProps<TAnchor extends HTMLElement = HTMLElement> = {
  open: boolean;
  anchorRef: RefObject<TAnchor | null>;
  menuRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  align?: 'start' | 'end';
  className?: string;
  id?: string;
  role?: string;
  labelledBy?: string;
  width?: number;
  matchAnchorWidth?: boolean;
  /** 浮层实际挂载到 document.body 后触发（可用于设置弹窗初始焦点） */
  onPortalMounted?: () => void;
};

type DropdownPlacement = 'bottom' | 'top';

type FloatingPosition = {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  align: 'start' | 'end';
  placement: DropdownPlacement;
};

const VIEWPORT_PADDING = 12;
const ANCHOR_GAP = 6;
const MIN_LEFT_CLEARANCE = 24;
const FALLBACK_MENU_HEIGHT = 240;
const MIN_MENU_HEIGHT = 120;

// 查找主工作区左边界，防止向右对齐的菜单向左探出压在侧栏上
function findContentLeftBoundary(anchor: HTMLElement): number | null {
  const boundary = anchor.closest<HTMLElement>('main, .main-inset, .app-inset, [data-floating-boundary]');
  if (!boundary) return null;
  const rect = boundary.getBoundingClientRect();
  return rect.width > 0 ? rect.left : null;
}

export function FloatingDropdown<TAnchor extends HTMLElement = HTMLElement>({
  open,
  anchorRef,
  menuRef,
  children,
  align = 'end',
  className,
  id,
  role,
  labelledBy,
  width,
  matchAnchorWidth = false,
  onPortalMounted
}: FloatingDropdownProps<TAnchor>) {
  const [position, setPosition] = useState<FloatingPosition | null>(null);

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;

    const rect = anchor.getBoundingClientRect();
    const menuEl = menuRef.current;
    const menuRect = menuEl?.getBoundingClientRect();

    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const maxWidth = Math.max(160, viewportWidth - VIEWPORT_PADDING * 2);
    const desiredWidth = width ?? (matchAnchorWidth ? rect.width : 204);
    const measuredWidth = menuRect && menuRect.width > 0 ? menuRect.width : desiredWidth;
    const targetWidth = width !== undefined || matchAnchorWidth ? desiredWidth : measuredWidth;
    const menuWidth = Math.min(Math.max(120, targetWidth), maxWidth);

    // 水平智能对齐与翻转
    const contentLeftBoundary = findContentLeftBoundary(anchor);
    const safeLeftEdge = Math.max(
      MIN_LEFT_CLEARANCE,
      contentLeftBoundary !== null && contentLeftBoundary > VIEWPORT_PADDING
        ? contentLeftBoundary + 8
        : VIEWPORT_PADDING
    );
    const spaceRightFromStart = viewportWidth - rect.left - VIEWPORT_PADDING;
    const spaceLeftFromEnd = rect.right - VIEWPORT_PADDING;

    let resolvedAlign: 'start' | 'end' = align;
    if (align === 'end') {
      const endLeft = rect.right - menuWidth;
      const overflowsLeft = endLeft < VIEWPORT_PADDING || endLeft < safeLeftEdge;
      if (overflowsLeft && (spaceRightFromStart >= menuWidth || spaceRightFromStart > rect.right - safeLeftEdge)) {
        resolvedAlign = 'start';
      }
    } else {
      const startRight = rect.left + menuWidth;
      const overflowsRight = startRight > viewportWidth - VIEWPORT_PADDING;
      if (overflowsRight && (spaceLeftFromEnd >= menuWidth || spaceLeftFromEnd > spaceRightFromStart)) {
        resolvedAlign = 'end';
      }
    }

    const rawLeft = resolvedAlign === 'end' ? rect.right - menuWidth : rect.left;
    const maxLeft = Math.max(VIEWPORT_PADDING, viewportWidth - VIEWPORT_PADDING - menuWidth);
    const left = Math.round(Math.min(Math.max(VIEWPORT_PADDING, rawLeft), maxLeft));

    // 垂直智能翻转与视口限高（取 scrollHeight 与 rect.height 的较大值，防止首次 maxHeight 截断后误判无需向上翻转）
    const naturalHeight = menuEl ? Math.max(menuEl.scrollHeight, menuRect?.height ?? 0) : FALLBACK_MENU_HEIGHT;
    const measuredHeight = naturalHeight > 0 ? naturalHeight : FALLBACK_MENU_HEIGHT;
    const spaceBelow = Math.max(0, viewportHeight - rect.bottom - ANCHOR_GAP - VIEWPORT_PADDING);
    const spaceAbove = Math.max(0, rect.top - ANCHOR_GAP - VIEWPORT_PADDING);
    const overflowsBottom = rect.bottom + ANCHOR_GAP + measuredHeight > viewportHeight - VIEWPORT_PADDING;

    let placement: DropdownPlacement = 'bottom';
    let maxHeight = Math.max(MIN_MENU_HEIGHT, Math.floor(spaceBelow));
    let top: number;

    if (overflowsBottom && spaceAbove > spaceBelow) {
      placement = 'top';
      maxHeight = Math.max(MIN_MENU_HEIGHT, Math.floor(spaceAbove));
      const renderedHeight = Math.min(measuredHeight, maxHeight);
      top = Math.max(VIEWPORT_PADDING, rect.top - ANCHOR_GAP - renderedHeight);
    } else {
      const renderedHeight = Math.min(measuredHeight, maxHeight);
      const maxTop = Math.max(VIEWPORT_PADDING, viewportHeight - VIEWPORT_PADDING - renderedHeight);
      top = Math.min(rect.bottom + ANCHOR_GAP, maxTop);
    }

    const next: FloatingPosition = {
      top: Math.round(top),
      left,
      width: Math.round(menuWidth),
      maxHeight,
      align: resolvedAlign,
      placement
    };

    setPosition((prev) => (
      prev &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.width === next.width &&
      prev.maxHeight === next.maxHeight &&
      prev.align === next.align &&
      prev.placement === next.placement
        ? prev
        : next
    ));
  }, [align, anchorRef, matchAnchorWidth, menuRef, width]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return undefined;
    }

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  // 浮层挂载后基于实际渲染尺寸进行一次精调，并监听内容尺寸变化
  const mounted = position !== null;
  useLayoutEffect(() => {
    if (!open || !mounted) return undefined;
    const menuEl = menuRef.current;
    if (!menuEl) return undefined;

    updatePosition();

    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      updatePosition();
    });
    observer.observe(menuEl);
    return () => observer.disconnect();
  }, [open, mounted, menuRef, updatePosition]);

  // 浮层实际挂载后触发一次初始聚焦回调（仅在首次从关闭 -> 挂载时执行，避免重定位反复抢焦点）
  const onPortalMountedRef = useRef(onPortalMounted);
  onPortalMountedRef.current = onPortalMounted;
  useEffect(() => {
    if (!open || !mounted) return;
    onPortalMountedRef.current?.();
  }, [mounted, open]);

  if (!open || typeof document === 'undefined' || !position) return null;

  const style: CSSProperties = {
    position: 'fixed',
    top: position.top,
    left: position.left,
    width: position.width,
    maxHeight: position.maxHeight,
    zIndex: 1000
  };

  return createPortal(
    <div
      ref={menuRef}
      className={className}
      id={id}
      role={role}
      aria-labelledby={labelledBy}
      data-floating="true"
      data-align={position.align}
      data-placement={position.placement}
      style={style}
    >
      {children}
    </div>,
    document.body
  );
}
