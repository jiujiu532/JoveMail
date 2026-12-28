import { useLayoutEffect } from 'react';
import { resolveLegacyLocation } from '../lib/legacyRouteAdapter';
import { PUBLIC_NAV_EVENT } from '../lib/publicNav';
import { normalizePathname, pageToStandardPath } from '../lib/routeCatalog';
import { getAppRouterBridge } from '../lib/routerBridge';
import { preserveHistoryEntryKey } from '../lib/searchPrivacy';
import { browserNavigation, consoleLocation, trackHistoryPosition } from '../store';

type TraverseEvent = Event & {
  navigationType: string;
  destination: { sameDocument: boolean; url: string };
};

/**
 * 计算 URL 的规范页面身份，用于区分「同页筛选/翻页」与「跨页离开」：
 * - 标准路径按规范 pathname 比较（查询参数变化不算离页）
 * - 旧 Hash（含 `#/admin?tab=dns` 与 `#/admin?tab=dns?x=1`）先通过同一套解析器折算到目标标准路径
 */
function canonicalRouteIdentity(url: URL, runtimeHashChange = false): string {
  const pathname = normalizePathname(url.pathname);
  if (url.hash.startsWith('#/')) {
    const legacy = resolveLegacyLocation(
      {
        pathname,
        search: url.search,
        hash: url.hash,
      },
      { runtimeHashChange }
    );
    if (legacy.kind === 'normalize') {
      const normalizedUrl = new URL(legacy.href, url.origin);
      return normalizePathname(normalizedUrl.pathname);
    }
    if (legacy.kind === 'invalid-public') {
      return legacy.pathname;
    }
  }
  // 仅在站点根 `/` 的无斜线旧控制台片段（如 `/#orders`）才通过 consoleLocation 折算；
  // 标准子路径（如 D01-D04 `/app/batch-review/new`、`/admin/dns-providers/9`）保留自身规范 pathname，
  // 防止离页返回主列表时被错误折叠成「同页」。
  if (pathname === '/') {
    const consoleLoc = consoleLocation(url);
    if (consoleLoc && !consoleLoc.unknown) {
      return pageToStandardPath(consoleLoc.page);
    }
  }
  return pathname;
}

function isRuntimeLegacyHashMutation(fromUrl: URL, toUrl: URL): boolean {
  return (
    normalizePathname(toUrl.pathname) === normalizePathname(fromUrl.pathname) &&
    toUrl.hash.startsWith('#/') &&
    toUrl.hash !== fromUrl.hash
  );
}

const APPROVED_IDENTITY_TTL_MS = 500;

export function useDirtyNavigationGuard(enabled: boolean, message: string) {
  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const navigation = browserNavigation();
    const routerBridge = getAppRouterBridge();
    let lastUrl = new URL(window.location.href);
    let lastHistoryLength = window.history.length;
    let lastPosition = routerBridge ? 0 : trackHistoryPosition();
    let restoring = false;
    let restoringTargetHref = '';
    let restoringNeedsHashChange = false;
    let restoringClearTimer: number | null = null;
    // 经由 `jovemail:before-page-change` 或 `popstate` 已确认放行的规范目标身份（消费一次且限期自动失效），
    // 既防止同步双弹窗，又避免异步离页（如登出接口失败）未卸载时永久豁免后续确认。
    let approvedIdentity: string | null = null;
    let approvedClearTimer: number | null = null;

    const clearApproved = () => {
      approvedIdentity = null;
      if (approvedClearTimer !== null) {
        window.clearTimeout(approvedClearTimer);
        approvedClearTimer = null;
      }
    };

    const approveIdentity = (identity: string) => {
      clearApproved();
      approvedIdentity = identity;
      approvedClearTimer = window.setTimeout(() => {
        clearApproved();
      }, APPROVED_IDENTITY_TTL_MS);
    };

    const clearRestoring = () => {
      restoring = false;
      restoringTargetHref = '';
      restoringNeedsHashChange = false;
      if (restoringClearTimer !== null) {
        window.clearTimeout(restoringClearTimer);
        restoringClearTimer = null;
      }
    };

    const rollbackRuntimeHashMutation = (
      fromUrl: URL,
      routerState: unknown,
      knownPushed: boolean
    ) => {
      // window.location.hash = '#/... ' 会向浏览器历史栈压入一条 state 为 null/undefined 的新记录：
      // 优先通过 history.back() 退回原历史项，完整保留 __TSR_index 与 jovemailEntryKey 且不留冗余栈项；
      // 若未产生新栈项（如 replaceState + 手动触发 hashchange），则用 routerBridge 的完整 state 原地 replaceState 恢复。
      const pushedNullStateEntry =
        knownPushed ||
        (window.history.length > lastHistoryLength &&
          (window.history.state === null || window.history.state === undefined));
      if (pushedNullStateEntry) {
        restoring = true;
        restoringTargetHref = fromUrl.href;
        restoringNeedsHashChange = true;
        if (restoringClearTimer !== null) window.clearTimeout(restoringClearTimer);
        restoringClearTimer = window.setTimeout(() => {
          clearRestoring();
        }, 200);
        window.history.back();
        return;
      }
      const restoredState = preserveHistoryEntryKey(routerState);
      window.history.replaceState(restoredState, document.title, fromUrl.href);
    };

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };

    const confirmBetween = (
      fromUrl: URL,
      toUrl: URL,
      options: { runtimeHashChange?: boolean; rememberLastUrl?: boolean } = {}
    ) => {
      const fromId = canonicalRouteIdentity(fromUrl, false);
      const toId = canonicalRouteIdentity(toUrl, options.runtimeHashChange ?? false);
      if (toUrl.href === fromUrl.href || fromId === toId) {
        if (options.rememberLastUrl) lastUrl = toUrl;
        return true;
      }
      if (approvedIdentity && approvedIdentity === toId) {
        clearApproved();
        if (options.rememberLastUrl) lastUrl = toUrl;
        return true;
      }
      if (!window.confirm(message)) return false;
      if (options.rememberLastUrl) lastUrl = toUrl;
      return true;
    };

    // 真实 TanStack Router 运行期：仅在 router 真正提交新位置后更新 lastUrl 与历史长度基线
    const unsubscribeRouter = routerBridge?.history.subscribe(({ location }) => {
      const committedUrl = new URL(location.href, window.location.origin);
      lastUrl = committedUrl;
      lastHistoryLength = window.history.length;
      if (approvedIdentity && normalizePathname(committedUrl.pathname) === approvedIdentity) {
        clearApproved();
      }
    });

    // 接入 router.history.block，直接比较 currentLocation 与 nextLocation，彻底拦住 Back/Forward/<Link>/navigate
    // 若同 pathname 下出现运行期旧控制台 Hash（如 `#/pricing`），按 runtimeHashChange: true 计算目标身份并弹出确认
    const unblockRouter = routerBridge
      ? routerBridge.history.block({
          enableBeforeUnload: false,
          blockerFn: ({ currentLocation, nextLocation }) => {
            const currentUrl = new URL(currentLocation.href, window.location.origin);
            const nextUrl = new URL(nextLocation.href, window.location.origin);
            const runtimeHashChange = isRuntimeLegacyHashMutation(currentUrl, nextUrl);
            const allowed = confirmBetween(currentUrl, nextUrl, {
              runtimeHashChange,
              rememberLastUrl: false,
            });
            if (allowed && runtimeHashChange) {
              approveIdentity(canonicalRouteIdentity(nextUrl, true));
            }
            return !allowed;
          },
        })
      : undefined;

    const handleTraverse = (event: Event) => {
      // 当 TanStack Router 处于激活态，浏览器后退/前进统一交给 router.history.block，避免重复弹窗
      if (routerBridge) return;
      const { navigationType, destination } = event as TraverseEvent;
      if (restoring || !event.cancelable || navigationType !== 'traverse' || !destination.sameDocument) return;
      if (!confirmBetween(lastUrl, new URL(destination.url), { rememberLastUrl: true })) {
        event.preventDefault();
      }
    };

    const handleNavigation = (event: Event) => {
      const target =
        event.type === 'jovemail:before-page-change' ? (event as CustomEvent<string>).detail : '';
      const nextUrl = new URL(target || window.location.href, window.location.href);
      const request = Boolean(target);

      if (restoring) {
        if (request) event.preventDefault();
        event.stopImmediatePropagation();
        const atTarget = !request && nextUrl.href === (restoringTargetHref || lastUrl.href);
        if (atTarget) {
          if (event.type === 'hashchange' || !restoringNeedsHashChange) {
            clearRestoring();
          }
        }
        return;
      }

      if (event.type === PUBLIC_NAV_EVENT) {
        lastUrl = nextUrl;
        lastHistoryLength = window.history.length;
        if (!routerBridge) lastPosition = trackHistoryPosition();
        return;
      }

      // 同页查询参数变更不视为离页
      if (event.type === 'jovemail:hash-search-change') {
        lastUrl = nextUrl;
        lastHistoryLength = window.history.length;
        if (!routerBridge) lastPosition = trackHistoryPosition(event);
        return;
      }

      const isPopState = event.type === 'popstate';
      const isHashChange = event.type === 'hashchange';

      if (routerBridge) {
        const fromUrl = new URL(routerBridge.history.location.href, window.location.origin);

        // 真实浏览器/jsdom 执行 `window.location.hash = '#/pricing'` 会连续触发 popstate(state=null) + hashchange：
        // 若放给 @tanstack/history 的 onPushPopEvent，它会把 null state 伪造成 __TSR_index=0 并计算错方向的 delta！
        // 因此仅对「同 pathname + 新 `#/...` Hash + state 缺失」的运行期 Hash 赋值在捕获阶段一次性拦截；
        // 普通有状态 Back/Forward popstate 仍直接放行交由 router.history.block 处理，绝不提前覆写 lastUrl。
        if (isPopState) {
          const isNullStateHashAssignment =
            (window.history.state === null || window.history.state === undefined) &&
            isRuntimeLegacyHashMutation(fromUrl, nextUrl);
          if (!isNullStateHashAssignment) {
            return;
          }
          event.stopImmediatePropagation();
          if (confirmBetween(fromUrl, nextUrl, { runtimeHashChange: true, rememberLastUrl: false })) {
            approveIdentity(canonicalRouteIdentity(nextUrl, true));
            return;
          }
          rollbackRuntimeHashMutation(fromUrl, routerBridge.history.location.state, true);
          return;
        }

        if (confirmBetween(fromUrl, nextUrl, { runtimeHashChange: isHashChange, rememberLastUrl: false })) {
          if (request || isHashChange) {
            approveIdentity(canonicalRouteIdentity(nextUrl, isHashChange));
          }
          return;
        }

        event.stopImmediatePropagation();
        if (request) {
          event.preventDefault();
          return;
        }
        if (isHashChange) {
          rollbackRuntimeHashMutation(fromUrl, routerBridge.history.location.state, false);
        }
        return;
      }

      // 以下仅用于未挂载 TanStack Router 的独立组件单测兼容路径
      const rememberOnApproval = !request || target.startsWith('#') || target.startsWith('/');
      if (confirmBetween(lastUrl, nextUrl, { runtimeHashChange: isHashChange, rememberLastUrl: rememberOnApproval })) {
        if (!request) lastPosition = trackHistoryPosition(event);
        return;
      }

      event.stopImmediatePropagation();
      if (request) {
        event.preventDefault();
        return;
      }

      const position = navigation?.currentEntry?.index ?? window.history.state?.jovemailPosition;
      if (typeof position === 'number' && position !== lastPosition) {
        restoring = true;
        restoringTargetHref = lastUrl.href;
        window.history.go(lastPosition - position);
      } else {
        trackHistoryPosition();
        window.history.pushState(null, '', lastUrl.href);
        lastPosition = trackHistoryPosition();
      }
    };

    const events = [
      'jovemail:before-page-change',
      PUBLIC_NAV_EVENT,
      'popstate',
      'hashchange',
      'jovemail:hash-search-change',
    ];
    navigation?.addEventListener('navigate', handleTraverse);
    window.addEventListener('beforeunload', handleBeforeUnload);
    for (const type of events) window.addEventListener(type, handleNavigation, true);

    return () => {
      clearApproved();
      clearRestoring();
      unblockRouter?.();
      unsubscribeRouter?.();
      navigation?.removeEventListener('navigate', handleTraverse);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      for (const type of events) window.removeEventListener(type, handleNavigation, true);
    };
  }, [enabled, message]);
}
