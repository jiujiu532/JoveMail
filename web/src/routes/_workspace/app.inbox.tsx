import { createFileRoute } from '@tanstack/react-router';
import { WorkspaceInboxLeaf } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/inbox')({
  component: WorkspaceInboxLeaf,
});
