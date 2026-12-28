import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAPIDocsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/api-debug')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAPIDocsPage />
    </ConsoleRouteSuspense>
  ),
});
