import { LayoutGroup, motion, useReducedMotion } from 'framer-motion';
import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useAppStore, type Page } from '../../store';
import type { NavHub } from './navArchitecture';
import '../../styles/console-hub.css';

type ConsoleHubHeaderProps = {
  hub: NavHub;
  activePage: Page;
};

export function ConsoleHubHeader({ hub, activePage }: ConsoleHubHeaderProps) {
  const setPage = useAppStore((state) => state.setPage);
  const reduceMotion = useReducedMotion();
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const Icon = hub.icon;

  useLayoutEffect(() => {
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
  }, [activePage, reduceMotion]);

  function selectTab(page: Page) {
    if (page === activePage) return;
    setPage(page);
    // 草稿守卫取消了跳转时，点击产生的焦点也要回到原页签。
    if (useAppStore.getState().page !== page) activeRef.current?.focus();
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
    selectTab(tabs[next].page);
  }

  return (
    <header className="console-hub-header">
      <h1>
        <Icon size={19} aria-hidden="true" />
        {hub.label}
      </h1>
      <LayoutGroup id={hub.id}>
        <motion.div
          ref={listRef}
          className="console-hub-tabs"
          role="tablist"
          aria-label={hub.label}
          layoutScroll
        >
          {hub.tabs.map(({ page, label }, index) => {
            const selected = page === activePage;
            return (
              <button
                key={page}
                ref={selected ? activeRef : undefined}
                type="button"
                className="console-hub-tab"
                id={`console-hub-tab-${page}`}
                role="tab"
                aria-selected={selected}
                aria-controls="console-hub-panel"
                tabIndex={selected ? 0 : -1}
                onClick={() => selectTab(page)}
                onKeyDown={(event) => handleKeyDown(event, index)}
              >
                {label}
                {selected && (
                  <motion.span
                    aria-hidden="true"
                    className="console-hub-underline"
                    layoutId={reduceMotion ? undefined : 'hub-tab-underline'}
                    transition={{ type: 'spring', stiffness: 460, damping: 34, mass: 0.72 }}
                  />
                )}
              </button>
            );
          })}
        </motion.div>
      </LayoutGroup>
    </header>
  );
}
