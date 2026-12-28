import { createFileRoute } from '@tanstack/react-router';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { LazyPublicDocsPage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/docs')({
  component: PublicDocsRouteComponent,
});

function PublicDocsRouteComponent() {
  const runtime = useAppRouteRuntime();
  return (
    <PublicRouteSuspense>
      <LazyPublicDocsPage signedIn={runtime.signedIn} />
    </PublicRouteSuspense>
  );
}
