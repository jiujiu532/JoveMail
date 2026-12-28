import { createFileRoute } from '@tanstack/react-router';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';
import { firstPermittedAdminPath } from '../../lib/routeCatalog';
import { useAppRouteRuntime } from '../../lib/routeRuntimeContext';

export const Route = createFileRoute('/_admin/admin/tasks')({
  component: AdminTasksRouteComponent,
});

function AdminTasksRouteComponent() {
  const { user } = useAppRouteRuntime();
  const fallback = firstPermittedAdminPath(user) ?? '/admin/overview';
  return (
    <TransitionalRouteView
      titleZh="站点任务中心"
      titleEn="Admin Task Center"
      descriptionZh="站点任务中心路由已按业务权限并集受控就绪，完整任务汇总将在后续阶段接入。"
      descriptionEn="The admin task center route is gated by your business permissions; unified task views will land in a later milestone."
      fallbackPath={fallback}
      fallbackLabelZh="进入可用后台入口"
      fallbackLabelEn="Open available admin page"
    />
  );
}
