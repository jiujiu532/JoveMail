import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminTasksPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/tasks')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminTasksPage />
    </ConsoleRouteSuspense>
  ),
});
