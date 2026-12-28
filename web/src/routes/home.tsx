import { useEffect } from 'react';
import { createFileRoute, useLocation } from '@tanstack/react-router';
import { CenteredState } from '../components/shared';
import { normalizePathname } from '../lib/routeCatalog';
import { navigateViaRouter } from '../lib/routerBridge';
import { useText } from '../locales';

export const Route = createFileRoute('/home')({
  component: HomeRedirectComponent,
});

function HomeRedirectComponent() {
  const location = useLocation();
  const text = useText();
  const isHomePath = normalizePathname(location.pathname) === '/home';

  useEffect(() => {
    if (!isHomePath) return;
    navigateViaRouter('/', { replace: true, ignoreBlocker: true });
  }, [isHomePath]);
  return <CenteredState>{text.common.loading}</CenteredState>;
}
