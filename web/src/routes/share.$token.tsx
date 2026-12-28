import { createFileRoute } from '@tanstack/react-router';
import { RouteNotFoundView } from '../components/layout/RouteStateViews';
import { isValidSingleSegmentParam } from '../lib/routeCatalog';
import { LazySharedMessagePage, PublicRouteSuspense } from '../lib/routeViews';

export const Route = createFileRoute('/share/$token')({
  component: ShareTokenRouteComponent,
});

function ShareTokenRouteComponent() {
  const { token } = Route.useParams();
  if (!isValidSingleSegmentParam(token, { alreadyDecoded: true })) {
    return <RouteNotFoundView pathname={`/share/${token}`} reason="invalid-share" />;
  }

  // P13 分享查看独立运行，不依赖控制台会话，不进登录回跳
  return (
    <PublicRouteSuspense>
      <LazySharedMessagePage key={token} token={token} />
    </PublicRouteSuspense>
  );
}
