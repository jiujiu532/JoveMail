import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyDNSProvidersPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/dns-providers/')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyDNSProvidersPage viewMode="accounts" />
    </ConsoleRouteSuspense>
  ),
});
