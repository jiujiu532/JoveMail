import { useId, useRef, useState } from 'react';
import type React from 'react';
import { Activity } from 'lucide-react';

export type ChartDisplayType = 'area' | 'bar';

export interface LineChartProps {
  data: number[];
  labels: string[];
  color: string;
  unit: string;
  emptyLabel?: string;
  emptyHint?: string;
  emptyAction?: React.ReactNode;
  loading?: boolean;
  loadingLabel?: string;
  ariaLabel?: string;
  defaultChartType?: ChartDisplayType;
  chartType?: ChartDisplayType;
  onChartTypeChange?: (next: ChartDisplayType) => void;
  showTypeToggle?: boolean;
  showHeader?: boolean;
  minNonZeroPoints?: number;
  viewWidth?: number;
  viewHeight?: number;
}

type ChartPoint = { x: number; y: number };

const DEFAULT_SVG_WIDTH = 440;
const DEFAULT_SVG_HEIGHT = 188;
const PADDING = { top: 14, right: 14, bottom: 10, left: 44 };

function formatChartLabel(label: string): string {
  // 期望 YYYY-MM-DD 格式，截取 MM-DD 保持刻度紧凑
  const parts = label.split('-');
  if (parts.length === 3) return `${parts[1]}-${parts[2]}`;
  return label;
}

function shouldShowXAxisLabel(index: number, total: number): boolean {
  if (total <= 8) return true;
  const lastIndex = total - 1;
  const stride = Math.max(1, Math.ceil(lastIndex / 6));
  return index === 0 || index === lastIndex || index % stride === 0;
}

/**
 * 计算 4 档等距整数 Y 轴刻度，确保顶部刻度覆盖数据峰值且无小数锯齿。
 */
function computeYTicks(rawMax: number): { yMax: number; ticks: number[] } {
  const safeMax = Math.max(1, Math.ceil(rawMax));
  const rawStep = safeMax / 3;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, rawStep)));
  const normalized = rawStep / magnitude;
  let niceNormalized: number;
  if (normalized <= 1) niceNormalized = 1;
  else if (normalized <= 2) niceNormalized = 2;
  else if (normalized <= 2.5 && magnitude >= 10) niceNormalized = 2.5;
  else if (normalized <= 3) niceNormalized = 3;
  else if (normalized <= 5) niceNormalized = 5;
  else niceNormalized = 10;
  const step = Math.max(1, Math.round(niceNormalized * magnitude));
  return {
    yMax: step * 3,
    ticks: [0, step, step * 2, step * 3],
  };
}

function formatYTick(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 100_000) {
    const thousands = value / 1_000;
    return `${Number.isInteger(thousands) ? thousands : Math.round(thousands)}k`;
  }
  return String(value);
}

/**
 * 单调三次样条路径（Fritsch-Carlson），兼顾平滑折线与严格不越界防下穿基线。
 */
function buildSmoothLinePath(points: ChartPoint[], minY: number, maxY: number): string {
  const count = points.length;
  if (count === 0) return '';
  if (count === 1) return `M ${points[0].x},${points[0].y}`;
  if (count === 2) return `M ${points[0].x},${points[0].y} L ${points[1].x},${points[1].y}`;

  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < count - 1; i += 1) {
    const deltaX = points[i + 1].x - points[i].x;
    dx.push(deltaX);
    slopes.push(deltaX !== 0 ? (points[i + 1].y - points[i].y) / deltaX : 0);
  }

  const tangents: number[] = new Array(count).fill(0);
  tangents[0] = slopes[0];
  tangents[count - 1] = slopes[count - 2];
  for (let i = 1; i < count - 1; i += 1) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (slopes[i - 1] + slopes[i]) / 2;
    }
  }

  for (let i = 0; i < count - 1; i += 1) {
    if (slopes[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const alpha = tangents[i] / slopes[i];
    const beta = tangents[i + 1] / slopes[i];
    const sq = alpha * alpha + beta * beta;
    if (sq > 9) {
      const tau = 3 / Math.sqrt(sq);
      tangents[i] = tau * alpha * slopes[i];
      tangents[i + 1] = tau * beta * slopes[i];
    }
  }

  const clampY = (val: number) => Math.max(minY, Math.min(maxY, val));
  const segments: string[] = [`M ${points[0].x.toFixed(2)},${points[0].y.toFixed(2)}`];
  for (let i = 0; i < count - 1; i += 1) {
    const stepX = dx[i] / 3;
    const cp1x = points[i].x + stepX;
    const cp1y = clampY(points[i].y + tangents[i] * stepX);
    const cp2x = points[i + 1].x - stepX;
    const cp2y = clampY(points[i + 1].y - tangents[i + 1] * stepX);
    segments.push(
      `C ${cp1x.toFixed(2)},${cp1y.toFixed(2)} ${cp2x.toFixed(2)},${cp2y.toFixed(2)} ${points[i + 1].x.toFixed(2)},${points[i + 1].y.toFixed(2)}`,
    );
  }
  return segments.join(' ');
}

/**
 * 顶部圆角、底部贴合基线的柱状图路径。
 */
function buildTopRoundedBarPath(x: number, y: number, width: number, height: number, radius: number): string {
  if (height <= 0 || width <= 0) return '';
  const r = Math.min(radius, width / 2, height);
  const right = x + width;
  const bottom = y + height;
  return [
    `M ${x.toFixed(2)},${bottom.toFixed(2)}`,
    `L ${x.toFixed(2)},${(y + r).toFixed(2)}`,
    `Q ${x.toFixed(2)},${y.toFixed(2)} ${(x + r).toFixed(2)},${y.toFixed(2)}`,
    `L ${(right - r).toFixed(2)},${y.toFixed(2)}`,
    `Q ${right.toFixed(2)},${y.toFixed(2)} ${right.toFixed(2)},${(y + r).toFixed(2)}`,
    `L ${right.toFixed(2)},${bottom.toFixed(2)}`,
    'Z',
  ].join(' ');
}

function getChartCopy() {
  const lang = typeof document !== 'undefined' ? (document.documentElement.lang || '').trim().toLowerCase() : '';
  const isZh = !lang || lang.startsWith('zh');
  if (isZh) {
    return {
      total: '合计',
      peak: '峰值',
      toggleGroup: '图表形态',
      areaLabel: '切换为面积图',
      barLabel: '切换为柱状图',
      areaTitle: '面积图',
      barTitle: '柱状图',
    };
  }
  return {
    total: 'Total',
    peak: 'Peak',
    toggleGroup: 'Chart type',
    areaLabel: 'Switch to area chart',
    barLabel: 'Switch to bar chart',
    areaTitle: 'Area',
    barTitle: 'Bar',
  };
}

export function LineChart({
  data,
  labels,
  color,
  unit,
  emptyLabel = 'No data',
  emptyHint,
  emptyAction,
  loading = false,
  loadingLabel,
  ariaLabel,
  defaultChartType = 'area',
  chartType: controlledChartType,
  onChartTypeChange,
  showTypeToggle = true,
  showHeader = true,
  minNonZeroPoints = 2,
  viewWidth = DEFAULT_SVG_WIDTH,
  viewHeight = DEFAULT_SVG_HEIGHT,
}: LineChartProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const gradientId = `chart-grad-${safeId}`;
  const [internalChartType, setInternalChartType] = useState<ChartDisplayType>(defaultChartType);
  const chartType = controlledChartType ?? internalChartType;
  const setChartType = (next: ChartDisplayType) => {
    if (controlledChartType === undefined) {
      setInternalChartType(next);
    }
    onChartTypeChange?.(next);
  };
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const svgWidth = Math.max(240, viewWidth);
  const svgHeight = Math.max(120, viewHeight);
  const xLabelStyle = {
    paddingLeft: `${((PADDING.left / svgWidth) * 100).toFixed(2)}%`,
    paddingRight: `${((PADDING.right / svgWidth) * 100).toFixed(2)}%`,
  } as React.CSSProperties;

  if (loading) {
    const skelBaseline = svgHeight - 20;
    const skelRows = [0.13, 0.38, 0.64, 0.89].map((ratio) => Math.round(svgHeight * ratio));
    return (
      <div
        className="chart-wrap chart-loading"
        role="status"
        aria-live="polite"
        aria-label={loadingLabel || ariaLabel || emptyLabel}
      >
        {showHeader && (
          <div className="chart-header-bar chart-header-skeleton" aria-hidden="true">
            <span className="chart-skeleton-pill" />
            <span className="chart-skeleton-pill chart-skeleton-pill-sm" />
          </div>
        )}
        <svg viewBox={`0 0 ${svgWidth} ${svgHeight}`} className="chart-svg chart-skeleton-svg" aria-hidden="true">
          {skelRows.map((y) => (
            <g key={y}>
              <rect x="10" y={y - 4} width="24" height="7" rx="3" className="chart-skeleton-tick" />
              <line
                x1={PADDING.left}
                y1={y}
                x2={svgWidth - PADDING.right}
                y2={y}
                stroke="var(--border)"
                strokeWidth="0.75"
                strokeDasharray="3 3"
              />
            </g>
          ))}
          <path
            className="chart-skeleton-area"
            d={`M${PADDING.left},${Math.round(svgHeight * 0.76)} C${Math.round(svgWidth * 0.22)},${Math.round(svgHeight * 0.67)} ${Math.round(svgWidth * 0.27)},${Math.round(svgHeight * 0.48)} ${Math.round(svgWidth * 0.38)},${Math.round(svgHeight * 0.54)} C${Math.round(svgWidth * 0.49)},${Math.round(svgHeight * 0.61)} ${Math.round(svgWidth * 0.54)},${Math.round(svgHeight * 0.29)} ${Math.round(svgWidth * 0.65)},${Math.round(svgHeight * 0.36)} C${Math.round(svgWidth * 0.76)},${Math.round(svgHeight * 0.44)} ${Math.round(svgWidth * 0.81)},${Math.round(svgHeight * 0.63)} ${Math.round(svgWidth * 0.9)},${Math.round(svgHeight * 0.49)} L${svgWidth - PADDING.right},${Math.round(svgHeight * 0.36)} L${svgWidth - PADDING.right},${skelBaseline} L${PADDING.left},${skelBaseline} Z`}
          />
          <path
            className="chart-skeleton-line"
            d={`M${PADDING.left},${Math.round(svgHeight * 0.76)} C${Math.round(svgWidth * 0.22)},${Math.round(svgHeight * 0.67)} ${Math.round(svgWidth * 0.27)},${Math.round(svgHeight * 0.48)} ${Math.round(svgWidth * 0.38)},${Math.round(svgHeight * 0.54)} C${Math.round(svgWidth * 0.49)},${Math.round(svgHeight * 0.61)} ${Math.round(svgWidth * 0.54)},${Math.round(svgHeight * 0.29)} ${Math.round(svgWidth * 0.65)},${Math.round(svgHeight * 0.36)} C${Math.round(svgWidth * 0.76)},${Math.round(svgHeight * 0.44)} ${Math.round(svgWidth * 0.81)},${Math.round(svgHeight * 0.63)} ${Math.round(svgWidth * 0.9)},${Math.round(svgHeight * 0.49)} L${svgWidth - PADDING.right},${Math.round(svgHeight * 0.36)}`}
          />
        </svg>
        <div className="chart-x-labels chart-skeleton-labels" style={xLabelStyle} aria-hidden="true">
          {Array.from({ length: 5 }, (_, index) => <span key={index} />)}
        </div>
      </div>
    );
  }

  // 全零或低于最小非零点数阈值的序列显示空态提示；调用方可通过 minNonZeroPoints=1 允许单日高亮渲染。
  const nonZeroCount = data.reduce((count, value) => (value > 0 ? count + 1 : count), 0);
  if (!data.length || !labels.length || nonZeroCount < minNonZeroPoints) {
    const emptyAccentStyle = { '--chart-empty-accent': color } as React.CSSProperties;
    return (
      <div className="chart-empty" style={emptyAccentStyle}>
        <svg
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          preserveAspectRatio="none"
          className="chart-empty-grid"
          aria-hidden="true"
        >
          {[0.22, 0.47, 0.71].map((ratio) => {
            const y = Math.round(svgHeight * ratio);
            return (
              <line
                key={y}
                x1="16"
                y1={y}
                x2={svgWidth - 16}
                y2={y}
                stroke="var(--border)"
                strokeWidth="0.85"
                strokeDasharray="3 4"
              />
            );
          })}
          <line
            x1="16"
            y1={svgHeight - 16}
            x2={svgWidth - 16}
            y2={svgHeight - 16}
            stroke="var(--border-strong)"
            strokeWidth="0.95"
            strokeOpacity="0.65"
          />
        </svg>
        <div className="chart-empty-content">
          <span className="chart-empty-icon" aria-hidden="true">
            <Activity size={16} strokeWidth={1.85} />
          </span>
          <span className="chart-empty-label">{emptyLabel}</span>
          {emptyHint && <span className="chart-empty-hint">{emptyHint}</span>}
          {emptyAction && <div className="chart-empty-action">{emptyAction}</div>}
        </div>
      </div>
    );
  }

  const copy = getChartCopy();
  const totalValue = data.reduce((sum, val) => sum + val, 0);
  const peakValue = Math.max(...data, 0);
  const { yMax, ticks: yTicks } = computeYTicks(peakValue);

  const chartW = svgWidth - PADDING.left - PADDING.right;
  const chartH = svgHeight - PADDING.top - PADDING.bottom;
  const baselineY = PADDING.top + chartH;
  const steps = data.length - 1;
  const slotW = chartW / data.length;
  const barW = Math.max(6, Math.min(34, slotW * 0.54));

  const areaPoints: ChartPoint[] = data.map((val, i) => ({
    x: PADDING.left + (steps > 0 ? (i / steps) * chartW : chartW / 2),
    y: baselineY - (val / yMax) * chartH,
  }));

  const barCenters: ChartPoint[] = data.map((val, i) => ({
    x: PADDING.left + (i + 0.5) * slotW,
    y: baselineY - (val / yMax) * chartH,
  }));

  const linePath = buildSmoothLinePath(areaPoints, PADDING.top, baselineY);
  const firstX = areaPoints[0].x;
  const lastX = areaPoints[areaPoints.length - 1].x;
  const areaPath = `${linePath} L ${lastX.toFixed(2)},${baselineY.toFixed(2)} L ${firstX.toFixed(2)},${baselineY.toFixed(2)} Z`;

  const resolveSvgX = (event: React.PointerEvent<SVGSVGElement>): number | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    if (typeof svg.createSVGPoint === 'function' && typeof svg.getScreenCTM === 'function') {
      const screenMatrix = svg.getScreenCTM();
      if (screenMatrix) {
        const pt = svg.createSVGPoint();
        pt.x = event.clientX;
        pt.y = event.clientY;
        return pt.matrixTransform(screenMatrix.inverse()).x;
      }
    }
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return ((event.clientX - rect.left) / rect.width) * svgWidth;
  };

  const handlePointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const svgX = resolveSvgX(event);
    if (svgX === null) return;
    if (svgX < PADDING.left - 8 || svgX > PADDING.left + chartW + 8) {
      setActiveIndex(null);
      return;
    }
    let idx: number;
    if (chartType === 'bar') {
      idx = Math.floor((svgX - PADDING.left) / slotW);
    } else if (steps <= 0) {
      idx = 0;
    } else {
      const relX = (svgX - PADDING.left) / chartW;
      idx = Math.round(relX * steps);
    }
    const clamped = Math.max(0, Math.min(data.length - 1, idx));
    setActiveIndex(clamped);
  };

  const activePoint = activeIndex !== null
    ? (chartType === 'bar' ? barCenters[activeIndex] : areaPoints[activeIndex])
    : null;
  const activeLeftPct = activePoint ? (activePoint.x / svgWidth) * 100 : 0;
  const tooltipAlign: 'start' | 'center' | 'end' = activeLeftPct < 24
    ? 'start'
    : activeLeftPct > 76
      ? 'end'
      : 'center';
  const clampedTooltipLeft = tooltipAlign === 'start'
    ? Math.max(10, activeLeftPct - 1.5)
    : tooltipAlign === 'end'
      ? Math.min(98, activeLeftPct + 1.5)
      : activeLeftPct;
  const showStaticDots = data.length <= 14;

  return (
    <div className="chart-wrap" data-chart-type={chartType}>
      {showHeader && (
        <div className="chart-header-bar">
          <div className="chart-summary">
            <span className="chart-legend-dot" style={{ background: color }} aria-hidden="true" />
            <span className="chart-summary-item">
              <span className="chart-summary-label">{copy.total}</span>
              <strong className="chart-summary-value">
                {totalValue.toLocaleString()}
                {unit ? <span className="chart-summary-unit">{unit}</span> : null}
              </strong>
            </span>
            <span className="chart-summary-divider" aria-hidden="true" />
            <span className="chart-summary-item">
              <span className="chart-summary-label">{copy.peak}</span>
              <strong className="chart-summary-value">
                {peakValue.toLocaleString()}
                {unit ? <span className="chart-summary-unit">{unit}</span> : null}
              </strong>
            </span>
          </div>

          {showTypeToggle && (
            <div className="chart-type-toggle" role="group" aria-label={copy.toggleGroup}>
              <button
                type="button"
                className={`chart-type-btn ${chartType === 'area' ? 'is-active' : ''}`}
                aria-pressed={chartType === 'area'}
                aria-label={copy.areaLabel}
                title={copy.areaTitle}
                onClick={() => setChartType('area')}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M2 12.5L5.5 8.5L9 10.5L14 4.5"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M2 12.5L5.5 8.5L9 10.5L14 4.5V13.5H2V12.5Z"
                    fill="currentColor"
                    fillOpacity="0.16"
                  />
                </svg>
              </button>
              <button
                type="button"
                className={`chart-type-btn ${chartType === 'bar' ? 'is-active' : ''}`}
                aria-pressed={chartType === 'bar'}
                aria-label={copy.barLabel}
                title={copy.barTitle}
                onClick={() => setChartType('bar')}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="2.25" y="8.5" width="2.6" height="5" rx="0.9" fill="currentColor" fillOpacity="0.6" />
                  <rect x="6.7" y="4.5" width="2.6" height="9" rx="0.9" fill="currentColor" fillOpacity="0.85" />
                  <rect x="11.15" y="6.5" width="2.6" height="7" rx="0.9" fill="currentColor" />
                </svg>
              </button>
            </div>
          )}
        </div>
      )}

      <div className="chart-canvas-stage">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          className="chart-svg"
          role="img"
          aria-label={ariaLabel}
          onPointerMove={handlePointer}
          onPointerDown={handlePointer}
          onPointerLeave={() => setActiveIndex(null)}
          onMouseLeave={() => setActiveIndex(null)}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.24" />
              <stop offset="72%" stopColor={color} stopOpacity="0.06" />
              <stop offset="100%" stopColor={color} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {/* Y 轴 4 档刻度标签与极细水平虚线参考网格 */}
          <g className="chart-grid-layer">
            {yTicks.map((tick) => {
              const y = baselineY - (tick / yMax) * chartH;
              return (
                <g key={tick}>
                  <line
                    x1={PADDING.left}
                    y1={y}
                    x2={PADDING.left + chartW}
                    y2={y}
                    className="chart-grid-line"
                    stroke="var(--border)"
                    strokeWidth="0.75"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={PADDING.left - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    className="chart-y-tick"
                  >
                    {formatYTick(tick)}
                  </text>
                </g>
              );
            })}
          </g>

          {chartType === 'area' ? (
            <g className="chart-area-series">
              <path d={areaPath} fill={`url(#${gradientId})`} className="chart-area-fill" />
              <path
                d={linePath}
                fill="none"
                stroke={color}
                strokeWidth="1.85"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="chart-line-stroke"
              />
              {showStaticDots && areaPoints.map((pt, i) => (
                <g key={i}>
                  {nonZeroCount === 1 && data[i] > 0 && (
                    <circle cx={pt.x} cy={pt.y} r={8.5} fill={color} fillOpacity="0.14" />
                  )}
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={activeIndex === i ? 4.2 : nonZeroCount === 1 && data[i] > 0 ? 3.8 : 2.3}
                    fill={color}
                    stroke="var(--panel)"
                    strokeWidth="1.4"
                    className="chart-data-dot"
                  />
                </g>
              ))}
            </g>
          ) : (
            <g className="chart-bar-series">
              {data.map((val, i) => {
                const center = barCenters[i];
                const barH = val > 0 ? Math.max(2, baselineY - center.y) : 0;
                const barY = baselineY - barH;
                const isActive = activeIndex === i;
                const dimmed = activeIndex !== null && !isActive;
                return (
                  <path
                    key={i}
                    d={buildTopRoundedBarPath(center.x - barW / 2, barY, barW, barH, 3.2)}
                    fill={color}
                    fillOpacity={isActive ? 0.96 : dimmed ? 0.42 : 0.78}
                    className="chart-bar-rect"
                  />
                );
              })}
            </g>
          )}

          {activePoint !== null && activeIndex !== null && (
            <g className="chart-crosshair" pointerEvents="none">
              <line
                x1={activePoint.x}
                y1={PADDING.top}
                x2={activePoint.x}
                y2={baselineY}
                stroke={color}
                strokeWidth="1"
                strokeDasharray="3 3"
                strokeOpacity="0.65"
              />
              {chartType === 'area' && (
                <>
                  <circle cx={activePoint.x} cy={activePoint.y} r="7.5" fill={color} fillOpacity="0.16" />
                  <circle
                    cx={activePoint.x}
                    cy={activePoint.y}
                    r="4"
                    fill={color}
                    stroke="var(--panel)"
                    strokeWidth="1.6"
                  />
                </>
              )}
            </g>
          )}
        </svg>

        {activePoint !== null && activeIndex !== null && (
          <div
            className="chart-tooltip"
            data-align={tooltipAlign}
            style={{ left: `${clampedTooltipLeft}%` }}
            role="status"
          >
            <span className="chart-tooltip-date">
              <i className="chart-tooltip-dot" style={{ background: color }} aria-hidden="true" />
              {formatChartLabel(labels[activeIndex] ?? '')}
            </span>
            <strong className="chart-tooltip-val">
              {data[activeIndex].toLocaleString()}
              {unit ? <span className="chart-tooltip-unit">{unit}</span> : null}
            </strong>
          </div>
        )}
      </div>

      <div className="chart-x-labels" style={xLabelStyle}>
        {labels.map((label, i) => (
          <span key={i}>{shouldShowXAxisLabel(i, labels.length) ? formatChartLabel(label) : ''}</span>
        ))}
      </div>
    </div>
  );
}
