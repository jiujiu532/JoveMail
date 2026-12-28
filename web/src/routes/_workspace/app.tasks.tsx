import { createFileRoute } from '@tanstack/react-router';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';

export const Route = createFileRoute('/_workspace/app/tasks')({
  component: () => (
    <TransitionalRouteView
      titleZh="个人任务中心"
      titleEn="Personal Tasks"
      descriptionZh="个人任务中心路由已就绪，完整任务列表将在后续阶段接入。"
      descriptionEn="The personal task center route is active; the unified task list will land in a later milestone."
      fallbackPath="/app/batch-review"
      fallbackLabelZh="前往批量核对"
      fallbackLabelEn="Open Batch Review"
    />
  ),
});
