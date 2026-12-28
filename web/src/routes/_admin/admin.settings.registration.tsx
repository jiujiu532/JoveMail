import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyLoginSettingsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/settings/registration')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyLoginSettingsPage initialTab="registration" />
    </ConsoleRouteSuspense>
  ),
});
