import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminDomainCheckSettingsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/domains/inspections/settings')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminDomainCheckSettingsPage />
    </ConsoleRouteSuspense>
  ),
});
