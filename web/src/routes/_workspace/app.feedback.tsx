import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyFeedbackPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/feedback')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyFeedbackPage />
    </ConsoleRouteSuspense>
  ),
});
