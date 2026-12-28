import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QuotaThermometer } from './QuotaThermometer';

describe('QuotaThermometer', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders unlimited pill when limit <= 0', () => {
    act(() => {
      root.render(<QuotaThermometer used={12} limit={0} />);
    });

    expect(container.querySelector('.quota-thermo-unlimited')).not.toBeNull();
    expect(container.querySelector('.quota-thermo-infinity')).not.toBeNull();
    expect(container.querySelector('.quota-thermo-fill')).toBeNull();
  });

  it('renders 0% with empty track when used is zero', () => {
    act(() => {
      root.render(<QuotaThermometer used={0} limit={1000} />);
    });

    expect(container.querySelector('.quota-thermo-pct')?.textContent).toBe('0%');
    const fill = container.querySelector<HTMLElement>('.quota-thermo-fill')!;
    expect(fill.style.width).toBe('0%');
    expect(fill.classList.contains('has-value')).toBe(false);
    expect(fill.classList.contains('is-fractional')).toBe(false);
  });

  it('displays honest fractional percentages with amber is-fractional state and 4% minimum width when 0 < pct < 1%', () => {
    // 0.6% -> 一位有效小数
    act(() => {
      root.render(<QuotaThermometer used={6} limit={1000} />);
    });

    expect(container.querySelector('.quota-thermo-pct')?.textContent).toBe('0.6%');
    expect(container.querySelector('.quota-thermo')?.getAttribute('title')).toContain('(0.6%)');
    let fill = container.querySelector<HTMLElement>('.quota-thermo-fill')!;
    expect(fill.classList.contains('has-value')).toBe(true);
    expect(fill.classList.contains('is-fractional')).toBe(true);
    expect(fill.style.width).toBe('4%');

    // 0.05% -> 两位有效小数
    act(() => {
      root.render(<QuotaThermometer used={5} limit={10000} />);
    });

    expect(container.querySelector('.quota-thermo-pct')?.textContent).toBe('0.05%');
    fill = container.querySelector<HTMLElement>('.quota-thermo-fill')!;
    expect(fill.classList.contains('is-fractional')).toBe(true);
    expect(fill.style.width).toBe('4%');

    // 0.001% -> 兜底 0.01%
    act(() => {
      root.render(<QuotaThermometer used={1} limit={100000} />);
    });

    expect(container.querySelector('.quota-thermo-pct')?.textContent).toBe('0.01%');
    fill = container.querySelector<HTMLElement>('.quota-thermo-fill')!;
    expect(fill.classList.contains('is-fractional')).toBe(true);
    expect(fill.style.width).toBe('4%');
  });

  it('uses rounded integer percentages and ok/warning/danger tiers when pct >= 1%', () => {
    act(() => {
      root.render(<QuotaThermometer used={10} limit={1000} />);
    });

    expect(container.querySelector('.quota-thermo')?.classList.contains('quota-thermo-ok')).toBe(true);
    expect(container.querySelector('.quota-thermo-pct')?.textContent).toBe('1%');
    expect(container.querySelector('.quota-thermo-fill')?.classList.contains('is-fractional')).toBe(false);
    expect(container.querySelector<HTMLElement>('.quota-thermo-fill')?.style.width).toBe('4%');

    act(() => {
      root.render(<QuotaThermometer used={80} limit={100} />);
    });

    expect(container.querySelector('.quota-thermo')?.classList.contains('quota-thermo-warning')).toBe(true);
    expect(container.querySelector('.quota-thermo-pct')?.textContent).toBe('80%');
    expect(container.querySelector<HTMLElement>('.quota-thermo-fill')?.style.width).toBe('80%');

    act(() => {
      root.render(<QuotaThermometer used={96} limit={100} />);
    });

    expect(container.querySelector('.quota-thermo')?.classList.contains('quota-thermo-danger')).toBe(true);
    expect(container.querySelector('.quota-thermo-pct')?.textContent).toBe('96%');
    expect(container.querySelector<HTMLElement>('.quota-thermo-fill')?.style.width).toBe('96%');
  });
});
