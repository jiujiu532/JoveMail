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

export async function runDeleteEffect(target: HTMLElement | null | undefined, options?: DissolveOptions) {
  if (!target || !target.isConnected) return;
  try {
    const { dissolveElement } = await import('./dissolve');
    await dissolveElement(target, { duration: 400, blockSize: 4, direction: 'out', ...options });
  } catch {
    target.style.visibility = 'hidden';
  }
}

export async function runDeleteContainerEffect(target: HTMLElement | null | undefined, options?: DissolveOptions) {
  if (!target || !target.isConnected) return;
  try {
    const { dissolveContainer } = await import('./dissolve');
    await dissolveContainer(target, { duration: 500, blockSize: 5, ...options });
  } catch {
    target.style.visibility = 'hidden';
  }
}
