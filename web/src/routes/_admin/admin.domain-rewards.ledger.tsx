import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminDomainRewardsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/domain-rewards/ledger')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminDomainRewardsPage initialTab="ledgers" />
    </ConsoleRouteSuspense>
  ),
});
