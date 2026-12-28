import { createFileRoute } from '@tanstack/react-router';
import { LazyDomainManagementPage, WorkspaceUserLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/donations')({
  component: () => <WorkspaceUserLeaf render={(user) => <LazyDomainManagementPage user={user} />} />,
});
