import { useEffect } from 'react';
import { createFileRoute, useLocation } from '@tanstack/react-router';
import { CenteredState } from '../../components/shared';
import { mailPlaneNavFlags, useMailPlanes } from '../../hooks/useMailPlanes';
import { normalizePathname, resolveWorkspaceLandingPath } from '../../lib/routeCatalog';
import { navigateViaRouter } from '../../lib/routerBridge';
import { useText } from '../../locales';
import { useAppStore } from '../../store';

export const Route = createFileRoute('/_workspace/app/')({
  component: WorkspaceIndexRedirectComponent,
});

function WorkspaceIndexRedirectComponent() {
  const location = useLocation();
  const text = useText();
  const lastWorkspacePage = useAppStore((state) => state.lastWorkspacePage);
  const mailPlanes = useMailPlanes();
  const isAppRoot = normalizePathname(location.pathname) === '/app';

  useEffect(() => {
    if (!isAppRoot) return;
    // 若上次工作台页面依赖邮箱平面开关（inbox / advanced-mailboxes），等平面配置加载完成再决定落点
    const needsPlaneCheck =
      lastWorkspacePage === 'inbox' || lastWorkspacePage === 'advanced-mailboxes';
    if (needsPlaneCheck && mailPlanes.isLoading) return;
    const target = resolveWorkspaceLandingPath(
      lastWorkspacePage,
      mailPlaneNavFlags(mailPlanes.data)
    );
    navigateViaRouter(target, { replace: true, ignoreBlocker: true });
  }, [isAppRoot, lastWorkspacePage, mailPlanes.data, mailPlanes.isLoading]);

  return <CenteredState>{text.common.loading}</CenteredState>;
}
