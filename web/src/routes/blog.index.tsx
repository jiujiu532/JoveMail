import { createFileRoute } from '@tanstack/react-router';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { LazyBlogIndexPage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/blog/')({
  component: BlogIndexRouteComponent,
});

function BlogIndexRouteComponent() {
  const runtime = useAppRouteRuntime();
  return (
    <PublicRouteSuspense>
      <LazyBlogIndexPage signedIn={runtime.signedIn} />
    </PublicRouteSuspense>
  );
}
