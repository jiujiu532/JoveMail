import { toast } from 'sonner';
import type { DissolveOptions } from './dissolve';
import type { SuccessBurstOptions } from './confetti';

type SuccessFeedbackOptions = SuccessBurstOptions & {
  toast?: boolean;
  burst?: boolean;
};

export function notifySuccess(message: string, options: SuccessFeedbackOptions = {}) {
  // 撒花仅限显式 opt-in 的高潮场景（API Key 创建、OAuth 绑定等一次性时刻）；
  // 常规保存/刷新/复制只弹 toast，避免彩点盖在数据区像渲染故障。
  const { toast: showToast = true, burst = false, ...burstOptions } = options;
  if (showToast) toast.success(message);
  if (burst) {
    void import('./confetti')
      .then(({ launchSuccessBurst }) => launchSuccessBurst({ label: message, ...burstOptions }))
      .catch(() => undefined);
  }
}

const MODAL_OVERLAY_SELECTOR = '.modal-backdrop, .confirm-dialog-panel, .confirm-modal-panel';

function softFadeFallback(target: HTMLElement) {
  if (!target.isConnected) return;
  const prevOpacity = target.style.opacity;
  const prevTransition = target.style.transition;
  target.style.transition = 'opacity 140ms ease';
  target.style.opacity = '0';
  window.setTimeout(() => {
    if (!target.isConnected) return;
    target.style.opacity = prevOpacity;
    target.style.transition = prevTransition;
  }, 600);
}

export async function runDeleteEffect(target: HTMLElement | null | undefined, options?: DissolveOptions) {
  if (!target || !target.isConnected) return;
  try {
    const { dissolveElement } = await import('./dissolve');
    await dissolveElement(target, { duration: 400, blockSize: 4, direction: 'out', ...options });
  } catch {
    // 粒子截图或绘制异常时改走温和淡出并在未卸载时交还样式，避免永久 visibility:hidden 锁死
    softFadeFallback(target);
  }
}

export type DeleteRowsEffectOptions = {
  singleTarget?: HTMLElement | null;
  scope?: ParentNode | null;
  attrName?: string;
  excludeSelector?: string;
  waitForModalExit?: boolean;
  dissolve?: DissolveOptions;
  maxRows?: number;
};

function isVisibleElement(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function hasVisibleModalOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  const overlays = document.querySelectorAll<HTMLElement>(MODAL_OVERLAY_SELECTOR);
  for (const el of overlays) {
    if (isVisibleElement(el)) return true;
  }
  return false;
}

async function waitForModalOverlayExit(maxWaitMs = 180): Promise<void> {
  if (typeof document === 'undefined' || typeof requestAnimationFrame !== 'function') return;

  // 至少让出一帧，使调用方触发的关闭弹窗状态先提交到 DOM
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });

  // 无可见模态遮罩（含 jsdom 0x0 布局环境）时直接放行，不引入额外等待
  if (!hasVisibleModalOverlay()) return;

  const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
  await new Promise<void>((resolve) => {
    let done = false;
    let rafId: number | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.clearTimeout(fallbackTimer);
      resolve();
    };
    const fallbackTimer = window.setTimeout(finish, maxWaitMs + 32);
    const check = () => {
      if (done) return;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (!hasVisibleModalOverlay() || now - start >= maxWaitMs) {
        finish();
        return;
      }
      rafId = requestAnimationFrame(check);
    };
    rafId = requestAnimationFrame(check);
  });
}

/**
 * 统一表格/列表行删除粒子消散动效（对齐 API 密钥删除体验）：
 * - 开播前等待退场中的模态遮罩消失（最长 180ms，每帧轮询提前放行），避免粒子飞在未退场确认框之上；
 * - 单条走 `direction: 'out'` 四散爆破（400ms）；
 * - 批量按可见行快速阶梯向上消散（320ms），兼顾观感与大批量删除性能。
 */
export async function runDeleteRowsEffect(
  rowKeys: ReadonlyArray<string | number>,
  options: DeleteRowsEffectOptions = {}
) {
  if (typeof document === 'undefined' || rowKeys.length === 0) return;

  const {
    singleTarget,
    scope = document,
    attrName = 'data-row-key',
    excludeSelector,
    waitForModalExit = true,
    dissolve,
    maxRows = 12
  } = options;

  if (waitForModalExit) {
    await waitForModalOverlayExit(180);
  } else if (typeof requestAnimationFrame === 'function') {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }

  let targets: HTMLElement[] = [];

  if (
    rowKeys.length === 1 &&
    singleTarget &&
    isVisibleElement(singleTarget) &&
    (!excludeSelector || !singleTarget.closest(excludeSelector))
  ) {
    targets = [singleTarget];
  } else if (scope) {
    const keySet = new Set(rowKeys.map((key) => String(key)));
    const candidates = Array.from(scope.querySelectorAll<HTMLElement>(`[${attrName}]`));
    for (const el of candidates) {
      const value = el.getAttribute(attrName);
      if (!value || !keySet.has(value)) continue;
      if (excludeSelector && el.closest(excludeSelector)) continue;
      if (!isVisibleElement(el)) continue;
      targets.push(el);
      if (targets.length >= maxRows) break;
    }
    // 兜底：若未查到可见尺寸（如测试或特殊容器），单条仍复用 singleTarget
    if (
      targets.length === 0 &&
      rowKeys.length === 1 &&
      singleTarget?.isConnected &&
      (!excludeSelector || !singleTarget.closest(excludeSelector))
    ) {
      targets = [singleTarget];
    }
  }

  if (targets.length === 0) return;

  if (targets.length === 1) {
    await runDeleteEffect(targets[0], { duration: 400, blockSize: 4, direction: 'out', ...dissolve });
    return;
  }

  await Promise.all(
    targets.map(
      (row, index) =>
        new Promise<void>((resolve) => {
          const delay = Math.min(index * 45, 240);
          window.setTimeout(() => {
            void runDeleteEffect(row, {
              duration: 320,
              blockSize: 4,
              direction: 'up',
              ...dissolve
            }).finally(resolve);
          }, delay);
        })
    )
  );
}

export async function runDeleteContainerEffect(target: HTMLElement | null | undefined, options?: DissolveOptions) {
  if (!target || !target.isConnected) return;
  try {
    const { dissolveContainer } = await import('./dissolve');
    await dissolveContainer(target, { duration: 500, blockSize: 5, ...options });
  } catch {
    softFadeFallback(target);
  }
}
