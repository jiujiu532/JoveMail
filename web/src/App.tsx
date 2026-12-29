import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import {
  api,
  CONTRACT_MISMATCH_EVENT,
  getConsoleContractMismatch,
  type ConsoleContractMismatchInfo,
  type InstallStatus,
} from './api';
import type { MeResponse } from './types';
import { useText } from './locales';
import { useAppStore } from './store';
import { ErrorBoundary } from './components/shared';
import { SiteCalendarConfirmBanner } from './features/admin/components/SiteCalendarConfirmBanner';
import { syncAuthzUser } from './lib/authzGeneration';
import { notifySuccess } from './lib/feedback';
import { resolveShareLocation } from './lib/legacyRouteAdapter';
import { setMonitoringTag, setMonitoringUser } from './lib/monitoring';
import { bindPublicSpaClicks } from './lib/publicNav';
import { clearUserQueryCache, expireUserSession } from './lib/queryClient';
import { AppRouteRuntimeProvider, type ReviewSelectionDraft } from './lib/routeRuntime';
import { setSearchPrivacyUserId, syncSearchPrivacyUserIdQuietly } from './lib/searchPrivacy';
import { syncThemeColorMeta } from './lib/theme';
import { bindAppRouter, createAppRouter, type AppRouter } from './router';

export default function App({ router: externalRouter }: { router?: AppRouter } = {}) {
  return (
    <ErrorBoundary>
      <AppContent externalRouter={externalRouter} />
    </ErrorBoundary>
  );
}

function AppContent({ externalRouter }: { externalRouter?: AppRouter }) {
  const queryClient = useQueryClient();
  const [ownRouter] = useState<AppRouter | null>(() => (externalRouter ? null : createAppRouter()));
  const router = externalRouter ?? ownRouter!;
  // 从 router.history.location 初始化分享态，兼容 MemoryHistory 与 BrowserHistory
  const [isShareRoute, setIsShareRoute] = useState<boolean>(
    () => resolveShareLocation(router.history.location).kind !== 'none'
  );
  const [reviewSelection, setReviewSelection] = useState<ReviewSelectionDraft | undefined>(undefined);
  const [contractMismatch, setContractMismatch] = useState<ConsoleContractMismatchInfo | null>(
    () => getConsoleContractMismatch()
  );
  const contractBannerRef = useRef<HTMLDivElement | null>(null);

  // 仅读取低频外壳字段，避免后台计数更新触发整个路由壳层重绘
  const theme = useAppStore((state) => state.theme);
  const language = useAppStore((state) => state.language);
  const text = useText();

  // 绑定唯一路由所有者，直接消费 history 回调参数 location 同步分享态（避免读取滞后的 window.location）
  useLayoutEffect(() => {
    const unbind = bindAppRouter(router);
    const syncShareFlag = (loc: Pick<Location, 'pathname' | 'search' | 'hash'>) => {
      setIsShareRoute(resolveShareLocation(loc).kind !== 'none');
    };
    syncShareFlag(router.history.location);
    const unsubscribeHistory = router.history.subscribe(({ location }) => {
      syncShareFlag(location);
    });
    return () => {
      unsubscribeHistory();
      unbind();
    };
  }, [router]);

  // 仅释放测试中由 App 自行创建的临时 router history，生产环境的外部 router 生命周期交由 main.tsx 管理
  useEffect(() => {
    if (!ownRouter) return;
    return () => {
      ownRouter.history.destroy();
    };
  }, [ownRouter]);

  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => api<MeResponse>('/api/auth/me'),
    retry: false,
    // 仅在已登录态切回窗口时重新探测身份与权限，避免匿名访问公开/认证页时反复触发 401。
    refetchOnWindowFocus: (query) => Boolean(query.state.data?.user),
    enabled: !isShareRoute,
  });
  const installStatus = useQuery({
    queryKey: ['install-status'],
    queryFn: () => api<InstallStatus>('/api/install/status'),
    retry: false,
    enabled: !isShareRoute,
  });

  // 全角色启动与切回窗口时探测服务端控制台契约版本；缺字段或错版即由 api.ts 标记失配并停写。
  useQuery({
    queryKey: ['console-contract-version'],
    queryFn: () => api<{ version?: string; console_contract?: string | null }>('/api/version'),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    enabled: !isShareRoute && Boolean(me.data?.user),
  });

  useEffect(() => {
    const onMismatch = (event: Event) => {
      const detail = (event as CustomEvent<ConsoleContractMismatchInfo>).detail;
      setContractMismatch(detail ?? getConsoleContractMismatch());
    };
    window.addEventListener(CONTRACT_MISMATCH_EVENT, onMismatch);
    return () => window.removeEventListener(CONTRACT_MISMATCH_EVENT, onMismatch);
  }, []);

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
    const unbindClicks = bindPublicSpaClicks();
    return () => {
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

  useEffect(() => {
    if (!me.data?.user) return;
    const feedback = consumeOAuthFeedback();
    if (!feedback) return;

    const providerName = oauthProviderDisplayName(feedback.provider);
    const label =
      feedback.type === 'bound'
        ? text.profile.boundToast.replace('{provider}', providerName)
        : text.profile.oauthRegistered.replace('{provider}', providerName);

    // OAuth 绑定/注册是一次性里程碑，消费后立即清理参数，绝不重复触发
    notifySuccess(label, { burst: true });
    queryClient.invalidateQueries({ queryKey: ['me'] });
    queryClient.invalidateQueries({ queryKey: ['user-oauth-identities'] });
  }, [me.data?.user, queryClient, text]);

  const bootLoading =
    me.isLoading || (!me.isError && me.data?.installed === false && installStatus.isLoading);
  const needsInstall = !bootLoading && !me.isError && me.data?.installed === false;
  const installedConfirmed = !bootLoading && !me.isError && me.data?.installed === true;
  // 匿名/未登录或 /api/auth/me 尚未带回完整态时，结合 /api/install/status 判定已安装态，确保维护横幅可见。
  const isInstalled = installedConfirmed || installStatus.data?.installed === true;
  const installCheckFailed = !bootLoading && me.isError;
  const user = me.isError ? null : (me.data?.user ?? null);

  const calendarStatus = me.data?.calendar_status || installStatus.data?.calendar_status;
  const needsCalendarConfirmation =
    !isShareRoute && !bootLoading && isInstalled && calendarStatus === 'needs_confirmation';
  const invalidCalendar =
    !isShareRoute && !bootLoading && isInstalled && calendarStatus === 'invalid';
  const hasTopBanner = needsCalendarConfirmation || invalidCalendar || Boolean(contractMismatch);

  // 动态同步顶部全部粘性横幅（版本失配 + 站点业务时区确认/故障横幅）的合并高度，避免桌面端 100dvh 锁高容器底部裁切。
  useLayoutEffect(() => {
    const rootStyle = document.documentElement.style;
    const bannerEl = hasTopBanner ? contractBannerRef.current : null;
    if (!bannerEl) {
      rootStyle.setProperty('--contract-banner-height', '0px');
      return;
    }

    const measureEl = (el: HTMLElement) => {
      const rectHeight = el.getBoundingClientRect().height;
      return rectHeight > 0 ? rectHeight : el.offsetHeight;
    };

    const syncBannerHeight = () => {
      const containerHeight = measureEl(bannerEl);
      let childrenHeight = 0;
      for (const child of Array.from(bannerEl.children)) {
        if (child instanceof HTMLElement) {
          childrenHeight += measureEl(child);
        }
      }
      const measured = Math.max(containerHeight, childrenHeight);
      rootStyle.setProperty('--contract-banner-height', `${Math.ceil(measured)}px`);
    };

    syncBannerHeight();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncBannerHeight);
      observer.observe(bannerEl);
      for (const child of Array.from(bannerEl.children)) {
        if (child instanceof HTMLElement) {
          observer.observe(child);
        }
      }
    }
    window.addEventListener('resize', syncBannerHeight);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', syncBannerHeight);
      rootStyle.setProperty('--contract-banner-height', '0px');
    };
  }, [hasTopBanner, needsCalendarConfirmation, invalidCalendar, contractMismatch, language, user?.id]);

  // C2：在身份确认后、渲染子路由前同步写入账号 ID（确保 F5 刷新首帧即可命中 u{id} 槽，不误读 anon）
  if (!bootLoading) {
    syncSearchPrivacyUserIdQuietly(user?.id ?? null);
  }

  // 同步授权代次并在账号切换、降权、局部撤权或仅撤 exports 时执行细粒度失权清理。
  useLayoutEffect(() => {
    if (bootLoading) return;
    syncAuthzUser(queryClient, user, {
      clearNonPublicForAccountSwitch: () => {
        clearUserQueryCache(queryClient, { keepAuthProbe: true });
        useAppStore.getState().resetAccountScopedState();
      },
    });
  }, [bootLoading, queryClient, user]);

  useLayoutEffect(() => {
    if (bootLoading) return;
    setSearchPrivacyUserId(user?.id ?? null);
  }, [bootLoading, user?.id]);

  const refreshAuth = useCallback(async () => {
    await queryClient.refetchQueries({ queryKey: ['me'] });
  }, [queryClient]);

  const refreshInstall = useCallback(async () => {
    await queryClient.refetchQueries({ queryKey: ['install-status'] });
  }, [queryClient]);

  // 当用户从匿名态登录为 Root 或切换账号时，主动重拉 /api/install/status 以获取 Root 专属的 suggested_timezone。
  const prevUserIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (bootLoading || isShareRoute) return;
    const currentId = user?.id ?? null;
    if (currentId !== null && prevUserIdRef.current !== currentId) {
      void refreshInstall();
    }
    prevUserIdRef.current = currentId;
  }, [bootLoading, isShareRoute, refreshInstall, user?.id]);

  const runtimeValue = useMemo(
    () => ({
      user,
      signedIn: Boolean(user),
      bootLoading,
      needsInstall,
      installedConfirmed,
      installCheckFailed,
      installStatus: installStatus.data,
      installStatusLoading: installStatus.isLoading,
      refreshAuth,
      refreshInstall,
      reviewSelection,
      setReviewSelection,
    }),
    [
      bootLoading,
      installCheckFailed,
      installStatus.data,
      installStatus.isLoading,
      installedConfirmed,
      needsInstall,
      refreshAuth,
      refreshInstall,
      reviewSelection,
      user,
    ]
  );

  return (
    <AppRouteRuntimeProvider value={runtimeValue}>
      {hasTopBanner && (
        <div ref={contractBannerRef} className="sticky top-0 z-[80]">
          {(needsCalendarConfirmation || invalidCalendar) && (
            <SiteCalendarConfirmBanner
              user={user}
              calendarStatus={invalidCalendar ? 'invalid' : 'needs_confirmation'}
              suggestedTimezone={installStatus.data?.suggested_timezone}
              onConfirmed={async () => {
                await Promise.all([refreshAuth(), refreshInstall()]);
                await queryClient.invalidateQueries();
              }}
            />
          )}
          {contractMismatch && (
            <div
              role="alert"
              data-contract-mismatch="true"
              className="sticky top-0 z-[80] flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/40 bg-amber-50 px-4 py-2.5 text-sm text-amber-950 shadow-sm dark:bg-amber-950/95 dark:text-amber-100"
            >
              <span>
                {language === 'zh-CN'
                  ? '控制台版本与服务端不匹配，已暂停写入以保护本地草稿，请手动刷新页面后再继续提交。'
                  : 'Console version does not match the server. Writes are paused to protect local drafts; refresh the page manually to continue.'}
              </span>
              <button
                type="button"
                className="rounded border border-amber-600/40 bg-amber-100 px-3 py-1 text-xs font-medium text-amber-950 hover:bg-amber-200 dark:bg-amber-900 dark:text-amber-50 dark:hover:bg-amber-800"
                onClick={() => window.location.reload()}
              >
                {language === 'zh-CN' ? '立即刷新' : 'Refresh now'}
              </button>
            </div>
          )}
        </div>
      )}
      <RouterProvider router={router} />
    </AppRouteRuntimeProvider>
  );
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

function consumeOAuthParams(params: URLSearchParams): {
  feedback: OAuthFeedback | null;
  params: URLSearchParams;
} {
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
