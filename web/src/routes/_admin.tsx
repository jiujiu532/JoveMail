import { lazy, Suspense, useEffect, useLayoutEffect } from 'react';
import { createFileRoute, Outlet, useLocation } from '@tanstack/react-router';
import { RouteNotFoundView } from '../components/layout/RouteStateViews';
import { CenteredState } from '../components/shared';
import {
  buildInstallRedirectHref,
  buildLoginRedirectHref,
} from '../lib/legacyRouteAdapter';
import {
  canAccessAdminPath,
  firstPermittedAdminPath,
  hasAnyAdminAccess,
  isInventoryDeniedWithSupplyOnly,
  isKnownStandardPathname,
  normalizePathname,
  pageToStandardPath,
  standardPathToPage,
} from '../lib/routeCatalog';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { navigateViaRouter } from '../lib/routerBridge';
import { useText } from '../locales';
import { syncProjectedPageFromRoute } from '../store';

const LazyConsole = lazy(() => import('../components/layout/Console').then((m) => ({ default: m.Console })));

/** 既有管理中心页签宿主路径集合（不给过渡占位页显示错误中心页头）。 */
const EXISTING_ADMIN_HUB_PATHS = new Set<string>([
  '/admin/mail/channels',
  '/admin/mail/inventory',
  '/admin/domains/pool',
  '/admin/domains/health',
  '/admin/domains/inspections',
  '/admin/dns-providers',
  '/admin/users',
  '/admin/quota-alerts',
  '/admin/billing/plans',
  '/admin/billing/orders',
  '/admin/billing/cdks',
  '/admin/feedback',
  '/admin/share-links',
  '/admin/webhooks',
  '/admin/audit',
  '/admin/settings/oauth',
  '/admin/announcements',
]);

export const Route = createFileRoute('/_admin')({
  component: AdminLayoutComponent,
});

function AdminLayoutComponent() {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  const text = useText();
  const normalized = normalizePathname(location.pathname);
  const validPath = isKnownStandardPathname(normalized);
  const hasAdminAccess = hasAnyAdminAccess(runtime.user);
  const projectedPage = standardPathToPage(normalized) ?? 'admin-overview';
  const permitted =
    validPath &&
    !runtime.bootLoading &&
    !runtime.needsInstall &&
    Boolean(runtime.user) &&
    hasAdminAccess &&
    normalized !== '/admin' &&
    canAccessAdminPath(runtime.user, normalized);

  const canRememberProjectedAdminPage =
    permitted && canAccessAdminPath(runtime.user, pageToStandardPath(projectedPage));

  // H1/H4/T02-M3：严禁将无权 403 路径或过渡页投影出的无权页面（如非 overview 管理员访问 /admin/tasks）写入 store.lastAdminPage
  useLayoutEffect(() => {
    if (permitted) {
      syncProjectedPageFromRoute(projectedPage, {
        updateLastPage: canRememberProjectedAdminPage,
      });
    }
  }, [canRememberProjectedAdminPage, permitted, projectedPage]);

  useEffect(() => {
    if (normalized !== '/admin' && !normalized.startsWith('/admin/')) return;
    if (!validPath || runtime.bootLoading) return;
    const targetHref = `${normalized}${location.searchStr}`;
    if (runtime.needsInstall) {
      navigateViaRouter(buildInstallRedirectHref(targetHref), {
        replace: true,
        ignoreBlocker: true,
      });
      return;
    }
    if (!runtime.user) {
      navigateViaRouter(buildLoginRedirectHref(targetHref), {
        replace: true,
        ignoreBlocker: true,
      });
      return;
    }
    if (!hasAdminAccess) {
      navigateViaRouter('/app/dashboard', { replace: true, ignoreBlocker: true });
    }
  }, [
    hasAdminAccess,
    location.searchStr,
    normalized,
    runtime.bootLoading,
    runtime.needsInstall,
    runtime.user,
    validPath,
  ]);

  // 动态参数非法（如 `/admin/dns-providers/abc`）直接返回 404，不与 403/登录混同
  if (!validPath) {
    return <RouteNotFoundView pathname={location.pathname} signedIn={runtime.signedIn} />;
  }

  if (runtime.bootLoading || runtime.needsInstall || !runtime.user || !hasAdminAccess) {
    return <CenteredState>{text.loading.starting}</CenteredState>;
  }

  if (normalized === '/admin') {
    return <Outlet />;
  }

  if (!permitted) {
    return (
      <Suspense fallback={<CenteredState>{text.common.loading}</CenteredState>}>
        <LazyConsole
          user={runtime.user}
          activeRoutePath={normalized}
          activeRoutePage={projectedPage}
          allowHubHeader={false}
          forbiddenState={{
            pathname: normalized,
            fallbackAdminPath: firstPermittedAdminPath(runtime.user),
            supplyOnlyInventory: isInventoryDeniedWithSupplyOnly(runtime.user, normalized),
          }}
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<CenteredState>{text.common.loading}</CenteredState>}>
      <LazyConsole
        user={runtime.user}
        activeRoutePath={normalized}
        activeRoutePage={projectedPage}
        allowHubHeader={EXISTING_ADMIN_HUB_PATHS.has(normalized)}
        overrideContent={<Outlet />}
      />
    </Suspense>
  );
}
