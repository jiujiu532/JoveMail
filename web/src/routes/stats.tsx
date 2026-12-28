import { createFileRoute } from '@tanstack/react-router';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { LazyPublicStatsPage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/stats')({
  component: PublicStatsRouteComponent,
});

function PublicStatsRouteComponent() {
  const runtime = useAppRouteRuntime();
  return (
    <PublicRouteSuspense>
      <LazyPublicStatsPage signedIn={runtime.signedIn} />
    </PublicRouteSuspense>
  );
}
