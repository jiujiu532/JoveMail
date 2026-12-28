import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyWebhooksFeature } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/webhooks')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyWebhooksFeature />
    </ConsoleRouteSuspense>
  ),
});
