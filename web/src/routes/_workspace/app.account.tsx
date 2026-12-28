import { createFileRoute } from '@tanstack/react-router';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';

export const Route = createFileRoute('/_workspace/app/account')({
  component: () => (
    <TransitionalRouteView
      titleZh="账号设置"
      titleEn="Account Settings"
      descriptionZh="独立账号设置页路由已就绪，现阶段仍可通过顶栏头像菜单打开个人资料、第三方绑定与通行密钥管理。"
      descriptionEn="The standalone account settings route is active; you can also manage profile, OAuth bindings, and passkeys via the topbar avatar menu."
      fallbackPath="/app/dashboard"
      fallbackLabelZh="返回仪表盘"
      fallbackLabelEn="Back to Dashboard"
    />
  ),
});
