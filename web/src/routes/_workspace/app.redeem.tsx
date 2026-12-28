import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyRedeemPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/redeem')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyRedeemPage />
    </ConsoleRouteSuspense>
  ),
});
