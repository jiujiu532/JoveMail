import { useEffect, useLayoutEffect, useRef } from 'react';
import { createRootRoute, Outlet, useLocation } from '@tanstack/react-router';
import { toast } from 'sonner';
import { RouteNotFoundView } from '../components/layout/RouteStateViews';
import { CenteredState } from '../components/shared';
import {
  locationHasPlaintextSearch,
  resolveLegacyLocation,
} from '../lib/legacyRouteAdapter';
import {
  isKnownStandardPathname,
  normalizePathname,
} from '../lib/routeCatalog';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { navigateViaRouter } from '../lib/routerBridge';
import { setSearchPrivacyUserId } from '../lib/searchPrivacy';
import { useText } from '../locales';
import { useAppStore } from '../store';

export const Route = createRootRoute({
  component: RootRouteComponent,
  notFoundComponent: RootNotFoundComponent,
});

function RootNotFoundComponent() {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  return <RouteNotFoundView pathname={location.pathname} signedIn={runtime.signedIn} />;
}

function RootRouteComponent() {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  const text = useText();
  const awayMailCount = useAppStore((state) => state.awayMailCount);
  const awayAnnouncementCount = useAppStore((state) => state.awayAnnouncementCount);
  const page = useAppStore((state) => state.page);
  const lastToastedUnknownRef = useRef('');

  const rawHash = location.hash
    ? (location.hash.startsWith('#') ? location.hash : `#${location.hash}`)
    : '';
  const rawSearch = location.searchStr || (typeof window !== 'undefined' ? window.location.search : '');

  const legacyResolution = resolveLegacyLocation(
    {
      pathname: location.pathname,
      search: rawSearch,
      hash: rawHash,
    },
    { absorbSearchToStorage: false }
  );

  // 冷加载携带明文搜索词（如 /#/users?search=alice）时，必须等 /api/auth/me 确认身份后再吸收或剥离，
  // 严禁抢跑写入 anon: 槽导致登录后缺词或跨账号污染。
  const waitingAuthForPlaintextSearch =
    legacyResolution.kind === 'normalize' &&
    runtime.bootLoading &&
    locationHasPlaintextSearch({ search: rawSearch, hash: rawHash });

  // 同步当前登录账号 ID 到 Q7 搜索隐私模块，实现跨账号隔离与登出清理
  useLayoutEffect(() => {
    if (!runtime.bootLoading) {
      setSearchPrivacyUserId(runtime.user?.id ?? null);
    }
  }, [runtime.bootLoading, runtime.user?.id]);

  // 单向旧地址规范化：一次性校验、吸收明文搜索词并 replace 到标准路径，保留 jovemailEntryKey 不补历史栈
  useLayoutEffect(() => {
    if (legacyResolution.kind !== 'normalize') {
      lastToastedUnknownRef.current = '';
      return;
    }
    if (waitingAuthForPlaintextSearch) {
      return;
    }
    if (!runtime.bootLoading) {
      setSearchPrivacyUserId(runtime.user?.id ?? null);
    }
    const canAbsorbToAccount = !runtime.bootLoading && Boolean(runtime.user);
    const resolvedWithAbsorb = resolveLegacyLocation(
      {
        pathname: window.location.pathname,
        search: window.location.search,
        hash: window.location.hash,
      },
      { absorbSearchToStorage: canAbsorbToAccount }
    );
    if (resolvedWithAbsorb.kind !== 'normalize') return;

    if (resolvedWithAbsorb.unknownLegacyHash) {
      const signature = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (lastToastedUnknownRef.current !== signature) {
        lastToastedUnknownRef.current = signature;
        toast.info(text.common.unknownPage);
      }
    }
    navigateViaRouter(resolvedWithAbsorb.href, {
      replace: true,
      ignoreBlocker: true,
      preserveEntryKey: resolvedWithAbsorb.preservedEntryKey,
    });
  }, [
    legacyResolution,
    location.hash,
    location.pathname,
    location.searchStr,
    runtime.bootLoading,
    runtime.user,
    text.common.unknownPage,
    waitingAuthForPlaintextSearch,
  ]);

  // 兜底监听运行时直接改写 window.location.hash（例如 web/src/api.ts:956 的 429 升级跳转 `#/pricing`）
  useEffect(() => {
    const onRuntimeHashChange = () => {
      if (!runtime.bootLoading) {
        setSearchPrivacyUserId(runtime.user?.id ?? null);
      }
      const resolved = resolveLegacyLocation(
        {
          pathname: window.location.pathname,
          search: window.location.search,
          hash: window.location.hash,
        },
        {
          runtimeHashChange: true,
          absorbSearchToStorage: !runtime.bootLoading && Boolean(runtime.user),
        }
      );
      if (resolved.kind !== 'normalize') return;
      if (resolved.unknownLegacyHash) {
        toast.info(text.common.unknownPage);
      }
      navigateViaRouter(resolved.href, {
        replace: true,
        ignoreBlocker: true,
        preserveEntryKey: resolved.preservedEntryKey,
      });
    };
    window.addEventListener('hashchange', onRuntimeHashChange);
    return () => window.removeEventListener('hashchange', onRuntimeHashChange);
  }, [runtime.bootLoading, runtime.user, text.common.unknownPage]);

  // 同步文档标题
  useEffect(() => {
    const unreadCount = awayMailCount + awayAnnouncementCount;
    const normalized = normalizePathname(location.pathname);
    let pageTitle: string;

    if (legacyResolution.kind === 'invalid-share' || legacyResolution.kind === 'invalid-public') {
      pageTitle = '404';
    } else if (normalized.startsWith('/share/')) {
      pageTitle = text.shared.title;
    } else if (normalized === '/install' || runtime.needsInstall) {
      pageTitle = text.install.title;
    } else if (normalized === '/pricing') {
      pageTitle = text.pricing.title;
    } else if (normalized === '/docs') {
      pageTitle = text.docsPublic.title;
    } else if (normalized === '/faq') {
      pageTitle = text.faq.title;
    } else if (normalized === '/blog' || normalized.startsWith('/blog/')) {
      pageTitle = text.blog.title;
    } else if (normalized === '/stats') {
      pageTitle = text.stats.title;
    } else if (normalized === '/terms') {
      pageTitle = text.publicNav.terms;
    } else if (normalized === '/privacy') {
      pageTitle = text.publicNav.privacy;
    } else if (normalized === '/register') {
      pageTitle = text.login.registerTitle;
    } else if (normalized === '/login') {
      pageTitle = text.login.title;
    } else if (normalized === '/') {
      pageTitle = text.publicNav.home;
    } else if (!isKnownStandardPathname(normalized)) {
      pageTitle = '404';
    } else if (runtime.signedIn) {
      pageTitle = text.page[page] ?? text.publicNav.home;
    } else {
      pageTitle = text.login.title;
    }

    document.title = `${unreadCount > 0 ? `(${unreadCount}) ` : ''}${pageTitle} | JoveMail`;
  }, [
    awayAnnouncementCount,
    awayMailCount,
    legacyResolution.kind,
    location.pathname,
    page,
    runtime.needsInstall,
    runtime.signedIn,
    text,
  ]);

  if (legacyResolution.kind === 'invalid-share') {
    return (
      <RouteNotFoundView
        pathname={location.pathname}
        signedIn={runtime.signedIn}
        reason="invalid-share"
      />
    );
  }

  if (legacyResolution.kind === 'invalid-public') {
    return (
      <RouteNotFoundView
        pathname={legacyResolution.pathname}
        signedIn={runtime.signedIn}
      />
    );
  }

  if (waitingAuthForPlaintextSearch) {
    return <CenteredState>{text.loading.starting}</CenteredState>;
  }

  if (legacyResolution.kind === 'normalize') {
    return <CenteredState>{text.common.loading}</CenteredState>;
  }

  return <Outlet />;
}
