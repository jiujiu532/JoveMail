import { createFileRoute } from '@tanstack/react-router';
import { LazyLegalPage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/terms')({
  component: TermsRouteComponent,
});

function TermsRouteComponent() {
  return (
    <PublicRouteSuspense>
      <LazyLegalPage type="terms" />
    </PublicRouteSuspense>
  );
}
