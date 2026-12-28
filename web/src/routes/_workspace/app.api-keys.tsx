import { createFileRoute } from '@tanstack/react-router';
import { LazyApiKeysFeature, WorkspaceUserLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/api-keys')({
  component: () => <WorkspaceUserLeaf render={(user) => <LazyApiKeysFeature user={user} />} />,
});
