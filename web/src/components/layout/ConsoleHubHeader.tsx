import { LayoutGroup, motion, useReducedMotion } from 'framer-motion';
import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { normalizePathname, pageToStandardPath } from '../../lib/routeCatalog';
import { getAppRouterBridge } from '../../lib/routerBridge';
import { useAppStore, type Page } from '../../store';
import { canonicalNavPath, type NavHub, type NavItem } from './navArchitecture';
import '../../styles/console-hub.css';

function currentRoutePathname(): string {
  if (typeof window === 'undefined') return '/';
  const bridge = getAppRouterBridge();
  return normalizePathname(bridge ? bridge.history.location.pathname : window.location.pathname);
}

type ConsoleHubHeaderProps = {
  hub: NavHub;
  activePage: Page;
  activePath?: string;
};

export function ConsoleHubHeader({ hub, activePage, activePath }: ConsoleHubHeaderProps) {
  const navigatePath = useAppStore((state) => state.navigatePath);
  const reduceMotion = useReducedMotion();
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const resolvedPath = canonicalNavPath(activePath ?? pageToStandardPath(activePage));
  const activeTab =
    hub.tabs.find((item) => item.path === resolvedPath) ??
    hub.tabs.find((item) => item.page === activePage) ??
    hub.tabs[0];
  const showTabBar = hub.tabs.length > 1;

  useLayoutEffect(() => {
    if (!showTabBar) return;
    const list = listRef.current;
    const tab = activeRef.current;
    if (!list || !tab) return;

    // 只在页签栏内跟随焦点，不抢走命令面板或页面表单的焦点。
    if (list.contains(document.activeElement)) tab.focus({ preventScroll: true });
    const centerTab = () => {
      if (list.scrollWidth <= list.clientWidth) return;
      tab.scrollIntoView?.({
        block: 'nearest',
        inline: 'center',
        behavior: reduceMotion ? 'instant' : 'smooth',
      });
    };
    centerTab();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(centerTab);
    observer.observe(list);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [resolvedPath, reduceMotion, showTabBar]);

  function selectTab(tab: NavItem) {
    if (tab.path === resolvedPath && currentRoutePathname() === tab.path) return;
    const moved = navigatePath(tab.path, { fallbackPage: tab.page });
    // 草稿守卫取消了跳转时，点击产生的焦点也要回到原页签。
    if (!moved || currentRoutePathname() !== tab.path) {
      activeRef.current?.focus();
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const { tabs } = hub;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
        next = (index + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    selectTab(tabs[next]);
  }

  return (
    <header className="console-hub-header">
      <div className="console-hub-title-row">
        <h1>{activeTab?.label ?? hub.label}</h1>
      </div>
      {showTabBar && (
        <LayoutGroup id={hub.id}>
          <div className="console-hub-tabs-scroll">
            <motion.div
              ref={listRef}
              className="console-hub-tabs"
              role="tablist"
              aria-label={hub.label}
              layoutScroll
            >
              {hub.tabs.map((tab, index) => {
                const { path, page, label, icon: TabIcon } = tab;
                const selected = path === activeTab?.path;
                return (
                  <button
                    key={path}
                    ref={selected ? activeRef : undefined}
                    type="button"
                    className={`console-hub-tab ${selected ? 'is-active' : ''}`}
                    id={`console-hub-tab-${page}`}
                    data-hub-path={path}
                    role="tab"
                    aria-selected={selected}
                    aria-controls="console-hub-panel"
                    tabIndex={selected ? 0 : -1}
                    onClick={() => selectTab(tab)}
                    onKeyDown={(event) => handleKeyDown(event, index)}
                  >
                    {selected && (
                      <motion.span
                        aria-hidden="true"
                        className="console-hub-active-pill"
                        layoutId={reduceMotion ? undefined : 'hub-tab-pill'}
                        transition={{ type: 'spring', stiffness: 460, damping: 34, mass: 0.72 }}
                      />
                    )}
                    <TabIcon size={15} className="console-hub-tab-icon" aria-hidden="true" />
                    <span className="console-hub-tab-label">{label}</span>
                  </button>
                );
              })}
            </motion.div>
          </div>
        </LayoutGroup>
      )}
    </header>
  );
}
