import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminGlobalPoliciesPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/settings/policies')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminGlobalPoliciesPage />
    </ConsoleRouteSuspense>
  ),
});
