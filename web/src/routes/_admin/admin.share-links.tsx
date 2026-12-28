import { createFileRoute } from '@tanstack/react-router';
import { AdminRegistryLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_admin/admin/share-links')({
  component: () => <AdminRegistryLeaf page="admin-share-links" />,
});
