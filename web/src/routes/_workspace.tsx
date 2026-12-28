import { lazy, Suspense, useEffect, useLayoutEffect } from 'react';
import { createFileRoute, Outlet, useLocation } from '@tanstack/react-router';
import { RouteNotFoundView } from '../components/layout/RouteStateViews';
import { CenteredState } from '../components/shared';
import {
  buildInstallRedirectHref,
  buildLoginRedirectHref,
} from '../lib/legacyRouteAdapter';
import {
  isDeliveredWorkspaceMainPath,
  isKnownStandardPathname,
  normalizePathname,
  standardPathToPage,
} from '../lib/routeCatalog';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { navigateViaRouter } from '../lib/routerBridge';
import { useText } from '../locales';
import { syncProjectedPageFromRoute } from '../store';

const LazyConsole = lazy(() => import('../components/layout/Console').then((m) => ({ default: m.Console })));

export const Route = createFileRoute('/_workspace')({
  component: WorkspaceLayoutComponent,
});

function WorkspaceLayoutComponent() {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  const text = useText();
  const normalized = normalizePathname(location.pathname);
  const validPath = isKnownStandardPathname(normalized);
  const projectedPage = standardPathToPage(normalized) ?? 'dashboard';
  const canRenderWorkspace =
    validPath &&
    !runtime.bootLoading &&
    !runtime.needsInstall &&
    Boolean(runtime.user) &&
    normalized !== '/app';
  const canRememberWorkspaceMainPath =
    canRenderWorkspace && isDeliveredWorkspaceMainPath(normalized);

  // 仅在确认有权渲染工作台页时将路由投影至 store（绝不反写 Hash），且仅记忆已交付的个人主页面
  useLayoutEffect(() => {
    if (canRenderWorkspace) {
      syncProjectedPageFromRoute(projectedPage, {
        routePath: normalized,
        updateLastPage: canRememberWorkspaceMainPath,
      });
    }
  }, [canRememberWorkspaceMainPath, canRenderWorkspace, normalized, projectedPage]);

  useEffect(() => {
    if (normalized !== '/app' && !normalized.startsWith('/app/')) return;
    if (!validPath || runtime.bootLoading) return;
    const targetHref =
      normalized === '/app'
        ? '/app/dashboard'
        : `${normalized}${location.searchStr}`;
    if (runtime.needsInstall) {
      navigateViaRouter(buildInstallRedirectHref(targetHref), {
        replace: true,
        ignoreBlocker: true,
      });
      return;
    }
    if (!runtime.user) {
      navigateViaRouter(buildLoginRedirectHref(targetHref), { replace: true, ignoreBlocker: true });
    }
  }, [location.searchStr, normalized, runtime.bootLoading, runtime.needsInstall, runtime.user, validPath]);

  // 动态参数非法（如 `/app/batch-review/abc`）先返回 404，绝不静默跳登录
  if (!validPath) {
    return <RouteNotFoundView pathname={location.pathname} signedIn={runtime.signedIn} />;
  }

  if (runtime.bootLoading || runtime.needsInstall || !runtime.user) {
    return <CenteredState>{text.loading.starting}</CenteredState>;
  }

  // `/app` 裸跳转器直接执行子路由重定向，不先挂载控制台壳层
  if (normalized === '/app') {
    return <Outlet />;
  }

  // T04.1：个人工作台全部平铺（含 W10/W11/W12 套餐与账单），不再渲染冗余的 ConsoleHubHeader
  return (
    <Suspense fallback={<CenteredState>{text.common.loading}</CenteredState>}>
      <LazyConsole
        user={runtime.user}
        activeRoutePath={normalized}
        activeRoutePage={projectedPage}
        allowHubHeader={false}
        overrideContent={<Outlet />}
      />
    </Suspense>
  );
}
