import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { waitForAlertDialogUnmount } from '../../test/modalHelpers';

type ConfirmModalComponent = typeof import('./ConfirmModal').ConfirmModal;

let ConfirmModal: ConfirmModalComponent;

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('ConfirmModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  let originalRAF: typeof requestAnimationFrame;
  let originalMatchMedia: typeof window.matchMedia;
  let reducedMotionMatches = false;
  const mediaListeners = new Map<EventListenerOrEventListenerObject | (() => void), () => void>();

  function setReducedMotionPreference(enabled: boolean) {
    reducedMotionMatches = enabled;
    for (const listener of mediaListeners.values()) {
      listener();
    }
  }

  beforeAll(async () => {
    originalRAF = globalThis.requestAnimationFrame;
    const boundOriginalRAF = originalRAF.bind(globalThis);
    // motion-dom 在模块首次加载时按值捕获全局 requestAnimationFrame，
    // 在 beforeAll 中安装无递归转发层并在 afterAll 精确还原原始引用，
    // 使真实时钟与 vi.useFakeTimers() 均可驱动同一套 framer-motion 帧循环且不泄露到全局。
    const rafForwarder: typeof requestAnimationFrame = (cb: FrameRequestCallback) =>
      vi.isFakeTimers() && globalThis.requestAnimationFrame !== rafForwarder
        ? globalThis.requestAnimationFrame(cb)
        : boundOriginalRAF(cb);
    globalThis.requestAnimationFrame = rafForwarder;

    originalMatchMedia = window.matchMedia;
    // 在首次加载 ConfirmModal / framer-motion 前挂接可控 matchMedia，
    // 使同一模块图内的 useReducedMotion 在整组或孤立执行时都能响应 prefers-reduced-motion 切换，
    // 无需通过 vi.resetModules() 撕裂模块实例。
    window.matchMedia = ((query: string) => ({
      get matches() {
        return query.includes('prefers-reduced-motion') ? reducedMotionMatches : false;
      },
      media: query,
      onchange: null,
      addListener: (cb: () => void) => {
        mediaListeners.set(cb, cb);
      },
      removeListener: (cb: () => void) => {
        mediaListeners.delete(cb);
      },
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        const wrapped = () => {
          if (typeof cb === 'function') {
            cb(new Event('change'));
          } else {
            cb.handleEvent(new Event('change'));
          }
        };
        mediaListeners.set(cb, wrapped);
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        mediaListeners.delete(cb);
      },
      dispatchEvent: () => false
    })) as unknown as typeof window.matchMedia;

    ({ ConfirmModal } = await import('./ConfirmModal'));
  });

  afterAll(() => {
    mediaListeners.clear();
    window.matchMedia = originalMatchMedia;
    globalThis.requestAnimationFrame = originalRAF;
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setReducedMotionPreference(false);
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => root.unmount());
    container.remove();
    // 切换真实/模拟时钟前先排空 motion-dom 帧批处理器的尾帧（重置 runNextFrame），
    // 避免上一个用例遗留的 rAF 挂起导致下一个用例跨时钟模式时 wake() 不触发。
    if (vi.isFakeTimers()) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(32);
      });
    } else {
      await act(async () => {
        await new Promise<void>((resolve) => {
          originalRAF.call(globalThis, () => resolve());
        });
      });
    }
    setReducedMotionPreference(false);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('真实时钟：入场完成后关闭可平滑退场并彻底卸载，且零 act 告警', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <ConfirmModal
          open
          title="确认删除"
          description="将删除选定资源。"
          danger
          onConfirm={() => {}}
          onCancel={onCancel}
        />
      );
    });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 推进多帧让入场动画完成（ConfirmModal 面板入场 180ms）
    for (let i = 0; i < 14; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        });
      });
    }

    // 发出关闭信号：open 转为 false
    await act(async () => {
      root.render(
        <ConfirmModal
          open={false}
          title="确认删除"
          description="将删除选定资源。"
          danger
          onConfirm={() => {}}
          onCancel={onCancel}
        />
      );
    });

    await waitForAlertDialogUnmount();
    const actWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === 'string' && arg.includes('act('))
    );
    expect(actWarnings).toHaveLength(0);
  });

  it('真实时钟：首帧未完成即立刻关闭也能干净卸载，且零 act 告警', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await act(async () => {
      root.render(
        <ConfirmModal
          open
          title="即时关闭"
          description="打开后立刻关闭。"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <ConfirmModal
          open={false}
          title="即时关闭"
          description="打开后立刻关闭。"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    });

    await waitForAlertDialogUnmount();
    const actWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === 'string' && arg.includes('act('))
    );
    expect(actWarnings).toHaveLength(0);
  });

  it('模拟时钟：区分关闭信号、退场动画中段（+50ms 仍在 DOM）与超时后彻底卸载（>180ms）', async () => {
    vi.useFakeTimers();

    await act(async () => {
      root.render(
        <ConfirmModal
          open
          title="模拟时钟退场"
          description="验证退场时序。"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 先推进模拟时钟完成入场动画，确认面板已完全显现（opacity=1）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const enteredPanel = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(enteredPanel).not.toBeNull();
    expect(enteredPanel?.style.opacity).toBe('1');

    // 1. 发出关闭信号：AnimatePresence 保持挂载进入退场动画
    await act(async () => {
      root.render(
        <ConfirmModal
          open={false}
          title="模拟时钟退场"
          description="验证退场时序。"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 2. 退场动画中段（+50ms，小于 180ms 面板退场时长）：节点仍在 DOM 中且透明度已开始下降
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const exitingPanel = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(exitingPanel).not.toBeNull();
    expect(Number(exitingPanel?.style.opacity)).toBeLessThan(1);

    // 3. 推进超过 180ms 退场时长：动画完成并彻底卸载
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('减少动效（prefers-reduced-motion）：首帧直接呈显并在关闭后单帧卸载，无需等待 180ms 退场动画', async () => {
    // 拦截 framer-motion 在 dev 模式下对 Reduced Motion 的预期提示，避免污染测试 stderr
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setReducedMotionPreference(true);

    await act(async () => {
      root.render(
        <ConfirmModal
          open
          title="减少动效"
          description="关闭时应直接卸载。"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    });
    const panel = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(panel).not.toBeNull();
    // 证实 shouldReduceMotion 真实生效：initial={false} 首帧直接呈现 opacity: 1 而非 0
    expect(panel?.style.opacity).toBe('1');

    await act(async () => {
      root.render(
        <ConfirmModal
          open={false}
          title="减少动效"
          description="关闭时应直接卸载。"
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    });

    // duration: 0 在单帧提交内即可完成卸载，无需等待 180ms 退场动画
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    // 仅允许 framer-motion 自身的 Reduced Motion dev 提示（若首次触发）
    const unexpectedWarns = warnSpy.mock.calls.filter(
      (args) => !args.some((arg) => typeof arg === 'string' && arg.includes('Reduced Motion'))
    );
    expect(unexpectedWarns).toHaveLength(0);
  });

  it('边界/反例：异步 onConfirm 进行中锁定取消/遮罩/Esc，失败后恢复态；requireType 校验与打开聚焦/关闭焦点还原', async () => {
    let rejectConfirm!: (reason?: unknown) => void;
    const pendingPromise = new Promise<void>((_resolve, reject) => {
      rejectConfirm = reject;
    });
    const onConfirm = vi.fn(() => pendingPromise);
    const onCancel = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="trigger-btn" onClick={() => setOpen(true)}>
            打开确认框
          </button>
          <ConfirmModal
            open={open}
            title="危险操作"
            description="请输入确认口令后继续。"
            confirmText="确认执行"
            cancelText="取消"
            danger
            requireType="DELETE"
            onConfirm={onConfirm}
            onCancel={() => {
              onCancel();
              setOpen(false);
            }}
          />
        </div>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-testid="trigger-btn"]')!;
    triggerBtn.focus();
    expect(document.activeElement).toBe(triggerBtn);

    await act(async () => {
      triggerBtn.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();

    const confirmBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '确认执行'
    )!;
    const cancelBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '取消'
    )!;
    const typeInput = dialog.querySelector<HTMLInputElement>('#confirm-modal-type-input')!;

    // 等待 ConfirmModal 打开后 50ms 自动聚焦定时器生效，先证实焦点确实已离开触发按钮进入弹窗输入框
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(document.activeElement).toBe(typeInput);
    });
    expect(document.activeElement).not.toBe(triggerBtn);

    // requireType 未精确匹配时确认按钮禁用，点击不会触发 onConfirm
    expect(confirmBtn.disabled).toBe(true);
    setInputValue(typeInput, 'DELET');
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(0);

    // 精确输入后启用并触发异步 onConfirm
    setInputValue(typeInput, 'DELETE');
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // 异步进行中：弹窗保持打开、aria-busy="true"，阻止 Esc / 遮罩 / 取消按钮
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(confirmBtn.getAttribute('aria-busy')).toBe('true');
    expect(confirmBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);

    const backdrop = dialog.previousElementSibling as HTMLElement | null;
    expect(backdrop).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      backdrop!.click();
      cancelBtn.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(0);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 异步拒绝：不崩溃、清除 aria-busy 并恢复可取消状态
    await act(async () => {
      rejectConfirm(new Error('network failed'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(confirmBtn.getAttribute('aria-busy')).toBeNull();
    expect(cancelBtn.disabled).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 取消关闭：触发 onCancel、证实焦点真实从弹窗内还原回 triggerBtn，并彻底卸载确认框
    expect(document.activeElement).toBe(typeInput);
    await act(async () => {
      cancelBtn.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(triggerBtn);
    await waitForAlertDialogUnmount();
  });
});
