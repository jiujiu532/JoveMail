import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminDomainRewardsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/domain-rewards/settings')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminDomainRewardsPage initialTab="config" />
    </ConsoleRouteSuspense>
  ),
});
