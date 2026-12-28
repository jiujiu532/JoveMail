import { createFileRoute } from '@tanstack/react-router';
import { LazyLegalPage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/privacy')({
  component: PrivacyRouteComponent,
});

function PrivacyRouteComponent() {
  return (
    <PublicRouteSuspense>
      <LazyLegalPage type="privacy" />
    </PublicRouteSuspense>
  );
}
