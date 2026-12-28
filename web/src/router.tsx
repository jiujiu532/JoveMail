import { createBrowserHistory, type RouterHistory } from '@tanstack/history';
import { createRouter } from '@tanstack/react-router';
import { routeTree } from './routeTree.gen';
import { registerAppRouterBridge } from './lib/routerBridge';
import {
  HISTORY_ENTRY_KEY_FIELD,
  preserveHistoryEntryKey,
  readCurrentHistoryEntryKey,
} from './lib/searchPrivacy';

/**
 * 创建唯一的 TanStack Router 实例。
 * 生产环境绑定浏览器 History；测试中可按用例创建独立实例并在卸载时释放。
 */
export function createAppRouter(history?: RouterHistory) {
  const preservedEntryKey =
    !history && typeof window !== 'undefined' ? readCurrentHistoryEntryKey() : null;
  const routerHistory = history ?? createBrowserHistory();
  // @tanstack/history 的 createBrowserHistory 在初始化缺失 __TSR_key 时会覆盖 history.state，
  // 这里立即补回原有 jovemailEntryKey，确保 F5 刷新后 Q7 私密搜索槽可靠恢复。
  if (preservedEntryKey && typeof window !== 'undefined') {
    const currentState =
      window.history.state && typeof window.history.state === 'object'
        ? (window.history.state as Record<string, unknown>)
        : {};
    if (currentState[HISTORY_ENTRY_KEY_FIELD] !== preservedEntryKey) {
      routerHistory.replace(
        routerHistory.location.href,
        { ...currentState, [HISTORY_ENTRY_KEY_FIELD]: preservedEntryKey },
        { ignoreBlocker: true }
      );
      routerHistory.flush();
    }
  }
  return createRouter({
    routeTree,
    history: routerHistory,
    defaultPreload: false,
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: AppRouter;
  }
}

/**
 * 将 TanStack Router 绑定为全局唯一位置所有者。
 * 注意：不在路由器订阅层盲目把未鉴权管理路径投影到 `store.lastAdminPage`；
 * 仅由通过权限校验的 `_workspace.tsx` / `_admin.tsx` 写入投影，防止 403 页面污染记忆落点。
 */
export function bindAppRouter(router: AppRouter): () => void {
  registerAppRouterBridge({
    history: router.history,
    navigateHref: (href, options) => {
      const url = new URL(href, window.location.origin);
      const nextHref = `${url.pathname}${url.search}${url.hash}`;
      const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextHref === currentHref && !options?.state) {
        return;
      }
      if (options?.replace) {
        // 保留当前 jovemailEntryKey，确保 replace 规范化后 Q7 私密搜索槽仍可命中
        const nextState =
          options.state ??
          preserveHistoryEntryKey(router.history.location.state, options.preserveEntryKey);
        router.history.replace(nextHref, nextState, { ignoreBlocker: options.ignoreBlocker });
      } else {
        router.history.push(nextHref, options?.state, { ignoreBlocker: options?.ignoreBlocker });
      }
      // 立即刷盘浏览器历史记录，避免微任务延迟导致同步读取 window.location 滞后
      router.history.flush();
    },
  });

  return () => {
    registerAppRouterBridge(null);
  };
}
