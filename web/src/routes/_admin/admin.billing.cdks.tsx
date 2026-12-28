import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/billing/cdks')({
  component: () => <AdminRegistryLeaf page="admin-cdk" />,
});
