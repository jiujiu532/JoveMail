import { useEffect } from 'react';
import { createFileRoute, useLocation } from '@tanstack/react-router';
import { CenteredState } from '../../components/shared';
import { firstPermittedAdminPath, normalizePathname } from '../../lib/routeCatalog';
import { useAppRouteRuntime } from '../../lib/routeRuntimeContext';
import { navigateViaRouter } from '../../lib/routerBridge';
import { useText } from '../../locales';

export const Route = createFileRoute('/_admin/admin/')({
  component: AdminIndexRedirectComponent,
});

function AdminIndexRedirectComponent() {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  const text = useText();
  const isAdminRoot = normalizePathname(location.pathname) === '/admin';

  useEffect(() => {
    if (!isAdminRoot) return;
    // 裸 `/admin` 跳转器按 target-routes.md 顺序进入首个有权管理页（与明确指向概览的旧 `#/admin` 区分）
    const target = firstPermittedAdminPath(runtime.user) ?? '/app/dashboard';
    navigateViaRouter(target, { replace: true, ignoreBlocker: true });
  }, [isAdminRoot, runtime.user]);

  return <CenteredState>{text.common.loading}</CenteredState>;
}
