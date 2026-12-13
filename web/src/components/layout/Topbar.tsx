import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleHelp, Github, LogOut, PanelLeftClose, PanelLeftOpen, Search, UserCircle } from 'lucide-react';
import { toast } from 'sonner';
import type { InboxSSEEvent, User, UserOnboardingStatus } from '../../api';
import { api, parseFromAddress, postJSON } from '../../api';
import { roleText, useText } from '../../locales';
import { useAppStore } from '../../store';
import { useShallow } from 'zustand/react/shallow';
import { useBrowserNotification } from '../../hooks/useBrowserNotification';
import { useVisibilityChange } from '../../hooks/useVisibilityChange';
import { MOBILE_NAVIGATION_QUERY, isMobileNavigationViewport } from '../../lib/navigationBreakpoint';
import { clearUserSession } from '../../lib/queryClient';
import { queryKeys } from '../../lib/queryKeys';
import { sseStream } from '../../lib/sse';
import { displayName, displaySubtitle } from '../../lib/userDisplay';
import { AppLogo } from '../shared/AppLogo';
import { UserAvatar } from '../shared';
import { CommandPalette } from './CommandPalette';
import { HeaderVersionCheck } from './HeaderVersionCheck';
import { pageTitle } from './navGroups';
import { NotificationBell } from './NotificationBell';
import { PublicHeaderTools } from './PublicHeaderTools';
import { ShortcutsModal } from './ShortcutsModal';
import { UserProfileDialog } from '../../pages/UserProfileDialog';

export type TopbarProps = {
  user: User;
  onReplayTutorial?: () => void;
  onReplayAutomationGuide?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenShortcuts?: () => void;
};

export function Topbar({
  user,
  onReplayTutorial,
  onReplayAutomationGuide,
  onOpenCommandPalette,
  onOpenShortcuts
}: TopbarProps) {
  const { toggleSidebar, toggleMobileSidebar, closeMobileSidebar, addMailNotification, resetAwayCounts } = useAppStore(
    useShallow((s) => ({
      toggleSidebar: s.toggleSidebar,
      toggleMobileSidebar: s.toggleMobileSidebar,
      closeMobileSidebar: s.closeMobileSidebar,
      addMailNotification: s.addMailNotification,
      resetAwayCounts: s.resetAwayCounts
    }))
  );
  const page = useAppStore((s) => s.page);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileSidebarOpen = useAppStore((s) => s.mobileSidebarOpen);
  const email = useAppStore((s) => s.email);
  const awayMailCount = useAppStore((s) => s.awayMailCount);
  const awayAnnouncementCount = useAppStore((s) => s.awayAnnouncementCount);
  const queryClient = useQueryClient();
  const text = useText();
  const [isMobileNavigation, setIsMobileNavigation] = useState(isMobileNavigationViewport);
  const [accountOpen, setAccountOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [fallbackCmdkOpen, setFallbackCmdkOpen] = useState(false);
  const [fallbackShortcutsOpen, setFallbackShortcutsOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const navigationClosed = isMobileNavigation ? !mobileSidebarOpen : sidebarCollapsed;
  const sidebarTitle = navigationClosed ? text.nav.expandSidebar : text.nav.collapseSidebar;
  const userName = displayName(user);
  const userSubtitle = displaySubtitle(user) || roleText(user.role, text);
  const accountTitle = `${userName} · ${roleText(user.role, text)}`;
  const currentPageLabel = pageTitle(page, text);

  const toggleNavigation = () => {
    if (isMobileNavigation) {
      toggleMobileSidebar();
      return;
    }
    toggleSidebar();
  };
  const { notify } = useBrowserNotification();
  const awayMailRef = useRef(awayMailCount);
  const awayAnnRef = useRef(awayAnnouncementCount);
  awayMailRef.current = awayMailCount;
  awayAnnRef.current = awayAnnouncementCount;

  // 当 Topbar 独立挂载未由 Console 接管弹窗时，保留本地降级查询与展示
  const managedShortcuts = Boolean(onOpenShortcuts);
  const onboarding = useQuery({
    queryKey: [...queryKeys.userOnboarding, user.id],
    queryFn: () => api<UserOnboardingStatus>('/api/user/onboarding'),
    enabled: !managedShortcuts && Boolean(onReplayTutorial),
    retry: false,
    staleTime: 30_000
  });
  const showFallbackTutorialReplay = Boolean(onReplayTutorial && onboarding.data?.enabled);

  const logout = useMutation({
    mutationFn: () => postJSON('/api/auth/logout', {}),
    onSuccess: () => {
      clearUserSession(queryClient);
      if (window.location.hash) window.location.hash = '';
    }
  });

  useEffect(() => {
    const media = window.matchMedia(MOBILE_NAVIGATION_QUERY);
    const syncNavigationMode = () => {
      const matches = media.matches;
      setIsMobileNavigation(matches);
      if (!matches) closeMobileSidebar();
    };
    syncNavigationMode();
    media.addEventListener('change', syncNavigationMode);
    return () => media.removeEventListener('change', syncNavigationMode);
  }, [closeMobileSidebar]);

  useEffect(() => {
    if (!accountOpen) return undefined;
    const close = (event: PointerEvent) => {
      if (!accountMenuRef.current?.contains(event.target as Node)) setAccountOpen(false);
    };
    const closeByKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAccountOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', closeByKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', closeByKey);
    };
  }, [accountOpen]);

  // 切回标签页时汇总离开期间的新邮件与公告并刷新未读计数
  useVisibilityChange(() => {
    const mail = awayMailRef.current;
    const announcements = awayAnnRef.current;
    if (mail > 0 || announcements > 0) {
      toast.info(
        text.announcements.sinceYouWereAway
          .replace('{mail}', String(mail))
          .replace('{announcements}', String(announcements)),
        { duration: 5000 }
      );
    }
    resetAwayCounts();
    queryClient.invalidateQueries({ queryKey: ['notifications-unread-count'] });
    queryClient.invalidateQueries({ queryKey: ['announcements-unread-count'] });
    queryClient.invalidateQueries({ queryKey: ['notifications'] });
    queryClient.invalidateQueries({ queryKey: ['announcements'] });
  });

  // 保持全站单条收信流：收件箱页面由 InboxPage 持有，其余页面由 Topbar 兜底
  useEffect(() => {
    if (!email || page === 'inbox') return undefined;
    const controller = new AbortController();
    const url = new URL('/api/inbox-stream', window.location.origin);
    url.searchParams.set('email', email);
    void (async () => {
      try {
        for await (const event of sseStream<InboxSSEEvent>(url.toString(), { signal: controller.signal })) {
          const parsed = parseFromAddress(event.from);
          addMailNotification({
            id: event.id,
            from_address: parsed.from_address,
            from_name: parsed.from_name,
            subject: event.subject,
            mailbox_email: event.recipient,
            created_at: event.created_at
          });
          queryClient.invalidateQueries({ queryKey: ['emails'] });
          queryClient.invalidateQueries({ queryKey: ['mailboxes'] });
          queryClient.invalidateQueries({ queryKey: ['mailbox-stats'] });
          notify(
            `${text.notifications.newMail}: ${parsed.from_name || parsed.from_address}`,
            {
              body: event.subject || text.common.noSubject,
              tag: `mail-${event.id}`,
              onClick: () => {
                const store = useAppStore.getState();
                store.setPage('inbox');
              }
            }
          );
        }
      } catch {
        // 机会型收信流，中断后由页面查询与下次连接恢复
      }
    })();
    return () => controller.abort();
  }, [email, page, addMailNotification, notify, queryClient, text]);

  const handleOpenCommandPalette = () => {
    if (onOpenCommandPalette) {
      onOpenCommandPalette();
      return;
    }
    setFallbackCmdkOpen(true);
  };

  const handleOpenShortcuts = () => {
    if (onOpenShortcuts) {
      onOpenShortcuts();
      return;
    }
    setFallbackShortcutsOpen(true);
  };

  return (
    <header className="topbar">
      <div className="app-header-inner">
        <div className="app-header-left">
          <button
            className="app-header-trigger"
            type="button"
            title={sidebarTitle}
            aria-label={sidebarTitle}
            onClick={toggleNavigation}
          >
            {navigationClosed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
          <div className="app-header-brand" aria-label="JoveMail">
            <span className="app-header-brand-mark">
              <AppLogo />
            </span>
            <span className="app-header-brand-name">JoveMail</span>
          </div>
          {currentPageLabel && (
            <nav className="app-header-breadcrumb" aria-label={text.nav.subtitle}>
              <span className="app-header-breadcrumb-sep" aria-hidden="true">/</span>
              <span className="app-header-breadcrumb-current" aria-current="page">
                {currentPageLabel}
              </span>
            </nav>
          )}
        </div>

        <div className="app-header-main">
          <button
            className="app-header-cmdk"
            type="button"
            title={`${text.commandPalette.triggerLabel} (⌘K)`}
            aria-label={text.commandPalette.triggerLabel}
            aria-keyshortcuts="Meta+K Control+K"
            onClick={handleOpenCommandPalette}
          >
            <Search size={14} className="app-header-cmdk-icon" aria-hidden="true" />
            <span className="app-header-cmdk-placeholder">{text.commandPalette.triggerPlaceholder}</span>
            <kbd className="app-header-kbd">⌘K</kbd>
          </button>
          <NotificationBell />
          <button
            className="app-header-help"
            type="button"
            title={`${text.shortcuts.open} (?)`}
            aria-label={text.shortcuts.open}
            aria-keyshortcuts="Shift+?"
            onClick={handleOpenShortcuts}
          >
            <CircleHelp size={16} />
          </button>
          <a
            className="app-header-github"
            href="https://github.com/jovemail/JoveMail"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub"
          >
            <Github size={16} />
          </a>
          <PublicHeaderTools tone="console" />
          <div className="header-account" ref={accountMenuRef}>
            <button
              className={`header-account-btn ${accountOpen ? 'header-account-btn-active' : ''}`}
              type="button"
              title={accountTitle}
              aria-label={text.profile.open}
              aria-haspopup="menu"
              aria-expanded={accountOpen}
              onClick={() => setAccountOpen((value) => !value)}
            >
              <UserAvatar user={user} className="header-account-avatar" />
            </button>
            {accountOpen && (
              <div className="header-account-popover" role="menu" aria-label={accountTitle}>
                <button
                  className="header-account-card"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setProfileOpen(true);
                    setAccountOpen(false);
                  }}
                >
                  <UserAvatar user={user} className="header-account-card-avatar" />
                  <span className="header-account-copy">
                    <strong>{userName}</strong>
                    <small>{userSubtitle}</small>
                  </span>
                </button>
                <button
                  className="header-account-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setProfileOpen(true);
                    setAccountOpen(false);
                  }}
                >
                  <UserCircle size={15} />
                  <span>{text.profile.open}</span>
                </button>
                <HeaderVersionCheck user={user} />
                <button
                  className="header-account-menu-item header-account-logout"
                  type="button"
                  role="menuitem"
                  disabled={logout.isPending}
                  onClick={() => logout.mutate()}
                >
                  <LogOut size={15} />
                  <span>{text.settings.logout}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      <UserProfileDialog open={profileOpen} onClose={() => setProfileOpen(false)} user={user} />
      {!onOpenCommandPalette && (
        <CommandPalette
          open={fallbackCmdkOpen}
          onClose={() => setFallbackCmdkOpen(false)}
          user={user}
          onOpenShortcuts={handleOpenShortcuts}
        />
      )}
      {!onOpenShortcuts && (
        <ShortcutsModal
          open={fallbackShortcutsOpen}
          onClose={() => setFallbackShortcutsOpen(false)}
          showTutorialReplay={showFallbackTutorialReplay}
          onReplayTutorial={onReplayTutorial}
          onReplayAutomationGuide={onReplayAutomationGuide}
        />
      )}
    </header>
  );
}
