import { createFileRoute } from '@tanstack/react-router';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';

export const Route = createFileRoute('/_admin/admin/settings/policies')({
  component: () => (
    <TransitionalRouteView
      titleZh="全局策略"
      titleEn="Global Policies"
      descriptionZh="全局策略独立路由已就绪（仅站长可见），现阶段可在用户管理页查看与调整站点全局策略。"
      descriptionEn="The standalone global policies route (Root only) is active; current global settings remain available on the Users page."
      fallbackPath="/admin/users"
      fallbackLabelZh="前往用户管理"
      fallbackLabelEn="Open Users"
    />
  ),
});
