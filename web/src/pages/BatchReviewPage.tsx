import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, ListChecks, Plus, RefreshCw, Search, X } from 'lucide-react';
import { EmptyState, IconButton, LoadingState, SelectDropdown } from '../components/shared';
import { Badge, Button, PageHeader, Panel } from '../components/ui';
import { listTasks, taskKey } from '../features/batch-review/api';
import { DraftForm } from '../features/batch-review/DraftForm';
import { TaskDetail } from '../features/batch-review/TaskDetail';
import type { Mode, Task } from '../features/batch-review/types';
import { useReviewText } from '../features/batch-review/useReviewText';
import { getAppRouterBridge, navigateViaRouter } from '../lib/routerBridge';
import '../styles/automation.css';

type Props = { userId: number; initialEmails?: string[] };
type View =
  | { type: 'list' }
  | { type: 'new'; emails: string[] }
  | { type: 'task'; id: number; created?: boolean };

type StatusFilter = 'all' | 'draft' | 'active' | 'partial' | 'completed' | 'stopped';
type ModeFilter = 'all' | Mode;
type SortKey = 'newest' | 'progress' | 'total';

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
  const handleOpen = (next: View) => {
    // 挂在 TanStack Router 宿主下时直接走标准对象子页 D01/D02，未挂路由器时保持本地视图回退兼容既有单测
    if (getAppRouterBridge()) {
      if (next.type === 'new') {
        navigateViaRouter('/app/batch-review/new');
        return;
      }
      if (next.type === 'task') {
        navigateViaRouter(`/app/batch-review/${next.id}`);
        return;
      }
    }
    setView(next);
  };
  return (
    <div className="grid min-w-0 content-start gap-4 text-sm [overflow-wrap:anywhere]">
      <PageHeader
        title={title}
        hint={t(
          '使用已建的域名邮箱逐址核对。离页后任务继续，可随时回来查看。',
          'Review existing domain mailboxes address by address. Tasks continue when you leave.'
        )}
      />
      {view.type === 'list' && <TaskList userId={userId} onOpen={handleOpen} />}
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

function taskStatusVariant(status: string) {
  if (status === 'completed') return 'success' as const;
  if (status === 'running' || status === 'checking') return 'default' as const;
  if (status === 'stopped') return 'warning' as const;
  return 'secondary' as const;
}

/** 按筛选状态匹配任务（进行中合并 running / checking） */
function matchesStatusFilter(task: Task, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'active') return task.status === 'running' || task.status === 'checking';
  return task.status === filter;
}

/** 计算任务确认进度比例，用于排序 */
function taskProgressRatio(task: Task): number {
  return task.total > 0 ? task.confirmed / task.total : 0;
}

function TaskList({ userId, onOpen }: { userId: number; onOpen: (view: View) => void }) {
  const { t, common, status, modeLabel, date, loadFailed } = useReviewText();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [modeFilter, setModeFilter] = useState<ModeFilter>('all');
  const [sortBy, setSortBy] = useState<SortKey>('newest');

  const list = useQuery({
    queryKey: ['batch-tasks', userId, 'list'],
    queryFn: ({ signal }) => listTasks(signal),
    refetchOnMount: 'always',
    gcTime: 0,
  });
  const tasks = useMemo(() => list.data ?? [], [list.data]);

  // 只读统计摘要（按任务整体状态汇总）
  const activeCount = tasks.filter(
    (item) => item.status === 'running' || item.status === 'checking' || item.status === 'partial'
  ).length;
  const completedCount = tasks.filter((item) => item.status === 'completed').length;
  const draftCount = tasks.filter((item) => item.status === 'draft').length;

  const normalizedSearch = search.trim().toLowerCase();
  const hasActiveFilter =
    Boolean(normalizedSearch) || statusFilter !== 'all' || modeFilter !== 'all';

  const resetFilters = () => {
    setSearch('');
    setStatusFilter('all');
    setModeFilter('all');
  };

  // 客户端筛选与排序
  const filteredTasks = useMemo(() => {
    const matched = tasks.filter((task) => {
      if (!matchesStatusFilter(task, statusFilter)) return false;
      if (modeFilter !== 'all' && task.mode !== modeFilter) return false;
      if (!normalizedSearch) return true;
      const idToken = `#${task.id}`;
      return (
        task.name.toLowerCase().includes(normalizedSearch) ||
        idToken.includes(normalizedSearch) ||
        String(task.id).includes(normalizedSearch)
      );
    });

    return [...matched].sort((a, b) => {
      if (sortBy === 'progress') {
        return (
          taskProgressRatio(b) - taskProgressRatio(a) ||
          b.confirmed - a.confirmed ||
          b.id - a.id
        );
      }
      if (sortBy === 'total') {
        return b.total - a.total || b.id - a.id;
      }
      const bTime = Date.parse(b.created_at) || 0;
      const aTime = Date.parse(a.created_at) || 0;
      return bTime - aTime || b.id - a.id;
    });
  }, [modeFilter, normalizedSearch, sortBy, statusFilter, tasks]);

  return (
    <>
      <div
        className="console-list-toolbar"
        role="toolbar"
        aria-label={t('批量核对任务筛选与排序工具栏', 'Batch review tasks toolbar')}
      >
        <div className="console-list-toolbar-row">
          <div className="console-list-toolbar-left">
            <label className="table-toolbar-search console-list-toolbar-search">
              <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('搜索任务名称或 #ID...', 'Search task name or #ID...')}
                aria-label={t('搜索核对任务', 'Search review tasks')}
              />
              {search ? (
                <button
                  type="button"
                  className="table-toolbar-search-clear"
                  onClick={() => setSearch('')}
                  aria-label={common.clear}
                  title={common.clear}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </label>
            <SelectDropdown
              size="sm"
              className={`console-toolbar-select${statusFilter !== 'all' ? ' is-active' : ''}`}
              value={statusFilter}
              ariaLabel={t('按状态筛选任务', 'Filter tasks by status')}
              onChange={(next) => setStatusFilter(next as StatusFilter)}
              options={[
                { value: 'all', label: t('全部状态', 'All statuses') },
                { value: 'draft', label: t('草稿', 'Draft') },
                { value: 'active', label: t('进行中', 'In progress') },
                { value: 'partial', label: t('部分启动', 'Partially started') },
                { value: 'completed', label: t('已完成', 'Completed') },
                { value: 'stopped', label: t('已终止', 'Stopped') },
              ]}
            />
            <SelectDropdown
              size="sm"
              className={`console-toolbar-select${modeFilter !== 'all' ? ' is-active' : ''}`}
              value={modeFilter}
              ariaLabel={t('按模式筛选任务', 'Filter tasks by mode')}
              onChange={(next) => setModeFilter(next as ModeFilter)}
              options={[
                { value: 'all', label: t('全部模式', 'All modes') },
                { value: 'precise', label: t('精准核对', 'Precise') },
                { value: 'quick', label: t('快速收信', 'Quick') },
              ]}
            />
            {hasActiveFilter ? (
              <button
                type="button"
                className="console-toolbar-reset"
                onClick={resetFilters}
              >
                {common.reset}
              </button>
            ) : null}
          </div>
          <div className="console-list-toolbar-right">
            <SelectDropdown
              size="sm"
              align="end"
              className={`console-toolbar-select${sortBy !== 'newest' ? ' is-active' : ''}`}
              value={sortBy}
              ariaLabel={t('任务排序方式', 'Sort tasks')}
              onChange={(next) => setSortBy(next as SortKey)}
              options={[
                { value: 'newest', label: t('最新创建', 'Newest first') },
                { value: 'progress', label: t('按进度排序', 'By progress') },
                { value: 'total', label: t('目标最多', 'Most targets') },
              ]}
            />
            <Button
              variant="primary"
              size="sm"
              leadingIcon={<Plus size={15} />}
              onClick={() => onOpen({ type: 'new', emails: [] })}
            >
              {t('新建任务', 'New task')}
            </Button>
          </div>
        </div>

        <div className="toolbar-selection-row">
          {list.isSuccess ? (
            <div className="batch-stat-pills" aria-label={t('任务概览统计', 'Task summary')}>
              <span className="batch-stat-pill">
                <span>{t('全部任务', 'All tasks')}</span>
                <span className="batch-stat-pill-value">{tasks.length}</span>
              </span>
              <span className="batch-stat-pill is-warn">
                <span>{t('进行中', 'In progress')}</span>
                <span className="batch-stat-pill-value">{activeCount}</span>
              </span>
              <span className="batch-stat-pill is-good">
                <span>{t('已完成', 'Completed')}</span>
                <span className="batch-stat-pill-value">{completedCount}</span>
              </span>
              <span className="batch-stat-pill is-primary">
                <span>{t('草稿', 'Draft')}</span>
                <span className="batch-stat-pill-value">{draftCount}</span>
              </span>
            </div>
          ) : (
            <div />
          )}
          <div className="flex items-center gap-2">
            {list.isSuccess && hasActiveFilter ? (
              <span className="text-xs text-[var(--muted)] tabular-nums">
                {t(
                  `已匹配 ${filteredTasks.length} / ${tasks.length}`,
                  `Showing ${filteredTasks.length} / ${tasks.length}`
                )}
              </span>
            ) : null}
            <IconButton
              title={common.refresh}
              disabled={list.isFetching}
              onClick={() => list.refetch()}
              className={`!h-7 !w-7 !min-h-7 ${list.isFetching ? 'is-pending' : ''}`}
            >
              <RefreshCw size={14} className={list.isFetching ? 'animate-spin' : ''} />
            </IconButton>
          </div>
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
      ) : !tasks.length ? (
        <EmptyState
          icon={<ListChecks />}
          label={t('还没有核对任务', 'No tasks yet')}
          description={t(
            '批量监听一批域名邮箱是否按时收到目标邮件，自动核对结果并支持人工复核与任务专用只读 API。',
            'Monitor a batch of domain mailboxes for expected emails, auto-verify results, and support manual review plus task-scoped read-only API access.'
          )}
        />
      ) : !filteredTasks.length ? (
        <EmptyState
          icon={<Search size={18} strokeWidth={1.65} />}
          tone="neutral"
          compact
          label={t('没有符合筛选条件的核对任务', 'No matching review tasks')}
          description={t(
            '尝试调整搜索关键词、状态或模式筛选条件。',
            'Try adjusting the search query, status, or mode filters.'
          )}
          action={
            <Button size="sm" variant="secondary" onClick={resetFilters}>
              {common.reset}
            </Button>
          }
        />
      ) : (
        <Panel padding="none" className="overflow-hidden">
          <ul className="divide-y divide-[var(--border)]">
            {filteredTasks.map((task) => {
              const progressPct =
                task.total > 0 ? Math.min(100, Math.round((task.confirmed / task.total) * 100)) : 0;
              return (
                <li key={task.id}>
                  <button
                    type="button"
                    className="batch-task-row"
                    aria-label={`${t('打开任务', 'Open task')} #${task.id}`}
                    onClick={() => onOpen({ type: 'task', id: task.id })}
                  >
                    <span className="grid min-w-0 flex-1 basis-52 gap-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <strong className="font-semibold text-[var(--foreground)]">
                          {task.name}{' '}
                          <span className="font-mono text-xs font-normal text-[var(--muted)]">
                            #{task.id}
                          </span>
                        </strong>
                      </span>
                      <span className="text-xs text-[var(--muted)]">
                        {modeLabel(task.mode)} · {date(task.created_at)}
                      </span>
                    </span>
                    <span className="flex flex-wrap items-center gap-2.5 text-xs tabular-nums">
                      <Badge size="sm" variant={taskStatusVariant(task.status)}>
                        {status[task.status]}
                      </Badge>
                      <span className="inline-flex items-center gap-2 text-[var(--foreground)]">
                        <span className="batch-row-progress" aria-hidden="true">
                          <span
                            className="batch-row-progress-fill block"
                            style={{ width: `${progressPct}%` }}
                          />
                        </span>
                        <span className="tabular-nums">
                          {status.confirmed} {task.confirmed} / {task.total}
                        </span>
                      </span>
                      {task.pending > 0 && (
                        <span className="text-[var(--muted)]">
                          {status.pending} {task.pending}
                        </span>
                      )}
                      <ChevronRight
                        size={15}
                        className="batch-task-row-arrow"
                        aria-hidden="true"
                      />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Panel>
      )}
    </>
  );
}
