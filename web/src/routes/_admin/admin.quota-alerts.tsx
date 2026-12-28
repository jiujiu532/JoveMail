import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/quota-alerts')({
  component: () => <AdminRegistryLeaf page="admin-quota-alerts" />,
});
