import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminLoginSecurityPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/settings/security')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminLoginSecurityPage />
    </ConsoleRouteSuspense>
  ),
});
