import { createFileRoute } from '@tanstack/react-router';
import { BatchReviewDetailLeaf } from '../../lib/routeViews';

// D02 动态任务详情：仅接受合法正整数 taskId，非法值返回 404
export const Route = createFileRoute('/_workspace/app/batch-review/$taskId')({
  component: BatchReviewTaskRouteComponent,
});

function BatchReviewTaskRouteComponent() {
  const { taskId } = Route.useParams();
  return <BatchReviewDetailLeaf taskId={taskId} />;
}
