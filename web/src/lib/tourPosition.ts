export type TourRect = {
  top: number;
  left: number;
  width: number;
  height: number;
};

export type TourPlacement = 'right' | 'bottom' | 'top' | 'left' | 'floating';
export type TourPreferredPlacement = 'auto' | 'right' | 'bottom' | 'top' | 'left';

export type TourPopoverLayout = {
  placement: TourPlacement;
  top: number;
  left: number;
  arrowOffset: number;
};

const VIEWPORT_MARGIN = 14;
const GAP = 14;
const ARROW_INSET = 24;

function clamp(value: number, min: number, max: number) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/** 根据目标元素与视口余量自动计算最跟手的气泡方位与箭头偏移 */
export function computeTourPopoverLayout(
  target: TourRect | null,
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  preferred: TourPreferredPlacement = 'auto'
): TourPopoverLayout {
  const safeWidth = Math.min(panel.width || 360, Math.max(240, viewport.width - VIEWPORT_MARGIN * 2));
  const safeHeight = Math.min(panel.height || 220, Math.max(160, viewport.height - VIEWPORT_MARGIN * 2));

  // 无有效目标或窄屏（< 640px）回落至视口底部居中悬浮，避免遮挡整个窄屏内容
  if (!target || target.width < 2 || target.height < 2 || viewport.width < 640) {
    return {
      placement: 'floating',
      left: Math.round(clamp((viewport.width - safeWidth) / 2, VIEWPORT_MARGIN, viewport.width - safeWidth - VIEWPORT_MARGIN)),
      top: Math.round(clamp(viewport.height - safeHeight - VIEWPORT_MARGIN - 8, VIEWPORT_MARGIN, viewport.height - safeHeight - VIEWPORT_MARGIN)),
      arrowOffset: 0
    };
  }

  const targetRight = target.left + target.width;
  const targetBottom = target.top + target.height;
  const targetCenterX = target.left + target.width / 2;
  const targetCenterY = target.top + target.height / 2;

  const spaceRight = viewport.width - targetRight - GAP - VIEWPORT_MARGIN;
  const spaceLeft = target.left - GAP - VIEWPORT_MARGIN;
  const spaceBottom = viewport.height - targetBottom - GAP - VIEWPORT_MARGIN;
  const spaceTop = target.top - GAP - VIEWPORT_MARGIN;

  // 侧边栏区域的目标默认优先停靠在右侧，页内目标优先停靠在下方
  const isSidebarLike = target.left < 280 && target.width < 280 && spaceRight >= safeWidth;
  const defaultOrder: Array<'right' | 'bottom' | 'top' | 'left'> = isSidebarLike
    ? ['right', 'bottom', 'top', 'left']
    : ['bottom', 'top', 'right', 'left'];

  const order: Array<'right' | 'bottom' | 'top' | 'left'> =
    preferred === 'auto'
      ? defaultOrder
      : [preferred, ...defaultOrder.filter((side) => side !== preferred)];

  const fits = (side: 'right' | 'bottom' | 'top' | 'left') => {
    switch (side) {
      case 'right':
        return spaceRight >= safeWidth;
      case 'left':
        return spaceLeft >= safeWidth;
      case 'bottom':
        return spaceBottom >= safeHeight;
      case 'top':
        return spaceTop >= safeHeight;
    }
  };

  let chosen = order.find(fits);
  if (!chosen) {
    // 四边都略紧时，挑选相对余量最充足的一侧并夹紧在视口内
    const scored: Array<{ side: 'right' | 'bottom' | 'top' | 'left'; ratio: number }> = [
      { side: 'bottom', ratio: spaceBottom / safeHeight },
      { side: 'top', ratio: spaceTop / safeHeight },
      { side: 'right', ratio: spaceRight / safeWidth },
      { side: 'left', ratio: spaceLeft / safeWidth }
    ];
    scored.sort((a, b) => b.ratio - a.ratio);
    chosen = scored[0].side;
  }

  if (chosen === 'right' || chosen === 'left') {
    const rawLeft = chosen === 'right' ? targetRight + GAP : target.left - GAP - safeWidth;
    const left = clamp(rawLeft, VIEWPORT_MARGIN, viewport.width - safeWidth - VIEWPORT_MARGIN);
    const rawTop = targetCenterY - Math.min(safeHeight * 0.34, 88);
    const top = clamp(rawTop, VIEWPORT_MARGIN, viewport.height - safeHeight - VIEWPORT_MARGIN);
    const arrowOffset = clamp(targetCenterY - top, ARROW_INSET, safeHeight - ARROW_INSET);
    return {
      placement: chosen,
      top: Math.round(top),
      left: Math.round(left),
      arrowOffset: Math.round(arrowOffset)
    };
  }

  const rawTop = chosen === 'bottom' ? targetBottom + GAP : target.top - GAP - safeHeight;
  const top = clamp(rawTop, VIEWPORT_MARGIN, viewport.height - safeHeight - VIEWPORT_MARGIN);
  const rawLeft = targetCenterX - safeWidth / 2;
  const left = clamp(rawLeft, VIEWPORT_MARGIN, viewport.width - safeWidth - VIEWPORT_MARGIN);
  const arrowOffset = clamp(targetCenterX - left, ARROW_INSET, safeWidth - ARROW_INSET);
  return {
    placement: chosen,
    top: Math.round(top),
    left: Math.round(left),
    arrowOffset: Math.round(arrowOffset)
  };
}

/** 把目标矩形扩充聚光灯留白并限制在可视区域内 */
export function expandSpotlightRect(
  target: TourRect,
  padding: number,
  viewport: { width: number; height: number }
): TourRect {
  const left = clamp(target.left - padding, 4, Math.max(4, viewport.width - 12));
  const top = clamp(target.top - padding, 4, Math.max(4, viewport.height - 12));
  const right = clamp(target.left + target.width + padding, left + 12, viewport.width - 4);
  const bottom = clamp(target.top + target.height + padding, top + 12, viewport.height - 4);
  return {
    top: Math.round(top),
    left: Math.round(left),
    width: Math.round(right - left),
    height: Math.round(bottom - top)
  };
}
