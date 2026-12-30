import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAccountSettingsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/account')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAccountSettingsPage />
    </ConsoleRouteSuspense>
  ),
});
