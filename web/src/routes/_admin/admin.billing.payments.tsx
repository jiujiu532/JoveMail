import { createFileRoute } from '@tanstack/react-router';
import { TransitionalRouteView } from '../../components/layout/RouteStateViews';

export const Route = createFileRoute('/_admin/admin/billing/payments')({
  component: () => (
    <TransitionalRouteView
      titleZh="支付配置"
      titleEn="Payment Settings"
      descriptionZh="支付配置独立路由已就绪（仅站长可见），现阶段可在订单管理的设置区查看与保存支付通道配置。"
      descriptionEn="The standalone payment settings route (Root only) is active; current payment channel settings remain available in Orders."
      fallbackPath="/admin/billing/orders"
      fallbackLabelZh="前往订单管理"
      fallbackLabelEn="Open Orders"
    />
  ),
});
