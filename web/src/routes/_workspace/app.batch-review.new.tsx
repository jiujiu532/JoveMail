import { createFileRoute } from '@tanstack/react-router';
import { BatchReviewNewLeaf } from '../../lib/routeViews';

// D01 静态 `/app/batch-review/new` 路由，与动态 `$taskId` 严格互斥
export const Route = createFileRoute('/_workspace/app/batch-review/new')({
  component: BatchReviewNewLeaf,
});
