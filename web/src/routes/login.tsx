import { useEffect, useRef } from 'react';
import { createFileRoute, useLocation } from '@tanstack/react-router';
import { CenteredState } from '../components/shared';
import {
  buildInstallRedirectHref,
  sanitizeLoginRedirect,
} from '../lib/legacyRouteAdapter';
import { normalizePathname } from '../lib/routeCatalog';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { navigateViaRouter } from '../lib/routerBridge';
import { LazyLoginPage, PublicRouteSuspense } from '../lib/routeViews';
import { useText } from '../locales';

export const Route = createFileRoute('/login')({
  component: LoginRouteComponent,
});

function LoginRouteComponent() {
  return <AuthRouteView mode="login" />;
}

export function AuthRouteView({ mode }: { mode: 'login' | 'register' }) {
  const location = useLocation();
  const runtime = useAppRouteRuntime();
  const text = useText();
  const currentPathname = normalizePathname(location.pathname);
  const browserPathname =
    typeof window !== 'undefined' ? normalizePathname(window.location.pathname) : currentPathname;
  const isAuthPath =
    (currentPathname === '/login' || currentPathname === '/register') &&
    browserPathname === currentPathname;
  const rawSearch = isAuthPath
    ? (location.searchStr || (typeof window !== 'undefined' ? window.location.search : ''))
    : '';
  const params = new URLSearchParams(rawSearch);
  const safeRedirect = sanitizeLoginRedirect(params.get('redirect'));
  const pendingRedirectRef = useRef<string | null>(null);
  const redirectedRef = useRef(false);

  useEffect(() => {
    if (!isAuthPath || redirectedRef.current) return;
    if (runtime.needsInstall) {
      redirectedRef.current = true;
      navigateViaRouter(safeRedirect ? buildInstallRedirectHref(safeRedirect) : '/install', {
        replace: true,
        ignoreBlocker: true,
      });
      return;
    }
    if (!runtime.bootLoading && runtime.signedIn) {
      redirectedRef.current = true;
      const target = pendingRedirectRef.current ?? safeRedirect ?? '/app/dashboard';
      navigateViaRouter(target, { replace: true, ignoreBlocker: true });
    }
  }, [isAuthPath, runtime.bootLoading, runtime.needsInstall, runtime.signedIn, safeRedirect]);

  if (runtime.bootLoading || runtime.needsInstall || runtime.signedIn) {
    return <CenteredState>{text.loading.starting}</CenteredState>;
  }

  return (
    <PublicRouteSuspense>
      <LazyLoginPage
        status={runtime.installStatus}
        initialMode={mode}
        onDone={() => {
          pendingRedirectRef.current = safeRedirect ?? '/app/dashboard';
          void Promise.all([runtime.refreshAuth(), runtime.refreshInstall()]);
        }}
      />
    </PublicRouteSuspense>
  );
}
