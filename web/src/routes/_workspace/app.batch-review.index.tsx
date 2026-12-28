import { createFileRoute } from '@tanstack/react-router';
import { LazyBatchReviewPage, WorkspaceUserLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/batch-review/')({
  component: () => <WorkspaceUserLeaf render={(user) => <LazyBatchReviewPage userId={user.id} />} />,
});
