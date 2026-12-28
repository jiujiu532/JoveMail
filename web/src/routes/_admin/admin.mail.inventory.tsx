import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/mail/inventory')({
  component: () => <AdminRegistryLeaf page="admin-remote-pools" />,
});
