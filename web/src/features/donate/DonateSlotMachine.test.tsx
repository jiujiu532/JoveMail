import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { DonateSlotMachine } from './DonateSlotMachine';

describe('DonateSlotMachine', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renders growth progress, prize probabilities, and triggers draw on pull', () => {
    vi.useFakeTimers();
    const onDraw = vi.fn();
    act(() => {
      root.render(
        <DonateSlotMachine
          stage="junior"
          theme="bronze"
          domain="gift.example.test"
          growthDays={5}
          promoteAfterDays={15}
          drawEveryDays={7}
          draws={2}
          prizes={[
            { id: 'bal', kind: 'balance', label: '余额 5 元', weight: 3 },
            { id: 'miss', kind: 'empty', label: '谢谢参与', weight: 7 }
          ]}
          onDraw={onDraw}
        />
      );
    });

    expect(container.textContent).toContain('gift.example.test');
    expect(container.textContent).toContain('5 天');
    expect(container.textContent).toContain('再稳 10 天晋级');
    expect(container.textContent).toContain('2 次可抽');
    expect(container.textContent).toContain('30%');
    expect(container.textContent).toContain('70%');

    const button = container.querySelector('button')!;
    expect(button.disabled).toBe(false);
    act(() => button.click());
    expect(onDraw).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(button.disabled).toBe(false);
  });

  it('disables draw when draws is 0 and shows senior max-tier label', () => {
    act(() => {
      root.render(
        <DonateSlotMachine
          stage="senior"
          theme="gold"
          domain="gold.example.test"
          growthDays={60}
          draws={0}
          onDraw={vi.fn()}
        />
      );
    });
    expect(container.textContent).toContain('已达最高档位');
    expect(container.querySelector('button')!.disabled).toBe(true);
  });
});
