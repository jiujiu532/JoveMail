import { useEffect, useRef } from 'react';
import { LayoutGroup, motion, useReducedMotion, type Transition } from 'framer-motion';
import { CircleHelp, LayoutGrid, PanelLeftClose, PanelLeftOpen, Shield } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useText } from '../../locales';
import { clearPendingGetRequests, type User } from '../../api';
import { navigatePublic } from '../../lib/publicNav';
import { useAppStore, type Page } from '../../store';
import { mailPlaneNavFlags, useMailPlanes } from '../../hooks/useMailPlanes';
import { AppLogo } from '../shared/AppLogo';
import {
  findHubByPage,
  getConsoleNavSections,
  modeOfPage,
  type ConsoleMode,
  type NavItem,
} from './navArchitecture';

import { canOpenAdminPage } from '../../features/admin/permissions';
import { firstAdminPage } from './navArchitecture';

const modes: ConsoleMode[] = ['workspace', 'admin'];

export function Sidebar({
  user,
  visiblePage,
  forbiddenRoute = false,
}: {
  user: User;
  visiblePage: Page;
  forbiddenRoute?: boolean;
}) {
  const {
    setPage,
    switchConsoleMode,
    sidebarCollapsed,
    mobileSidebarOpen,
    closeMobileSidebar,
    toggleSidebar,
  } = useAppStore(
    useShallow((s) => ({
      setPage: s.setPage,
      switchConsoleMode: s.switchConsoleMode,
      sidebarCollapsed: s.sidebarCollapsed,
      mobileSidebarOpen: s.mobileSidebarOpen,
      closeMobileSidebar: s.closeMobileSidebar,
      toggleSidebar: s.toggleSidebar,
    }))
  );
  const text = useText();
  const mailPlanes = useMailPlanes();
  const mode = modeOfPage(visiblePage);
  const { mainGroups, footerItems } = getConsoleNavSections(
    user,
    mode,
    text,
    mailPlaneNavFlags(mailPlanes.data)
  );
  const activePage = forbiddenRoute
    ? null
    : (findHubByPage(visiblePage, text, user)?.tabs[0]?.page ?? visiblePage);
  const adminHome = firstAdminPage(user);
  const homePage: Page = mode === 'admin' && adminHome ? adminHome : 'dashboard';
  const changeMode = (next: ConsoleMode) => {
    if (next === 'admin' && adminHome && !canOpenAdminPage(user, useAppStore.getState().lastAdminPage)) {
      setPage(adminHome);
      return;
    }
    switchConsoleMode(next);
  };
  const visuallyCollapsed = sidebarCollapsed && !mobileSidebarOpen;
  const sidebarTitle = visuallyCollapsed ? text.nav.expandSidebar : text.nav.collapseSidebar;
  const pillTransition: Transition = useReducedMotion()
    ? { duration: 0 }
    : { type: 'spring', stiffness: 460, damping: 34, mass: 0.72 };

  // 以通过权限和草稿守卫的页面为准，取消跳转时不收起抽屉或切换视角。
  const previousPage = useRef(visiblePage);
  useEffect(() => {
    if (mobileSidebarOpen && previousPage.current !== visiblePage) closeMobileSidebar();
    previousPage.current = visiblePage;
  }, [visiblePage, mobileSidebarOpen, closeMobileSidebar]);

  const renderModeControl = () => {
    if (visuallyCollapsed) {
      const workspace = mode === 'workspace';
      const title = workspace ? text.navMode.switchToAdmin : text.navMode.switchToWorkspace;
      const Icon = workspace ? LayoutGrid : Shield;
      return (
        <button
          type="button"
          className="sidebar-mode-quick"
          title={title}
          aria-label={title}
          onClick={() => changeMode(workspace ? 'admin' : 'workspace')}
        >
          <Icon size={17} aria-hidden="true" />
        </button>
      );
    }

    return modes.map((option) => {
      const Icon = option === 'workspace' ? LayoutGrid : Shield;
      return (
        <button
          key={option}
          type="button"
          className="sidebar-mode-option"
          aria-pressed={option === mode}
          onClick={() => {
            if (option !== mode || forbiddenRoute) changeMode(option);
            else if (mobileSidebarOpen) closeMobileSidebar();
          }}
        >
          {option === mode && (
            <motion.span
              layoutId="sidebar-mode-pill"
              className="sidebar-mode-pill"
              aria-hidden="true"
              transition={pillTransition}
            />
          )}
          <Icon size={13} className="sidebar-mode-icon" aria-hidden="true" />
          <span>{text.navMode[option]}</span>
        </button>
      );
    });
  };

  const renderItem = ({ page, label, icon: Icon }: NavItem) => {
    const active = page === activePage;
    return (
      <button
        key={page}
        className={`nav-item ${active ? 'nav-item-active' : ''}`}
        type="button"
        data-nav-page={page}
        onClick={() => {
          if (forbiddenRoute || page !== visiblePage) setPage(page);
          else if (mobileSidebarOpen) closeMobileSidebar();
        }}
        title={visuallyCollapsed ? label : undefined}
        aria-label={visuallyCollapsed ? label : undefined}
        aria-current={active ? 'page' : undefined}
      >
        {active && (
          <motion.span
            layoutId="sidebar-active-pill"
            className="nav-active-pill"
            aria-hidden="true"
            transition={pillTransition}
          />
        )}
        <Icon size={16} aria-hidden="true" />
        <span className="sidebar-label nav-item-text">{label}</span>
      </button>
    );
  };

  return (
    <>
      {mobileSidebarOpen && (
        <button
          className="sidebar-overlay"
          type="button"
          aria-label={text.nav.collapseSidebar}
          onClick={closeMobileSidebar}
        />
      )}
      <div className="sidebar-shell">
        <aside
          className={`sidebar ${visuallyCollapsed ? 'sidebar-collapsed' : ''} ${mobileSidebarOpen ? 'sidebar-mobile-open' : 'sidebar-mobile-closed'}`}
        >
          <nav className="sidebar-inner" aria-label={text.nav.subtitle}>
            <div className="sidebar-header">
              {visuallyCollapsed ? (
                <button
                  type="button"
                  className="sidebar-collapsed-toggle"
                  title={text.nav.expandSidebar}
                  aria-label={text.nav.expandSidebar}
                  onClick={toggleSidebar}
                >
                  <span className="sidebar-collapsed-logo" aria-hidden="true">
                    <span className="sidebar-brand-mark">
                      <AppLogo variant="glyph" />
                    </span>
                  </span>
                  <span className="sidebar-collapsed-expand" aria-hidden="true">
                    <PanelLeftOpen size={17} />
                  </span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="sidebar-brand"
                    aria-label="JoveMail"
                    onClick={() => {
                      if (forbiddenRoute || homePage !== visiblePage) setPage(homePage);
                      else if (mobileSidebarOpen) closeMobileSidebar();
                    }}
                  >
                    <span className="sidebar-brand-mark" aria-hidden="true">
                      <AppLogo variant="glyph" />
                    </span>
                    <span className="sidebar-brand-name">JoveMail</span>
                  </button>
                  <button
                    type="button"
                    className="sidebar-collapse-btn"
                    title={text.nav.collapseSidebar}
                    aria-label={text.nav.collapseSidebar}
                    onClick={() => (mobileSidebarOpen ? closeMobileSidebar() : toggleSidebar())}
                  >
                    <PanelLeftClose size={17} aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
            <LayoutGroup id="console-sidebar-nav">
              {adminHome && (
                <div className="sidebar-mode-switcher" data-mode={mode}>
                  {renderModeControl()}
                </div>
              )}
              <motion.div className="sidebar-nav" layoutScroll>
                {mainGroups.map((group) => (
                  <div className="sidebar-nav-group" key={group.title}>
                    {mode === 'workspace' && (
                      <div className="sidebar-group-title">
                        <span className="sidebar-group-title-text">{group.title}</span>
                      </div>
                    )}
                    <div className="sidebar-nav-items">{group.items.map(renderItem)}</div>
                  </div>
                ))}
              </motion.div>
              {footerItems.length > 0 && (
                <div className="sidebar-footer">
                  <div className="sidebar-group-title">
                    <span className="sidebar-group-title-text">{text.navGroup.support}</span>
                  </div>
                  <div className="sidebar-nav-items">
                    <button
                      type="button"
                      className="nav-item"
                      title={visuallyCollapsed ? text.publicNav.faq : undefined}
                      aria-label={visuallyCollapsed ? text.publicNav.faq : undefined}
                      onClick={() => {
                        if (!navigatePublic('/faq')) return;
                        if (mobileSidebarOpen) closeMobileSidebar();
                        clearPendingGetRequests();
                      }}
                    >
                      <CircleHelp className="nav-icon" size={16} aria-hidden="true" />
                      <span className="nav-label sidebar-label">{text.publicNav.faq}</span>
                    </button>
                    {footerItems.map(renderItem)}
                  </div>
                </div>
              )}
            </LayoutGroup>
          </nav>
          <button
            className="sidebar-rail"
            type="button"
            title={sidebarTitle}
            aria-label={sidebarTitle}
            onClick={toggleSidebar}
          />
        </aside>
      </div>
    </>
  );
}
