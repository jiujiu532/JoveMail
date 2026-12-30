import { lazy, Suspense, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { User, UserOnboardingStatus } from '../../api';
import { api } from '../../api';
import { useText } from '../../locales';
import { useAppStore, type Page } from '../../store';
import { useShallow } from 'zustand/react/shallow';
import { getAdminPageElement } from '../../features/admin/sectionRegistry';
import { canOpenAdminPage } from '../../features/admin/permissions';
import {
  canonicalNavPath,
  findHubByPath,
  hubTabId,
  isAdminConsolePage,
  shouldShowConsoleHubHeader,
} from './navArchitecture';
import { ConsoleHubHeader } from './ConsoleHubHeader';
import { ConsoleHubContext } from './ConsoleHubContext';
import { isMobileNavigationViewport } from '../../lib/navigationBreakpoint';
import { queryKeys } from '../../lib/queryKeys';
import {
  isAdminStandardPathname,
  normalizePathname,
  pageToStandardPath,
} from '../../lib/routeCatalog';
import { normalizeNicknameInput } from '../../lib/userDisplay';
import { LoadingState, PageTransition } from '../shared';
import { ErrorBoundary } from '../shared/ErrorBoundary';
const Dashboard = lazy(() => import('../../pages/Dashboard').then(m => ({ default: m.Dashboard })));
const InboxPage = lazy(() => import('../../pages/InboxPage').then(m => ({ default: m.InboxPage })));
const BatchReviewPage = lazy(() => import('../../pages/BatchReviewPage').then(m => ({ default: m.BatchReviewPage })));
const ShareLinksPage = lazy(() => import('../../pages/ShareLinksPage').then(m => ({ default: m.ShareLinksPage })));
const DomainManagementPage = lazy(() => import('../../pages/DomainManagementPage').then(m => ({ default: m.DomainManagementPage })));
const ApiKeysFeature = lazy(() => import('../../features/api-keys').then(m => ({ default: m.ApiKeysFeature })));
const WebhooksFeature = lazy(() => import('../../features/webhooks').then(m => ({ default: m.WebhooksFeature })));
const APIDocsPage = lazy(() => import('../../pages/APIDocsPage').then(m => ({ default: m.APIDocsPage })));
const UsersPage = lazy(() => import('../../pages/UsersPage').then(m => ({ default: m.UsersPage })));
const AdminOAuthSettingsPage = lazy(() =>
  import('../../features/admin/pages/AdminOAuthSettingsPage').then(m => ({
    default: m.AdminOAuthSettingsPage,
  }))
);
const AnnouncementsPage = lazy(() => import('../../pages/AnnouncementsPage').then(m => ({ default: m.AnnouncementsPage })));
const ExtractorRulesPage = lazy(() => import('../../pages/ExtractorRulesPage').then(m => ({ default: m.ExtractorRulesPage })));
const AdvancedMailboxesPage = lazy(() => import('../../pages/AdvancedMailboxesPage').then(m => ({ default: m.AdvancedMailboxesPage })));
const ExternalAccountsPage = lazy(() => import('../../pages/ExternalAccountsPage').then(m => ({ default: m.ExternalAccountsPage })));
const FeedbackPage = lazy(() => import('../../pages/FeedbackPage').then(m => ({ default: m.FeedbackPage })));
const RedeemPage = lazy(() => import('../../pages/RedeemPage').then(m => ({ default: m.RedeemPage })));
const PricingPage = lazy(() => import('../../pages/PricingPage').then(m => ({ default: m.PricingPage })));
const BillingPage = lazy(() => import('../../pages/BillingPage').then(m => ({ default: m.BillingPage })));
const DNSProvidersPage = lazy(() => import('../../pages/DNSProvidersPage').then(m => ({ default: m.DNSProvidersPage })));
import { AppFrame } from './AppFrame';
import { AppInset } from './AppInset';
import { Main } from './Main';
import { AdminForbiddenView } from './RouteStateViews';
import { AutomationGuide } from './AutomationGuide';
import { CommandPalette } from './CommandPalette';
import { OnboardingGuide } from './OnboardingGuide';
import { ShortcutsModal } from './ShortcutsModal';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import '../../styles/app-frame.css';
import '../../styles/layout.css';
import '../../styles/notification.css';
import '../../styles/settings.css';

function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export type ConsoleForbiddenState = {
  pathname: string;
  fallbackAdminPath: string | null;
  supplyOnlyInventory?: boolean;
};

export type ConsoleProps = {
  user: User;
  /** 由 TanStack Router 宿主传入的规范路由路径，用于 AppInset 卸载键。 */
  activeRoutePath?: string;
  /** 由 TanStack Router 宿主传入的投影页面标识。 */
  activeRoutePage?: Page;
  /** 是否允许展示既有中心页头（新拆过渡页可设为 false）。 */
  allowHubHeader?: boolean;
  /** 由 TanStack Router 叶子渲染的 <Outlet />。 */
  overrideContent?: ReactNode;
  /** 部分授权管理员访问无权管理页时在管理外壳内渲染 403，不卸载外壳、不发目标请求。 */
  forbiddenState?: ConsoleForbiddenState;
};

export function Console({
  user,
  activeRoutePath,
  activeRoutePage,
  allowHubHeader = true,
  overrideContent,
  forbiddenState,
}: ConsoleProps) {
  const { page, setPage, sidebarCollapsed, toggleSidebar, applySidebarRoleDefault } = useAppStore(
    useShallow((s) => ({
      page: s.page,
      setPage: s.setPage,
      sidebarCollapsed: s.sidebarCollapsed,
      toggleSidebar: s.toggleSidebar,
      applySidebarRoleDefault: s.applySidebarRoleDefault
    }))
  );
  const [tutorialReplayKey, setTutorialReplayKey] = useState(0);
  const [automationGuideReplayKey, setAutomationGuideReplayKey] = useState(0);
  const [onboardingVisible, setOnboardingVisible] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const routedHostMode = overrideContent !== undefined || forbiddenState !== undefined;
  const effectivePage = activeRoutePage ?? page;
  const visiblePage = routedHostMode
    ? effectivePage
    : isAdminConsolePage(effectivePage) && !canOpenAdminPage(user, effectivePage)
      ? 'dashboard'
      : effectivePage;
  const text = useText();
  const resolvedRoutePath = activeRoutePath
    ? normalizePathname(activeRoutePath)
    : pageToStandardPath(visiblePage);
  const canonicalRoutePath = canonicalNavPath(resolvedRoutePath);
  const hub =
    !forbiddenState && allowHubHeader && shouldShowConsoleHubHeader(resolvedRoutePath, text, user)
      ? findHubByPath(resolvedRoutePath, text, user)
      : null;
  const activeHubTab = hub
    ? hub.tabs.find((item) => item.path === canonicalRoutePath) ??
      hub.tabs.find((item) => item.page === visiblePage) ??
      hub.tabs[0]
    : null;
  const hasHubTabs = Boolean(hub && hub.tabs.length > 1);
  const [reviewSelection, setReviewSelection] = useState<{ userId: number; emails: string[] }>();
  const reviewMailboxes = (emails: string[]) => {
    setPage('batch-review');
    if (useAppStore.getState().page === 'batch-review') setReviewSelection({ userId: user.id, emails });
  };
  useEffect(() => {
    if (visiblePage !== 'batch-review' || reviewSelection?.userId !== user.id) setReviewSelection(undefined);
  }, [visiblePage, user.id, reviewSelection]);

  const onboarding = useQuery({
    queryKey: [...queryKeys.userOnboarding, user.id],
    queryFn: () => api<UserOnboardingStatus>('/api/user/onboarding'),
    enabled: true,
    retry: false,
    staleTime: 30_000
  });
  const showTutorialReplay = Boolean(onboarding.data?.enabled);

  useLayoutEffect(() => {
    applySidebarRoleDefault(user.role);
  }, [applySidebarRoleDefault, user.role]);

  useEffect(() => {
    if (!routedHostMode && visiblePage !== page) {
      setPage(visiblePage);
    }
  }, [page, routedHostMode, setPage, visiblePage]);

  useEffect(() => {
    if (normalizeNicknameInput(user.nickname || '')) return;
    const key = `jovemail_nickname_prompt_${user.id}`;
    if (sessionStorage.getItem(key) === '1') return;
    sessionStorage.setItem(key, '1');
    toast.info(text.profile.completeNicknameTitle, {
      description: text.profile.completeNicknameDesc
    });
  }, [text, user.id, user.nickname]);

  // 控制台全局快捷键：⌘K/Ctrl+K 命令面板、⌘B/[ 侧栏折叠、? 快捷键帮助
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const keyLower = event.key.toLowerCase();

      // ⌘K / Ctrl+K 在输入框中也能唤起命令面板
      if (keyLower === 'k' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        setShortcutsOpen(false);
        setCommandPaletteOpen((open) => !open);
        return;
      }

      if (isEditableTarget(event.target)) return;

      // ⌘B / Ctrl+B 切换侧栏
      if (keyLower === 'b' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (isMobileNavigationViewport()) return;
        event.preventDefault();
        toggleSidebar();
        return;
      }

      // 单键 [ 切换侧栏（弹窗未打开时生效）
      if (
        event.key === '[' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !commandPaletteOpen &&
        !shortcutsOpen
      ) {
        if (isMobileNavigationViewport()) return;
        event.preventDefault();
        toggleSidebar();
        return;
      }

      // 单键 ? 打开/关闭快捷键帮助（注意美式键盘需按下 Shift，因此不拦截 shiftKey）
      if (event.key === '?' && !event.metaKey && !event.ctrlKey && !event.altKey && !commandPaletteOpen) {
        event.preventDefault();
        setShortcutsOpen((open) => !open);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commandPaletteOpen, shortcutsOpen, toggleSidebar]);

  const replayTutorial = () => setTutorialReplayKey((key) => key + 1);
  const replayAutomationGuide = () => setAutomationGuideReplayKey((key) => key + 1);

  const insetKey = activeRoutePath ?? visiblePage;
  const content = forbiddenState ? (
    <ErrorBoundary variant="inline">
      <PageTransition className="page-transition-wrapper">
        <AdminForbiddenView
          pathname={forbiddenState.pathname}
          fallbackAdminPath={forbiddenState.fallbackAdminPath}
          supplyOnlyInventory={forbiddenState.supplyOnlyInventory}
        />
      </PageTransition>
    </ErrorBoundary>
  ) : overrideContent !== undefined ? (
    <ErrorBoundary variant="inline">
      <Suspense fallback={<div className="page-transition-wrapper"><LoadingState label={text.common.loading} /></div>}>
        <PageTransition className="page-transition-wrapper">
          {overrideContent}
        </PageTransition>
      </Suspense>
    </ErrorBoundary>
  ) : (
    <ErrorBoundary variant="inline">
      <Suspense fallback={<div className="page-transition-wrapper"><LoadingState label={text.common.loading} /></div>}>
        <PageTransition className="page-transition-wrapper">
          {visiblePage === 'dashboard' && <Dashboard user={user} />}
          {visiblePage === 'inbox' && <InboxPage onReview={reviewMailboxes} />}
          {visiblePage === 'batch-review' && (
            <BatchReviewPage userId={user.id} initialEmails={reviewSelection?.userId === user.id ? reviewSelection.emails : undefined} />
          )}
          {visiblePage === 'advanced-mailboxes' && <AdvancedMailboxesPage />}
          {visiblePage === 'share-links' && <ShareLinksPage />}
          {visiblePage === 'domain-management' && <DomainManagementPage user={user} />}
          {visiblePage === 'external-accounts' && <ExternalAccountsPage />}
          {visiblePage === 'feedback' && <FeedbackPage />}
          {visiblePage === 'api-keys' && <ApiKeysFeature user={user} />}
          {visiblePage === 'webhooks' && <WebhooksFeature />}
          {visiblePage === 'extractor-rules' && <ExtractorRulesPage />}
          {visiblePage === 'dns-providers' && <DNSProvidersPage />}
          {visiblePage === 'pricing' && <PricingPage />}
          {visiblePage === 'billing' && <BillingPage />}
          {visiblePage === 'redeem' && <RedeemPage />}
          {visiblePage === 'api-docs' && <APIDocsPage />}
          {visiblePage === 'users' && <UsersPage currentUser={user} />}
          {visiblePage === 'admin-oauth' && <AdminOAuthSettingsPage />}
          {getAdminPageElement(visiblePage)}
          {visiblePage === 'announcements' && <AnnouncementsPage />}
        </PageTransition>
      </Suspense>
    </ErrorBoundary>
  );

  return (
    <AppFrame collapsed={sidebarCollapsed}>
      <Sidebar
        user={user}
        visiblePage={visiblePage}
        activePath={resolvedRoutePath}
        forbiddenRoute={Boolean(forbiddenState)}
      />
      <div className="app-workspace">
        <Topbar
          page={visiblePage}
          user={user}
          activeRoutePath={resolvedRoutePath}
          forbiddenRoute={Boolean(forbiddenState)}
          onReplayTutorial={replayTutorial}
          onReplayAutomationGuide={replayAutomationGuide}
          onOpenCommandPalette={() => {
            setShortcutsOpen(false);
            setCommandPaletteOpen(true);
          }}
          onOpenShortcuts={() => {
            setCommandPaletteOpen(false);
            setShortcutsOpen(true);
          }}
        />
        <Main>
          {/* 保留管理中心页头，切换子页时键盘焦点和指示器可以连续移动；离开中心或进入平铺工作台立即卸载。 */}
          {hub && (
            <ConsoleHubHeader
              key={`hub:${hub.id}`}
              hub={hub}
              activePage={visiblePage}
              activePath={resolvedRoutePath}
            />
          )}
          {/* 切页时连同滚动容器和 Suspense 旧树一起卸载；同页更新不重置工作区。 */}
          <AppInset key={insetKey}>
            {hub ? (
              <ConsoleHubContext value={true}>
                <div
                  className="console-hub-content"
                  data-in-hub="true"
                  role={hasHubTabs ? 'tabpanel' : undefined}
                  tabIndex={hasHubTabs ? 0 : undefined}
                  id={hasHubTabs ? 'console-hub-panel' : undefined}
                  aria-labelledby={hasHubTabs && activeHubTab ? hubTabId(activeHubTab) : undefined}
                >
                  {content}
                </div>
              </ConsoleHubContext>
            ) : content}
          </AppInset>
        </Main>
      </div>
      <OnboardingGuide user={user} replayKey={tutorialReplayKey} onVisibilityChange={setOnboardingVisible} />
      <AutomationGuide
        enabled={
          !onboardingVisible &&
          (!isAdminStandardPathname(resolvedRoutePath) || automationGuideReplayKey > 0)
        }
        replayKey={automationGuideReplayKey}
      />
      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        user={user}
        activeRoutePath={resolvedRoutePath}
        onOpenShortcuts={() => {
          setCommandPaletteOpen(false);
          setShortcutsOpen(true);
        }}
      />
      <ShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        showTutorialReplay={showTutorialReplay}
        onReplayTutorial={replayTutorial}
        onReplayAutomationGuide={replayAutomationGuide}
      />
    </AppFrame>
  );
}
