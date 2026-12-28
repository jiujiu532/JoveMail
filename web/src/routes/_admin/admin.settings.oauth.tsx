import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyLoginSettingsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/settings/oauth')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyLoginSettingsPage initialTab="oauth" />
    </ConsoleRouteSuspense>
  ),
});
