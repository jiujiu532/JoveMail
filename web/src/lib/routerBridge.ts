import type { RouterHistory } from '@tanstack/history';
import { preserveHistoryEntryKey } from './searchPrivacy';

/**
 * 统一路由桥接器：
 * 让 `store.ts`、`publicNav.ts`、`useDirtyNavigationGuard.ts`、`useTableUrlState.ts`
 * 与唯一位置所有者 TanStack Router 协同工作，避免模块循环依赖，同时兼容独立组件单测。
 */
export interface RouterNavigateOptions {
  replace?: boolean;
  ignoreBlocker?: boolean;
  state?: Record<string, unknown>;
  preserveEntryKey?: string | null;
}

export interface ActiveAppRouterBridge {
  history: RouterHistory;
  navigateHref: (href: string, options?: RouterNavigateOptions) => void;
}

let activeRouterBridge: ActiveAppRouterBridge | null = null;

export function registerAppRouterBridge(bridge: ActiveAppRouterBridge | null): void {
  activeRouterBridge = bridge;
}

export function getAppRouterBridge(): ActiveAppRouterBridge | null {
  return activeRouterBridge;
}

/**
 * 通过唯一路由所有者执行站内导航；若当前未挂载 RouterProvider（如独立组件单测），
 * 则安全退化为标准 History API（严禁写旧 `#/` Hash）。
 */
export function navigateViaRouter(href: string, options: RouterNavigateOptions = {}): void {
  if (typeof window === 'undefined') return;
  if (activeRouterBridge) {
    activeRouterBridge.navigateHref(href, options);
    return;
  }

  const url = new URL(href, window.location.origin);
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (options.replace) {
    const nextState = options.state ?? preserveHistoryEntryKey(window.history.state, options.preserveEntryKey);
    window.history.replaceState(nextState, document.title, next);
  } else {
    const nextState = options.state ?? {
      ...(window.history.state && typeof window.history.state === 'object' ? window.history.state : {}),
      jovemailPosition: undefined,
    };
    window.history.pushState(nextState, document.title, next);
  }
}
