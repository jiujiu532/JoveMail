import { createFileRoute } from '@tanstack/react-router';
import { LazyUsersPage, WorkspaceUserLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/users')({
  component: () => <WorkspaceUserLeaf render={(user) => <LazyUsersPage currentUser={user} />} />,
});
