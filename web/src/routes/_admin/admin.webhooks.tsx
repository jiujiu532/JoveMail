import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/webhooks')({
  component: () => <AdminRegistryLeaf page="admin-webhooks" />,
});
