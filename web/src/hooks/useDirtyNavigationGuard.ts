import { useLayoutEffect } from 'react';
import { browserNavigation, resolvePageFromHash, trackHistoryPosition } from '../store';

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

    const allow = (url: URL) => {
      // 与 Store 使用同一份别名、编码和参数解析，过滤条件改变不算离页。
      const samePage = url.pathname === lastUrl.pathname &&
        resolvePageFromHash(url.hash).page === resolvePageFromHash(lastUrl.hash).page;
      if (!samePage && !window.confirm(message)) return false;
      // 同一次跳转的 popstate 和 hashchange 不再重复询问。
      lastUrl = url;
      return true;
    };

    const handleTraverse = (event: Event) => {
      const { navigationType, destination } = event as TraverseEvent;
      if (restoring || !event.cancelable || navigationType !== 'traverse' || !destination.sameDocument) return;
      if (!allow(new URL(destination.url))) event.preventDefault();
    };

    const handleNavigation = (event: Event) => {
      const nextUrl = new URL(window.location.href);
      const request = event.type === 'jovemail:before-page-change';
      if (restoring) {
        // 返回草稿页之前，拦住被拒目标随后到达的 hashchange 和并发切页请求。
        if (request) event.preventDefault();
        if (nextUrl.href === lastUrl.href) restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      if (request) nextUrl.hash = (event as CustomEvent<string>).detail;
      if (allow(nextUrl)) {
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
    const events = ['jovemail:before-page-change', 'popstate', 'hashchange', 'jovemail:hash-search-change'];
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
