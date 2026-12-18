import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, ListChecks, Plus, RefreshCw } from 'lucide-react';
import { EmptyState, IconButton, LoadingState } from '../components/shared';
import { Badge, Button, PageHeader, Panel } from '../components/ui';
import { listTasks, taskKey } from '../features/batch-review/api';
import { DraftForm } from '../features/batch-review/DraftForm';
import { TaskDetail } from '../features/batch-review/TaskDetail';
import { useReviewText } from '../features/batch-review/useReviewText';
import '../styles/automation.css';

type Props = { userId: number; initialEmails?: string[] };
type View =
  | { type: 'list' }
  | { type: 'new'; emails: string[] }
  | { type: 'task'; id: number; created?: boolean };

export function BatchReviewPage(props: Props) {
  return <Workspace key={props.userId} {...props} />;
}

function Workspace({ userId, initialEmails }: Props) {
  const { t, title } = useReviewText();
  const client = useQueryClient();
  const [view, setView] = useState<View>(() =>
    initialEmails?.length ? { type: 'new', emails: initialEmails } : { type: 'list' }
  );
  const back = () => setView({ type: 'list' });
  return (
    <div className="grid min-w-0 content-start gap-3 text-sm [overflow-wrap:anywhere]">
      <PageHeader
        title={title}
        hint={t(
          '使用已建的域名邮箱逐址核对。离页后任务继续，可随时回来查看。',
          'Review existing domain mailboxes address by address. Tasks continue when you leave.'
        )}
      />
      {view.type === 'list' && <TaskList userId={userId} onOpen={setView} />}
      {view.type === 'new' && (
        <DraftForm
          userId={userId}
          initialEmails={view.emails}
          onBack={back}
          onCreated={(task) => {
            client.setQueryData(taskKey(userId, task.id), task);
            setView({ type: 'task', id: task.id, created: true });
          }}
        />
      )}
      {view.type === 'task' && (
        <TaskDetail
          key={view.id}
          userId={userId}
          id={view.id}
          created={view.created}
          onBack={back}
          onReuse={(emails) => setView({ type: 'new', emails })}
        />
      )}
    </div>
  );
}

function TaskList({ userId, onOpen }: { userId: number; onOpen: (view: View) => void }) {
  const { t, common, status, modeLabel, date, loadFailed } = useReviewText();
  const list = useQuery({
    queryKey: ['batch-tasks', userId, 'list'],
    queryFn: ({ signal }) => listTasks(signal),
    refetchOnMount: 'always',
    gcTime: 0,
  });
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{t('我的任务', 'My tasks')}</h2>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            leadingIcon={<Plus size={15} />}
            onClick={() => onOpen({ type: 'new', emails: [] })}
          >
            {t('新建任务', 'New task')}
          </Button>
          <IconButton
            title={common.refresh}
            disabled={list.isFetching}
            onClick={() => list.refetch()}
          >
            <RefreshCw size={15} className={list.isFetching ? 'animate-spin' : ''} />
          </IconButton>
        </div>
      </div>
      {list.isPending ? (
        <LoadingState label={common.loading} />
      ) : list.isError ? (
        <EmptyState
          tone="error"
          label={loadFailed}
          action={
            <Button size="sm" variant="secondary" onClick={() => list.refetch()}>
              {common.retry}
            </Button>
          }
        />
      ) : !list.data.length ? (
        <EmptyState
          icon={<ListChecks />}
          label={t('还没有核对任务', 'No tasks yet')}
          description={t(
            '从已有域名邮箱中选择，或粘贴地址清单。预览通过后再启动。',
            'Choose existing domain mailboxes or paste addresses. Preview the list before starting.'
          )}
        />
      ) : (
        <Panel padding="none">
          <ul className="divide-y divide-[var(--border)]">
            {list.data.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  className="flex w-full flex-wrap items-center gap-3 rounded-md p-4 text-left hover:bg-[var(--soft)]"
                  aria-label={`${t('打开任务', 'Open task')} #${task.id}`}
                  onClick={() => onOpen({ type: 'task', id: task.id })}
                >
                  <span className="grid min-w-0 flex-1 basis-48 gap-1">
                    <strong className="font-semibold">
                      {task.name} <span className="text-[var(--muted)]">#{task.id}</span>
                    </strong>
                    <span className="text-xs text-[var(--muted)]">
                      {modeLabel(task.mode)} · {date(task.created_at)}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
                    <Badge variant="secondary">{status[task.status]}</Badge>
                    {status.confirmed} {task.confirmed} / {task.total}
                    {task.pending > 0 && (
                      <span>
                        {status.pending} {task.pending}
                      </span>
                    )}
                    <ChevronRight size={15} aria-hidden="true" />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </>
  );
}
