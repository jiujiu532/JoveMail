import { createFileRoute } from '@tanstack/react-router';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { LazyFaqPage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/faq')({
  component: FaqRouteComponent,
});

function FaqRouteComponent() {
  const runtime = useAppRouteRuntime();
  return (
    <PublicRouteSuspense>
      <LazyFaqPage signedIn={runtime.signedIn} />
    </PublicRouteSuspense>
  );
}
