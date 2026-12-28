import { useEffect } from 'react';
import { createFileRoute, useLocation } from '@tanstack/react-router';
import { CenteredState } from '../components/shared';
import { normalizePathname } from '../lib/routeCatalog';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { navigateViaRouter } from '../lib/routerBridge';
import { LazyLandingPage, PublicRouteSuspense } from '../lib/routeViews';
import { useText } from '../locales';

export const Route = createFileRoute('/')({
  component: IndexRouteComponent,
});

function IndexRouteComponent() {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  const text = useText();
  const isRootPath = normalizePathname(location.pathname) === '/';

  useEffect(() => {
    if (isRootPath && runtime.needsInstall) {
      navigateViaRouter('/install', { replace: true, ignoreBlocker: true });
    }
  }, [isRootPath, runtime.needsInstall]);

  if (runtime.bootLoading || runtime.needsInstall) {
    return <CenteredState>{text.loading.starting}</CenteredState>;
  }

  // Q5：安装完成后访问根首页 `/` 永远展示官网落地页，已登录只切换入口按钮，不再自动跳控制台
  return (
    <PublicRouteSuspense>
      <LazyLandingPage
        status={runtime.installStatus}
        statsLoading={runtime.installStatusLoading}
        signedIn={runtime.signedIn}
        onDone={runtime.refreshAuth}
      />
    </PublicRouteSuspense>
  );
}
