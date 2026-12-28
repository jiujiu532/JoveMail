import { createFileRoute } from '@tanstack/react-router';
import { ConsoleRouteSuspense, LazyExtractorRulesPage } from '../../lib/routeViews';

export const Route = createFileRoute('/_workspace/app/extractor-rules')({
  component: () => (
    <ConsoleRouteSuspense>
      <LazyExtractorRulesPage />
    </ConsoleRouteSuspense>
  ),
});
