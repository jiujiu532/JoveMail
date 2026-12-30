import { PageHeader } from '../components/ui';
import { TaskCenterWorkbench, useTaskCenterCopy } from '../features/tasks';

export type WorkspaceTasksPageProps = {
  reconnectBaseDelayMs?: number;
};

/** W02 个人任务中心单页入口（独立于管理任务中心，仅展示本人授权任务）。 */
export function WorkspaceTasksPage({ reconnectBaseDelayMs }: WorkspaceTasksPageProps = {}) {
  const copy = useTaskCenterCopy();

  return (
    <div className="grid min-w-0 content-start gap-4 text-sm [overflow-wrap:anywhere]">
      <PageHeader title={copy.pages.app.title} hint={copy.pages.app.hint} />
      <TaskCenterWorkbench side="app" reconnectBaseDelayMs={reconnectBaseDelayMs} />
    </div>
  );
}
