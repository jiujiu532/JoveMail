import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyBillingPage } from '../../lib/routeViews';

// W11 个人账单页：支付返回只重查订单与余额，不触发写入
export const Route = createFileRoute('/_workspace/app/billing')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyBillingPage />
    </ConsoleRouteSuspense>
  ),
});
