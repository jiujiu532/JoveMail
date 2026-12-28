import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/billing/orders')({
  component: () => <AdminRegistryLeaf page="admin-orders" />,
});
