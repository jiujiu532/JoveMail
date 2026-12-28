import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyExternalAccountsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/external-accounts')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyExternalAccountsPage />
    </ConsoleRouteSuspense>
  ),
});
