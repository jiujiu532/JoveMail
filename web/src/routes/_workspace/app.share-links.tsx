import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyShareLinksPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/share-links')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyShareLinksPage />
    </ConsoleRouteSuspense>
  ),
});
