import { AdminPageFrame } from '../components/AdminPageFrame';
import { RootWorkerOfflineBanner } from '../components/RootWorkerOfflineBanner';
import { TaskCenterWorkbench, useTaskCenterCopy } from '../../tasks';

export type AdminTasksPageProps = {
  reconnectBaseDelayMs?: number;
};

/** A02 管理任务中心单页入口（自带 AdminPageFrame，不套 ConsoleHubHeader；仅只读展示有权站点共享任务，零个人任务）。 */
export function AdminTasksPage({ reconnectBaseDelayMs }: AdminTasksPageProps = {}) {
  const copy = useTaskCenterCopy();

  return (
    <AdminPageFrame title={copy.pages.admin.title} description={copy.pages.admin.hint}>
      <RootWorkerOfflineBanner showTasksLink={false} />
      <TaskCenterWorkbench side="admin" reconnectBaseDelayMs={reconnectBaseDelayMs} />
    </AdminPageFrame>
  );
}
