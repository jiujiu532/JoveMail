import { createFileRoute } from '@tanstack/react-router';
import { useAppRouteRuntime } from '../lib/routeRuntimeContext';
import { LazyPublicPricingPage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/pricing')({
  component: PublicPricingRouteComponent,
});

function PublicPricingRouteComponent() {
  const runtime = useAppRouteRuntime();
  // P02 公开定价页：与登录购买页 `/app/pricing` 严格分离，不自动恢复订单或下单
  return (
    <PublicRouteSuspense>
      <LazyPublicPricingPage signedIn={runtime.signedIn} />
    </PublicRouteSuspense>
  );
}
