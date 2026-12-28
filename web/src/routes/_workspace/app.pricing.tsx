import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyPricingPage } from '../../lib/routeViews';

// W10 登录后购买/升级页：与公开 `/pricing` 严格分离，直达不自动下单
export const Route = createFileRoute('/_workspace/app/pricing')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyPricingPage />
    </ConsoleRouteSuspense>
  ),
});
