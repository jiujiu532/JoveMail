import { useEffect, useState } from 'react';
import { createFileRoute, useLocation } from '@tanstack/react-router';
import { CenteredState } from '../components/shared';
import {
  buildLoginRedirectHref,
  sanitizeLoginRedirect,
} from '../lib/legacyRouteAdapter';
import { normalizePathname } from '../lib/routeCatalog';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { navigateViaRouter } from '../lib/routerBridge';
import { LazyInstallPage, PublicRouteSuspense } from '../lib/routeViews';
import { useText } from '../locales';

export const Route = createFileRoute('/install')({
  component: InstallRouteComponent,
});

function InstallRouteComponent() {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  const text = useText();
  const isInstallPath = normalizePathname(location.pathname) === '/install';
  const rawSearch = isInstallPath
    ? (location.searchStr || (typeof window !== 'undefined' ? window.location.search : ''))
    : '';
  const safeRedirect = sanitizeLoginRedirect(new URLSearchParams(rawSearch).get('redirect'));
  const [installCompleted, setInstallCompleted] = useState(false);
  const [pendingExitTarget, setPendingExitTarget] = useState<string | null>(null);

  // 已安装或安装状态探测失败时绝不假定可安装：已安装直接 replace 回首页
  // 若本页刚完成安装（特别是 restart_required / !env_written），保留完成态直到用户点击确认进入按钮；
  // 点击确认后等待最新的 installedConfirmed / signedIn 提交到 React 状态树再跳转目标，杜绝过早跳转被重踢回 /install。
  useEffect(() => {
    if (!isInstallPath || runtime.bootLoading) return;
    if (pendingExitTarget !== null) {
      if (runtime.installedConfirmed) {
        const nextHref =
          pendingExitTarget === '/' || runtime.signedIn
            ? pendingExitTarget
            : buildLoginRedirectHref(pendingExitTarget);
        navigateViaRouter(nextHref, { replace: true, ignoreBlocker: true });
      }
      return;
    }
    if (installCompleted) return;
    if (runtime.installedConfirmed || runtime.installCheckFailed) {
      navigateViaRouter('/', { replace: true, ignoreBlocker: true });
    }
  }, [
    installCompleted,
    isInstallPath,
    pendingExitTarget,
    runtime.bootLoading,
    runtime.installCheckFailed,
    runtime.installedConfirmed,
    runtime.signedIn,
  ]);

  if (runtime.bootLoading || (!runtime.needsInstall && !installCompleted && pendingExitTarget === null)) {
    return <CenteredState>{text.loading.starting}</CenteredState>;
  }

  return (
    <PublicRouteSuspense>
      <LazyInstallPage
        status={runtime.installStatus}
        onCompleted={() => setInstallCompleted(true)}
        onDone={() => {
          setPendingExitTarget(safeRedirect ?? '/');
          void Promise.all([runtime.refreshInstall(), runtime.refreshAuth()]);
        }}
      />
    </PublicRouteSuspense>
  );
}
