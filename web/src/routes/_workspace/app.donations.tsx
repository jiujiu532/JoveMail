import { createFileRoute } from '@tanstack/react-router';
import { LazyDonationsPage, WorkspaceUserLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/donations')({
  component: () => <WorkspaceUserLeaf render={(user) => <LazyDonationsPage user={user} />} />,
});
