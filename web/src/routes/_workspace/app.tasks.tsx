import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyWorkspaceTasksPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/tasks')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyWorkspaceTasksPage />
    </ConsoleRouteSuspense>
  ),
});
