import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdminDomainRewardsSettingsPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/domain-rewards/settings')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdminDomainRewardsSettingsPage />
    </ConsoleRouteSuspense>
  ),
});
