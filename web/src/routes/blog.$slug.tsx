import { createFileRoute } from '@tanstack/react-router';
import { RouteNotFoundView } from '../components/layout/RouteStateViews';
import { isValidSingleSegmentParam } from '../lib/routeCatalog';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { LazyBlogArticlePage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/blog/$slug')({
  component: BlogArticleRouteComponent,
});

function BlogArticleRouteComponent() {
  const { slug } = Route.useParams();
  const runtime = useAppRouteRuntime();
  if (!isValidSingleSegmentParam(slug, { alreadyDecoded: true })) {
    return <RouteNotFoundView pathname={`/blog/${slug}`} signedIn={runtime.signedIn} />;
  }
  return (
    <PublicRouteSuspense>
      <LazyBlogArticlePage slug={slug} signedIn={runtime.signedIn} />
    </PublicRouteSuspense>
  );
}
