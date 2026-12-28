import { createFileRoute } from '@tanstack/react-router';
import { LazyDashboard, WorkspaceUserLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/dashboard')({
  component: () => <WorkspaceUserLeaf render={(user) => <LazyDashboard user={user} />} />,
});
