import { createFileRoute } from '@tanstack/react-router';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';

export const Route = createFileRoute('/_admin/admin/billing/rules')({
  component: () => (
    <TransitionalRouteView
      titleZh="计费规则"
      titleEn="Billing Rules"
      descriptionZh="计费规则独立路由已就绪（仅站长可见），现阶段可在订单管理的设置区查看与保存计费配置。"
      descriptionEn="The standalone billing rules route (Root only) is active; current pricing settings remain available in Orders."
      fallbackPath="/admin/billing/orders"
      fallbackLabelZh="前往订单管理"
      fallbackLabelEn="Open Orders"
    />
  ),
});
