import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminOAuthSettingsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/settings/oauth')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminOAuthSettingsPage />
    </ConsoleRouteSuspense>
  ),
});
