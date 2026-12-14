import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LineChart } from './LineChart';

const SAMPLE_LABELS = [
  '2026-04-01',
  '2026-04-02',
  '2026-04-03',
  '2026-04-04',
  '2026-04-05',
  '2026-04-06',
  '2026-04-07',
];
const SAMPLE_DATA = [12, 28, 19, 45, 33, 62, 41];

describe('LineChart', () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.documentElement.lang = 'zh-CN';
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.lang = 'zh-CN';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders skeleton loading state with accessible status role', () => {
    act(() => {
      root.render(
        <LineChart
          data={[]}
          labels={[]}
          color="var(--primary)"
          unit="封"
          loading
          loadingLabel="正在加载邮件趋势"
          ariaLabel="邮件趋势"
        />,
      );
    });

    const status = container.querySelector('.chart-wrap.chart-loading[role="status"]');
    expect(status).not.toBeNull();
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.getAttribute('aria-label')).toBe('正在加载邮件趋势');
    expect(container.querySelector('.chart-skeleton-svg')).not.toBeNull();
  });

  it.each([
    { name: 'empty arrays', data: [], labels: [] },
    { name: 'all zero points', data: [0, 0, 0, 0], labels: SAMPLE_LABELS.slice(0, 4) },
    { name: 'single non-zero point', data: [0, 5, 0, 0], labels: SAMPLE_LABELS.slice(0, 4) },
  ])('renders empty state for $name', ({ data, labels }) => {
    act(() => {
      root.render(
        <LineChart
          data={data}
          labels={labels}
          color="var(--primary)"
          unit="封"
          emptyLabel="暂无趋势数据"
        />,
      );
    });

    const empty = container.querySelector('.chart-empty');
    expect(empty).not.toBeNull();
    expect(empty?.textContent).toContain('暂无趋势数据');
    expect(container.querySelector('.chart-svg')).toBeNull();
  });

  it('renders single non-zero day when minNonZeroPoints is 1 and supports hidden header', () => {
    act(() => {
      root.render(
        <LineChart
          data={[0, 0, 5, 0]}
          labels={SAMPLE_LABELS.slice(0, 4)}
          color="var(--primary)"
          unit="封"
          minNonZeroPoints={1}
          showHeader={false}
          viewWidth={740}
          viewHeight={216}
          ariaLabel="单日邮件趋势"
        />,
      );
    });

    expect(container.querySelector('.chart-empty')).toBeNull();
    expect(container.querySelector('.chart-header-bar')).toBeNull();
    const svg = container.querySelector('.chart-svg');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 740 216');
  });

  it('renders 4 integer Y-axis ticks, dashed gridlines, unique gradient IDs and summary stats', () => {
    act(() => {
      root.render(
        <>
          <LineChart
            data={SAMPLE_DATA}
            labels={SAMPLE_LABELS}
            color="var(--primary)"
            unit="封"
            ariaLabel="邮件趋势"
          />
          <LineChart
            data={[3, 7, 5, 11]}
            labels={SAMPLE_LABELS.slice(0, 4)}
            color="var(--good)"
            unit="个"
            ariaLabel="域名趋势"
          />
        </>,
      );
    });

    const charts = container.querySelectorAll('.chart-wrap');
    expect(charts).toHaveLength(2);

    // 验证 4 档整数 Y 轴刻度与虚线参考网格
    const firstTicks = Array.from(charts[0].querySelectorAll('.chart-y-tick')).map((el) => el.textContent);
    expect(firstTicks).toHaveLength(4);
    expect(firstTicks[0]).toBe('0');
    const numericTicks = firstTicks.map(Number);
    expect(numericTicks.every((val) => Number.isInteger(val))).toBe(true);
    expect(numericTicks[3]).toBeGreaterThanOrEqual(62);

    const gridLines = charts[0].querySelectorAll('.chart-grid-line');
    expect(gridLines).toHaveLength(4);
    for (const line of Array.from(gridLines)) {
      expect(line.getAttribute('stroke-dasharray')).toBe('3 3');
    }

    // 验证多图渐变 ID 互不冲突
    const gradients = container.querySelectorAll('linearGradient');
    expect(gradients).toHaveLength(2);
    const id0 = gradients[0].getAttribute('id');
    const id1 = gradients[1].getAttribute('id');
    expect(id0).toBeTruthy();
    expect(id1).toBeTruthy();
    expect(id0).not.toBe(id1);
    expect(charts[0].querySelector('.chart-area-fill')?.getAttribute('fill')).toBe(`url(#${id0})`);
    expect(charts[1].querySelector('.chart-area-fill')?.getAttribute('fill')).toBe(`url(#${id1})`);

    // 验证合计与峰值展示（总和 240，峰值 62）
    expect(charts[0].textContent).toContain('合计');
    expect(charts[0].textContent).toContain('240');
    expect(charts[0].textContent).toContain('峰值');
    expect(charts[0].textContent).toContain('62');
  });

  it('toggles between area and bar modes and follows document language', () => {
    act(() => {
      root.render(
        <LineChart
          data={SAMPLE_DATA}
          labels={SAMPLE_LABELS}
          color="var(--primary)"
          unit="封"
          ariaLabel="邮件趋势"
        />,
      );
    });

    const wrap = container.querySelector('.chart-wrap');
    const areaBtn = container.querySelector<HTMLButtonElement>('button[aria-label="切换为面积图"]');
    const barBtn = container.querySelector<HTMLButtonElement>('button[aria-label="切换为柱状图"]');
    expect(wrap?.getAttribute('data-chart-type')).toBe('area');
    expect(areaBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(barBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('.chart-area-series')).not.toBeNull();
    expect(container.querySelector('.chart-bar-series')).toBeNull();

    // 切换至柱状图
    act(() => {
      barBtn?.click();
    });
    expect(wrap?.getAttribute('data-chart-type')).toBe('bar');
    expect(areaBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(barBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('.chart-bar-rect')).toHaveLength(SAMPLE_DATA.length);

    // 切回面积图
    act(() => {
      areaBtn?.click();
    });
    expect(wrap?.getAttribute('data-chart-type')).toBe('area');
    expect(container.querySelector('.chart-area-series')).not.toBeNull();

    // 切换英文语言环境并验证自动适配，不修改 locale 文件
    document.documentElement.lang = 'en';
    act(() => {
      root.render(
        <LineChart
          data={SAMPLE_DATA}
          labels={SAMPLE_LABELS}
          color="var(--primary)"
          unit="msgs"
          defaultChartType="bar"
          ariaLabel="Message trend"
        />,
      );
    });
    expect(container.textContent).toContain('Total');
    expect(container.textContent).toContain('Peak');
    expect(container.querySelector('button[aria-label="Switch to area chart"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Switch to bar chart"]')).not.toBeNull();

    // 支持隐藏形态切换按钮
    act(() => {
      root.render(
        <LineChart
          data={SAMPLE_DATA}
          labels={SAMPLE_LABELS}
          color="var(--primary)"
          unit="msgs"
          showTypeToggle={false}
        />,
      );
    });
    expect(container.querySelector('.chart-type-toggle')).toBeNull();
  });

  it('shows crosshair and edge-aware tooltip on pointer hover and clears on leave', () => {
    act(() => {
      root.render(
        <LineChart
          data={SAMPLE_DATA}
          labels={SAMPLE_LABELS}
          color="var(--primary)"
          unit="封"
          ariaLabel="邮件趋势"
        />,
      );
    });

    const svg = container.querySelector<SVGSVGElement>('.chart-svg')!;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 440,
      bottom: 188,
      width: 440,
      height: 188,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // 悬停最左侧点 -> 左对齐防裁切
    act(() => {
      svg.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 46, clientY: 90 }));
    });
    let tooltip = container.querySelector('.chart-tooltip');
    expect(container.querySelector('.chart-crosshair')).not.toBeNull();
    expect(tooltip).not.toBeNull();
    expect(tooltip?.getAttribute('data-align')).toBe('start');
    expect(tooltip?.textContent).toContain('04-01');
    expect(tooltip?.textContent).toContain('12');

    // 悬停最右侧点 -> 右对齐防裁切
    act(() => {
      svg.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 426, clientY: 90 }));
    });
    tooltip = container.querySelector('.chart-tooltip');
    expect(tooltip?.getAttribute('data-align')).toBe('end');
    expect(tooltip?.textContent).toContain('04-07');
    expect(tooltip?.textContent).toContain('41');

    // 移出后清除 Tooltip 与十字准线（React onPointerLeave 基于 pointerout 委托）
    act(() => {
      svg.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: null }));
    });
    expect(container.querySelector('.chart-tooltip')).toBeNull();
    expect(container.querySelector('.chart-crosshair')).toBeNull();
  });
});
