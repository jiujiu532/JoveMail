import { act } from 'react';
import { expect } from 'vitest';

/**
 * 逐帧推进 requestAnimationFrame 并等待 `[role="alertdialog"]` 彻底从 DOM 卸载。
 *
 * 相比把 `vi.waitFor(...)` 套进 `act(async () => ...)`（在 React 19 下会阻塞
 * `actQueue` 提交导致 `AnimatePresence` 卸载死锁），本辅助函数每帧独立进出 `act`，
 * 并在相邻两个 `act` 之间同步判空（无 `setTimeout(0)` 帧间空隙），既不死锁也不漏出 `act(...)` 警告。
 */
export async function waitForAlertDialogUnmount(maxFrames = 60): Promise<void> {
  for (let frame = 0; frame < maxFrames; frame += 1) {
    if (document.querySelector('[role="alertdialog"]') === null) {
      return;
    }
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });
  }
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
}
