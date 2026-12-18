import { useLayoutEffect } from 'react';
import { PUBLIC_NAV_EVENT } from '../lib/publicNav';
import { browserNavigation, consoleLocation, trackHistoryPosition } from '../store';

type TraverseEvent = Event & {
  navigationType: string;
  destination: { sameDocument: boolean; url: string };
};

export function useDirtyNavigationGuard(enabled: boolean, message: string) {
  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const navigation = browserNavigation();
    let lastUrl = new URL(window.location.href);
    let lastPosition = trackHistoryPosition();
    let restoring = false;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };

    const allow = (url: URL, remember = true) => {
      // 与 Store 使用同一份别名、编码和参数解析，过滤条件改变不算离页。
      const next = consoleLocation(url);
      const samePage = url.href === lastUrl.href || (
        next && url.pathname === lastUrl.pathname && next.page === consoleLocation(lastUrl)?.page
      );
      if (!samePage && !window.confirm(message)) return false;
      // 同一次跳转的 popstate 和 hashchange 不再重复询问。
      if (remember) lastUrl = url;
      return true;
    };

    const handleTraverse = (event: Event) => {
      const { navigationType, destination } = event as TraverseEvent;
      if (restoring || !event.cancelable || navigationType !== 'traverse' || !destination.sameDocument) return;
      if (!allow(new URL(destination.url))) event.preventDefault();
    };

    const handleNavigation = (event: Event) => {
      const target = event.type === 'jovemail:before-page-change' ? (event as CustomEvent<string>).detail : '';
      const nextUrl = new URL(target || window.location.href, window.location.href);
      const request = Boolean(target);
      if (restoring) {
        // 返回草稿页之前，拦住被拒目标随后到达的 hashchange 和并发切页请求。
        if (request) event.preventDefault();
        if (!request && nextUrl.href === lastUrl.href) restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      // 公开跳转和退出登录要等实际写入历史后再更新位置，失败时仍停留在原草稿。
      if (event.type === PUBLIC_NAV_EVENT) {
        lastUrl = nextUrl;
        lastPosition = trackHistoryPosition();
        return;
      }
      if (allow(nextUrl, !request || target.startsWith('#'))) {
        if (!request) lastPosition = trackHistoryPosition(event);
        return;
      }

      event.stopImmediatePropagation();
      if (request) {
        event.preventDefault();
        return;
      }
      // 不可取消的历史遍历已提交，按位置原路返回，保留被拒的前进或后退目标。
      const position = navigation?.currentEntry?.index ?? window.history.state?.jovemailPosition;
      if (typeof position === 'number' && position !== lastPosition) {
        restoring = true;
        window.history.go(lastPosition - position);
      } else {
        // 未标记的旧记录不能推断方向。另存返回地址，让后退仍可重试原目标。
        trackHistoryPosition();
        window.history.pushState(null, '', lastUrl.href);
        lastPosition = trackHistoryPosition();
      }
    };

    // 捕获阶段先于 Store、App 和表格的普通监听器执行。
    const events = ['jovemail:before-page-change', PUBLIC_NAV_EVENT, 'popstate', 'hashchange', 'jovemail:hash-search-change'];
    navigation?.addEventListener('navigate', handleTraverse);
    window.addEventListener('beforeunload', handleBeforeUnload);
    for (const type of events) window.addEventListener(type, handleNavigation, true);
    return () => {
      navigation?.removeEventListener('navigate', handleTraverse);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      for (const type of events) window.removeEventListener(type, handleNavigation, true);
    };
  }, [enabled, message]);
}
