import { lazy, Suspense, useEffect, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { InstallStatus } from './api';
import type { MeResponse } from './types';
import { useText } from './locales';
import { useAppStore } from './store';
import { CenteredState, ErrorBoundary, PageTransition } from './components/shared';
import { notifySuccess } from './lib/feedback';
import { setMonitoringTag, setMonitoringUser } from './lib/monitoring';
import { expireUserSession } from './lib/queryClient';
import { PUBLIC_NAV_EVENT, bindPublicSpaClicks, navigatePublic } from './lib/publicNav';
import { syncThemeColorMeta } from './lib/theme';

const InstallPage = lazy(() => import('./pages/InstallPage').then(m => ({ default: m.InstallPage })));
const LandingPage = lazy(() => import('./pages/LandingPage').then(m => ({ default: m.LandingPage })));
const LoginPage = lazy(() => import('./pages/LoginPage').then(m => ({ default: m.LoginPage })));
const LegalPage = lazy(() => import('./pages/LegalPage').then(m => ({ default: m.LegalPage })));
const SharedMessagePage = lazy(() => import('./pages/SharedMessagePage').then(m => ({ default: m.SharedMessagePage })));
const Console = lazy(() => import('./components/layout/Console').then(m => ({ default: m.Console })));
const PublicPricingPage = lazy(() => import('./pages/PublicPricingPage').then(m => ({ default: m.PublicPricingPage })));
const PublicDocsPage = lazy(() => import('./pages/PublicDocsPage').then(m => ({ default: m.PublicDocsPage })));
const FaqPage = lazy(() => import('./pages/FaqPage').then(m => ({ default: m.FaqPage })));
const BlogIndexPage = lazy(() => import('./pages/BlogIndexPage').then(m => ({ default: m.BlogIndexPage })));
const BlogArticlePage = lazy(() => import('./pages/BlogArticlePage').then(m => ({ default: m.BlogArticlePage })));
const PublicStatsPage = lazy(() => import('./pages/PublicStatsPage').then(m => ({ default: m.PublicStatsPage })));

export default function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}

function AppContent() {
  const queryClient = useQueryClient();
  const [routeKey, setRouteKey] = useState(() => currentRouteKey());
  const sharedToken = sharedTokenFromLocation(routeKey);
  const isSharedRoute = Boolean(sharedToken);
  const authRoute = authRouteFromLocation(routeKey);
  const isAuthRoute = authRoute !== null;
  // 未登录访问控制台专属路由（如 429 升级按钮指向的 #/pricing、订单页 #/billing）时
  // 转到登录页并记住目标，登录成功后回跳，避免「升级」路径断在营销落地页。
  const postLoginRedirect = postLoginRedirectFromLocation(routeKey);
  const legalRoute = legalRouteFromLocation(routeKey);
  const isLegalRoute = legalRoute !== null;
  const publicRoute = publicRouteFromLocation(routeKey);
  // Keep high-churn store fields isolated so background counters do not re-render the app shell.
  const theme = useAppStore((state) => state.theme);
  const language = useAppStore((state) => state.language);
  const page = useAppStore((state) => state.page);
  const awayMailCount = useAppStore((state) => state.awayMailCount);
  const awayAnnouncementCount = useAppStore((state) => state.awayAnnouncementCount);
  const text = useText();
  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => api<MeResponse>('/api/auth/me'),
    retry: false,
    enabled: !isSharedRoute
  });
  const installStatus = useQuery({
    queryKey: ['install-status'],
    queryFn: () => api<InstallStatus>('/api/install/status'),
    retry: false,
    enabled: !isSharedRoute
  });
  const skipInstall = import.meta.env.DEV && typeof window !== 'undefined' && sessionStorage.getItem('jovemail_skip_install') === '1';

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => {
      const isDark = theme === 'dark' || (theme === 'system' && media.matches);
      document.documentElement.classList.toggle('dark', isDark);
      syncThemeColorMeta(isDark ? 'dark' : 'light');
    };

    applyTheme();
    if (theme !== 'system') return;

    media.addEventListener('change', applyTheme);
    return () => media.removeEventListener('change', applyTheme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = language === 'zh-CN' ? 'zh-CN' : 'en';
  }, [language]);

  useEffect(() => {
    const syncRoute = () => setRouteKey(currentRouteKey());
    window.addEventListener('hashchange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    window.addEventListener(PUBLIC_NAV_EVENT, syncRoute);
    const unbindClicks = bindPublicSpaClicks();
    return () => {
      window.removeEventListener('hashchange', syncRoute);
      window.removeEventListener('popstate', syncRoute);
      window.removeEventListener(PUBLIC_NAV_EVENT, syncRoute);
      unbindClicks();
    };
  }, []);

  useEffect(() => {
    const handleAuthExpired = () => expireUserSession(queryClient);
    window.addEventListener('jovemail:auth-expired', handleAuthExpired);
    return () => window.removeEventListener('jovemail:auth-expired', handleAuthExpired);
  }, [queryClient]);

  useEffect(() => {
    const user = me.data?.user;
    if (!user) {
      setMonitoringUser(null);
      setMonitoringTag('user.role', 'anonymous');
      return;
    }
    setMonitoringUser({ id: user.id, role: user.role });
    setMonitoringTag('user.role', user.role);
  }, [me.data?.user]);

  const bootLoading = me.isLoading || (!me.isError && me.data?.installed === false && installStatus.isLoading);
  const needsInstall = !bootLoading && !me.isError && me.data?.installed === false;

  useEffect(() => {
    const unreadCount = awayMailCount + awayAnnouncementCount;
    const pageTitle = isSharedRoute
      ? text.shared.title
      : publicRoute
        ? publicPageTitle(publicRoute, text)
      : needsInstall
        ? text.install.title
      : isAuthRoute || (postLoginRedirect && Boolean(me.isError || !me.data?.user))
        ? (authRoute === 'register' ? text.login.registerTitle : text.login.title)
        : me.isError || !me.data?.user
          ? text.login.title
          : text.page[page];
    document.title = `${unreadCount > 0 ? `(${unreadCount}) ` : ''}${pageTitle} | JoveMail`;
  }, [authRoute, awayAnnouncementCount, awayMailCount, isAuthRoute, isSharedRoute, needsInstall, me.data?.user, me.isError, page, postLoginRedirect, publicRoute, text]);

  useEffect(() => {
    if (skipInstall && me.data?.user) {
      sessionStorage.removeItem('jovemail_skip_install');
    }
  }, [skipInstall, me.data?.user]);

  useEffect(() => {
    if (!me.data?.user) return;
    const feedback = consumeOAuthFeedback();
    if (!feedback) return;

    const providerName = oauthProviderDisplayName(feedback.provider);
    const label = feedback.type === 'bound'
      ? text.profile.boundToast.replace('{provider}', providerName)
      : text.profile.oauthRegistered.replace('{provider}', providerName);

    // OAuth 绑定/注册是一次性里程碑，保留撒花庆祝（撒花已全局默认关闭）。
    notifySuccess(label, { burst: true });
    queryClient.invalidateQueries({ queryKey: ['me'] });
    queryClient.invalidateQueries({ queryKey: ['user-oauth-identities'] });
  }, [me.data?.user, queryClient, text]);

  return (
    <Suspense fallback={<CenteredState key="app-loader">{text.common.loading}</CenteredState>}>
      <AnimatePresence mode="wait" initial={false}>
        {sharedToken ? (
          <PageTransition key="shared-content">
            <SharedMessagePage token={sharedToken} />
          </PageTransition>
        ) : isLegalRoute ? (
          <PageTransition key="legal-content">
            <LegalPage type={legalRoute} />
          </PageTransition>
        ) : publicRoute ? (
          // share → legal → public → boot → install → auth/landing → Console
          <PageTransition key={`public-${publicRoute.kind}-${publicRoute.slug ?? ''}`}>
            {publicRoute.kind === 'home' && (
              <LandingPage
                status={installStatus.data}
                statsLoading={installStatus.isLoading}
                signedIn={Boolean(me.data?.user)}
                onDone={() => queryClient.invalidateQueries({ queryKey: ['me'] })}
              />
            )}
            {publicRoute.kind === 'pricing' && <PublicPricingPage signedIn={Boolean(me.data?.user)} />}
            {publicRoute.kind === 'docs' && <PublicDocsPage signedIn={Boolean(me.data?.user)} />}
            {publicRoute.kind === 'faq' && <FaqPage signedIn={Boolean(me.data?.user)} />}
            {publicRoute.kind === 'blog' && <BlogIndexPage signedIn={Boolean(me.data?.user)} />}
            {publicRoute.kind === 'blog-article' && <BlogArticlePage slug={publicRoute.slug ?? ''} signedIn={Boolean(me.data?.user)} />}
            {publicRoute.kind === 'stats' && <PublicStatsPage signedIn={Boolean(me.data?.user)} />}
          </PageTransition>
        ) : bootLoading ? (
          <CenteredState key="loader">{text.loading.starting}</CenteredState>
        ) : needsInstall ? (
          <PageTransition key="install-content">
            <InstallPage
              status={installStatus.data}
              onDone={() => {
                queryClient.invalidateQueries({ queryKey: ['me'] });
                queryClient.invalidateQueries({ queryKey: ['install-status'] });
              }}
            />
          </PageTransition>
        ) : (
          <PageTransition key="app-content">
            {me.isError || !me.data?.user ? (
              isAuthRoute || postLoginRedirect ? (
                <LoginPage
                  status={installStatus.data}
                  initialMode={authRoute ?? 'login'}
                  onDone={() => {
                    queryClient.invalidateQueries({ queryKey: ['me'] });
                    navigatePublic(postLoginRedirect ? `/#/${postLoginRedirect}` : '/#/dashboard');
                  }}
                />
              ) : (
                <LandingPage
                  status={installStatus.data}
                  statsLoading={installStatus.isLoading}
                  onDone={() => queryClient.invalidateQueries({ queryKey: ['me'] })}
                />
              )
            ) : (
              <Console user={me.data.user} />
            )}
          </PageTransition>
        )}
      </AnimatePresence>
    </Suspense>
  );
}

function currentRouteKey() {
  if (typeof window === 'undefined') return '';
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function sharedTokenFromLocation(routeKey: string) {
  if (typeof window === 'undefined') return '';
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0];
  const hashMatch = (`#${hash}`).match(/^#\/share\/([^?]+)/);
  const pathMatch = pathOnly.match(/^\/share\/([^/?]+)/);
  const raw = hashMatch?.[1] || pathMatch?.[1] || '';
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function authRouteFromLocation(routeKey: string): 'login' | 'register' | null {
  if (typeof window === 'undefined') return null;
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0].replace(/\/+$/, '') || '/';
  const hashPath = (`#${hash}`).split('?')[0];
  if (pathOnly === '/login') return 'login';
  if (pathOnly === '/register') return 'register';
  if (hashPath === '#/login') return 'login';
  if (hashPath === '#/register') return 'register';
  return null;
}

function postLoginRedirectFromLocation(routeKey: string): string | null {
  if (typeof window === 'undefined') return null;
  const [, hash = ''] = routeKey.split('#');
  const hashPath = (`#${hash}`).split('?')[0];
  if (hashPath === '#/pricing') return 'pricing';
  if (hashPath === '#/billing') return 'billing';
  return null;
}

type OAuthFeedback = {
  type: 'bound' | 'registered';
  provider: string;
};

function consumeOAuthFeedback(): OAuthFeedback | null {
  if (typeof window === 'undefined') return null;

  const searchFeedback = consumeOAuthParams(new URLSearchParams(window.location.search));
  if (searchFeedback.feedback) {
    const nextSearch = searchFeedback.params.toString();
    window.history.replaceState(
      window.history.state,
      document.title,
      `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`
    );
    return searchFeedback.feedback;
  }

  const hash = window.location.hash;
  const queryStart = hash.indexOf('?');
  if (queryStart < 0) return null;

  const hashPath = hash.slice(0, queryStart) || '#/dashboard';
  const hashQuery = hash.slice(queryStart + 1);
  const hashFeedback = consumeOAuthParams(new URLSearchParams(hashQuery));
  if (!hashFeedback.feedback) return null;

  const nextHashQuery = hashFeedback.params.toString();
  const nextHash = `${hashPath}${nextHashQuery ? `?${nextHashQuery}` : ''}`;
  window.history.replaceState(
    window.history.state,
    document.title,
    `${window.location.pathname}${window.location.search}${nextHash}`
  );
  return hashFeedback.feedback;
}

function consumeOAuthParams(params: URLSearchParams): { feedback: OAuthFeedback | null; params: URLSearchParams } {
  const boundProvider = params.get('oauth_bound');
  const registeredProvider = params.get('oauth_register');
  params.delete('oauth_bound');
  params.delete('oauth_register');

  if (boundProvider) {
    return { feedback: { type: 'bound', provider: boundProvider }, params };
  }
  if (registeredProvider) {
    return { feedback: { type: 'registered', provider: registeredProvider }, params };
  }
  return { feedback: null, params };
}

function oauthProviderDisplayName(provider: string) {
  if (provider === 'github') return 'GitHub';
  if (provider === 'linuxdo') return 'Linux.do';
  return provider;
}

function legalRouteFromLocation(routeKey: string): 'terms' | 'privacy' | null {
  if (typeof window === 'undefined') return null;
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0].replace(/\/+$/, '') || '/';
  const hashPath = (`#${hash}`).split('?')[0];
  if (pathOnly === '/terms' || hashPath === '#/terms') return 'terms';
  if (pathOnly === '/privacy' || hashPath === '#/privacy') return 'privacy';
  return null;
}

type PublicRoute = {
  kind: 'home' | 'pricing' | 'docs' | 'faq' | 'blog' | 'blog-article' | 'stats';
  slug?: string;
};

function publicRouteFromLocation(routeKey: string): PublicRoute | null {
  if (typeof window === 'undefined') return null;
  const [pathAndSearch, hash = ''] = routeKey.split('#');
  const pathOnly = pathAndSearch.split('?')[0].replace(/\/+$/, '') || '/';
  const hashPath = (`#${hash}`).split('?')[0].replace(/\/+$/, '') || '#';
  // hash 别名只在站点根生效，避免 /login#/faq 盖过登录页。
  const hashAlias = pathOnly === '/';

  if (pathOnly === '/home' || (hashAlias && hashPath === '#/home')) return { kind: 'home' };
  if (pathOnly === '/pricing' || (hashAlias && hashPath === '#/plans')) return { kind: 'pricing' };
  if (pathOnly === '/docs' || (hashAlias && hashPath === '#/docs')) return { kind: 'docs' };
  if (pathOnly === '/faq' || (hashAlias && hashPath === '#/faq')) return { kind: 'faq' };
  if (pathOnly === '/stats' || (hashAlias && hashPath === '#/stats')) return { kind: 'stats' };

  const pathBlog = pathOnly.match(/^\/blog\/([^/]+)$/);
  const hashBlog = hashAlias ? hashPath.match(/^#\/blog\/([^/]+)$/) : null;
  const rawSlug = pathBlog?.[1] || hashBlog?.[1];
  if (rawSlug) {
    try {
      return { kind: 'blog-article', slug: decodeURIComponent(rawSlug) };
    } catch {
      return { kind: 'blog-article', slug: rawSlug };
    }
  }

  if (pathOnly === '/blog' || (hashAlias && hashPath === '#/blog')) return { kind: 'blog' };
  return null;
}

function publicPageTitle(route: PublicRoute, text: ReturnType<typeof useText>) {
  if (route.kind === 'home') return text.publicNav.home;
  if (route.kind === 'pricing') return text.pricing.title;
  if (route.kind === 'docs') return text.docsPublic.title;
  if (route.kind === 'faq') return text.faq.title;
  if (route.kind === 'stats') return text.stats.title;
  return text.blog.title;
}
