import type { MouseEvent as ReactMouseEvent } from 'react';
import { flushSync } from 'react-dom';
import type { ThemeMode } from '../store';

function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

export function resolveTheme(mode: ThemeMode) {
  if (mode === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return mode;
}

export function syncThemeColorMeta(resolved: 'light' | 'dark') {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = resolved === 'dark' ? '#0f1013' : '#f5f0e6';
  }
}

export function animateThemeSwitch(
  event: ReactMouseEvent<HTMLElement> | null | undefined,
  nextMode: ThemeMode,
  setTheme: (theme: ThemeMode) => void,
) {
  // 键盘触发（如命令面板）或无坐标事件时，回退至右上角顶栏位置
  const hasPointerCoords = Boolean(event && (event.clientX !== 0 || event.clientY !== 0));
  const x = hasPointerCoords && event ? event.clientX : Math.max(window.innerWidth - 72, 24);
  const y = hasPointerCoords && event ? event.clientY : 24;
  const root = document.documentElement;
  const nextTheme = resolveTheme(nextMode);
  const currentTheme = root.classList.contains('dark') ? 'dark' : 'light';
  const applyTheme = () => {
    root.classList.toggle('dark', nextTheme === 'dark');
    syncThemeColorMeta(nextTheme);
    setTheme(nextMode);
  };

  if (nextTheme === currentTheme) {
    setTheme(nextMode);
    return;
  }

  if (prefersReducedMotion()) {
    flushSync(applyTheme);
    return;
  }

  // 半径额外过冲 4%，防止最远对角线出现残余毛边
  const endRadius =
    Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y)) * 1.04;

  root.style.setProperty('--theme-x', `${x}px`);
  root.style.setProperty('--theme-y', `${y}px`);
  root.style.setProperty('--theme-radius', `${endRadius}px`);

  const cleanup = () => {
    root.classList.remove('theme-switching');
    root.style.removeProperty('--theme-x');
    root.style.removeProperty('--theme-y');
    root.style.removeProperty('--theme-radius');
  };
  const viewTransition = (
    document as Document & {
      startViewTransition?: (callback: () => void) => { finished: Promise<void> };
    }
  ).startViewTransition?.bind(document);

  if (viewTransition) {
    root.classList.add('theme-switching');
    viewTransition(() => flushSync(applyTheme)).finished.finally(cleanup);
    return;
  }

  const ripple = document.createElement('span');
  ripple.className = 'theme-ripple';
  ripple.style.setProperty('--theme-x', `${x}px`);
  ripple.style.setProperty('--theme-y', `${y}px`);
  ripple.style.setProperty('--theme-radius', `${endRadius}px`);
  ripple.style.background = nextTheme === 'dark' ? '#131519' : '#f5f0e6';
  document.body.appendChild(ripple);
  requestAnimationFrame(() => ripple.classList.add('theme-ripple-active'));
  window.setTimeout(() => flushSync(applyTheme), 200);
  window.setTimeout(() => ripple.remove(), 440);
}
