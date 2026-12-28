import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyAdvancedMailboxesPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/advanced-mailboxes')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyAdvancedMailboxesPage />
    </ConsoleRouteSuspense>
  ),
});
