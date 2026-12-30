import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CopyPlus, KeyRound, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { ConfirmModal, EmptyState, IconButton, LoadingState } from '../../components/shared';
import { Badge, Button, Panel } from '../../components/ui';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { useVisibleRefetchInterval } from '../../hooks/useVisibleRefetchInterval';
import { runDeleteEffect } from '../../lib/feedback';
import {
  appBatchTaskItemsRootKey,
  appBatchTasksRootKey,
  changeTask,
  getTask,
  isActive,
  isRejection,
  taskKey,
} from './api';
import type { TaskChange } from './api';
import { returnToBatchReviewList } from './returnNavigation';
import type { Target } from './types';
import { CorrectionDialog } from './CorrectionDialog';
import { ResultList } from './ResultList';
import { TaskAccess } from './TaskAccess';
import { useReviewText } from './useReviewText';

type Props = {
  userId: number;
  id: number;
  created?: boolean;
  onBack: () => void;
  onReuse: (emails: string[]) => void;
};
type Confirm = 'split' | 'delete' | { roundId: number };

export function TaskDetail({ userId, id, created, onBack, onReuse }: Props) {
  const { t, title, status, date, common, modeLabel, back, discard, loadFailed, writeError } =
    useReviewText();
  const client = useQueryClient();
  const key = taskKey(userId, id);
  const [edits, setEdits] = useState<Record<number, string>>({});
  const [confirm, setConfirm] = useState<Confirm>();
  // 弹窗保存打开时的对象，轮询不能把用户的确认转给下一轮或新版结论。
  const [review, setReview] = useState<Target>();
  const [showAccess, setShowAccess] = useState(false);
  const [dissolving, setDissolving] = useState(false);
  const detailRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const lastSyncedTaskUpdateRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const interval = useVisibleRefetchInterval(3000);
  const mutation = useMutation({
    mutationFn: (change: TaskChange) => changeTask(id, change),
    onMutate: () => client.cancelQueries({ queryKey: key, exact: true }),
    onError: () => setConfirm(undefined),
    retry: false,
    gcTime: 0,
  });
  const read = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => getTask(id, signal),
    staleTime: Infinity,
    refetchOnMount: created ? false : 'always',
    refetchInterval: ({ state }) =>
      isActive(state.data) && !isRejection(state.error) ? interval : false,
    retry: false,
    enabled: !mutation.isPending && !dissolving,
    gcTime: 0,
  });
  // 轮询或后台刷新使任务快照更新后，同步刷新逐址结果分页查询
  useEffect(() => {
    if (!read.dataUpdatedAt) return;
    if (lastSyncedTaskUpdateRef.current === 0) {
      lastSyncedTaskUpdateRef.current = read.dataUpdatedAt;
      return;
    }
    if (read.dataUpdatedAt !== lastSyncedTaskUpdateRef.current) {
      lastSyncedTaskUpdateRef.current = read.dataUpdatedAt;
      void client.invalidateQueries({ queryKey: appBatchTaskItemsRootKey(userId, id) });
    }
  }, [client, id, read.dataUpdatedAt, userId]);

  // 查询和写响应共用同一个任务快照，切换任务、登出后不再应用旧响应。
  const task = isRejection(read.error) ? undefined : read.data;
  const rows = task?.targets ?? [];
  const active = isActive(task);
  const pending = rows.filter((row) => row.status === 'pending' && !row.round_id);
  const changed = pending.filter(
    ({ id, expected }) => edits[id] !== undefined && edits[id].trim() !== (expected ?? '')
  );
  const dirty = changed.length > 0;
  useDirtyNavigationGuard(dirty, discard);
  const versioned = mutation.variables?.action === 'correct' || mutation.variables?.action === 'stop';
  const needsCheck =
    mutation.isError &&
    (!isRejection(mutation.error) || (versioned && mutation.error.httpStatus === 409));
  const blocked = mutation.isPending || dissolving || needsCheck || read.isError;
  const canStart = (task?.status === 'draft' || task?.status === 'partial') && pending.length > 0;
  const supplement = !!task?.first_started_at || !!task?.rounds?.length;
  const ready = pending.filter((row) => !row.problem).length;
  const requiresExpected =
    task?.mode === 'precise' &&
    rows.some(
      (row) => row.problem === 'missing_expected' || (edits[row.id] ?? row.expected)?.trim()
    );
  const eligible = pending.filter((row) => {
    if (row.problem && row.problem !== 'missing_expected') return false;
    return !requiresExpected || !!(edits[row.id] ?? row.expected)?.trim();
  }).length;
  const activeRounds = task?.rounds?.filter(
    (r) => r.status === 'running' || r.status === 'checking'
  );
  const roundId = activeRounds?.length === 1 ? activeRounds[0].id : undefined;
  const canStop = !!roundId && Number.isSafeInteger(roundId) && roundId > 0;
  const startTitle = supplement ? t('启动补充轮', 'Start follow-up') : t('启动整批', 'Start all');
  const splitTitle = t('仅启动就绪项', 'Start ready targets only');
  const stopTitle = t('终止本轮', 'Stop round');
  const deleteTitle = t('删除任务', 'Delete task');
  const reviewCount = rows.filter((row) => row.status === 'review').length;
  const incompleteCount = rows.filter((row) => row.status === 'incomplete').length;
  const waitingCount = rows.filter((row) => row.status === 'waiting').length;
  const attentionCount = rows.filter(
    (row) =>
      row.status === 'review' ||
      row.status === 'incomplete' ||
      row.status === 'missed' ||
      row.status === 'stopped'
  ).length;
  const pendingReviewCount = (task?.pending ?? 0) + waitingCount;
  const statusVariant = (value: string) => {
    if (value === 'completed') return 'success' as const;
    if (value === 'running' || value === 'checking') return 'default' as const;
    if (value === 'stopped') return 'warning' as const;
    return 'secondary' as const;
  };

  function submit(change: TaskChange) {
    if (blocked) return;
    mutation.mutate(change, {
      onSuccess: async (result) => {
        setConfirm(undefined);
        if (!result) {
          if (change.action === 'delete') {
            setDissolving(true);
            try {
              // 先让确认弹窗退场一帧，再对任务详情容器播放向上消散动效
              await new Promise<void>((resolve) => {
                if (typeof requestAnimationFrame === 'function') {
                  requestAnimationFrame(() => resolve());
                } else {
                  resolve();
                }
              });
              await runDeleteEffect(detailRef.current, { duration: 360, direction: 'up' });
            } finally {
              if (mountedRef.current) setDissolving(false);
            }
          }
          client.removeQueries({ queryKey: key });
          client.removeQueries({ queryKey: appBatchTaskItemsRootKey(userId, id) });
          void client.invalidateQueries({ queryKey: appBatchTasksRootKey(userId) });
          if (mountedRef.current) onBack();
          return;
        }
        client.setQueryData(key, result);
        void client.invalidateQueries({ queryKey: appBatchTaskItemsRootKey(userId, id) });
        void client.invalidateQueries({ queryKey: appBatchTasksRootKey(userId) });
        if (change.action === 'start') setEdits({});
        if (change.action === 'correct') setReview(undefined);
      },
    });
  }
  function start(split: boolean) {
    // 仅传未启动行发生变化的预期，原地址逐字保留，范围由服务端再次校验。
    const targets = changed.map(({ id, email }) => ({ email, expected: edits[id].trim() }));
    submit({ action: 'start', body: targets.length ? { split, targets } : { split } });
  }
  function refresh() {
    if (mutation.isPending) return;
    void client.invalidateQueries({ queryKey: appBatchTaskItemsRootKey(userId, id) });
    void read.refetch().then((result) => {
      if (result.isSuccess) mutation.reset();
    });
  }
  const leave = () => !dirty || window.confirm(discard);

  return (
    <>
      <section ref={detailRef} className="grid min-w-0 content-start gap-4">
        <div className="batch-detail-bar">
        <Button
          size="sm"
          variant="ghost"
          leadingIcon={<ArrowLeft size={15} />}
          onClick={() => {
            if (leave()) returnToBatchReviewList(userId, onBack);
          }}
        >
          {back}
        </Button>
        <div className="batch-detail-bar-actions">
          {task && (
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={mutation.isPending}
                leadingIcon={<CopyPlus size={15} />}
                onClick={() => {
                  if (leave()) onReuse(rows.map(({ email }) => email));
                }}
              >
                {t('复用地址', 'Reuse addresses')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<KeyRound size={15} />}
                aria-expanded={showAccess}
                onClick={() => setShowAccess(!showAccess)}
              >
                {t('只读授权', 'Read-only access')}
              </Button>
              <span className="batch-bar-divider" aria-hidden="true" />
              <IconButton
                title={deleteTitle}
                disabled={blocked}
                onClick={() => setConfirm('delete')}
              >
                <Trash2 size={15} />
              </IconButton>
            </>
          )}
          <IconButton
            title={common.refresh}
            disabled={read.isFetching || mutation.isPending}
            onClick={refresh}
          >
            <RefreshCw size={15} className={read.isFetching ? 'animate-spin' : ''} />
          </IconButton>
        </div>
      </div>
      {read.isPending && <LoadingState label={common.loading} />}
      {read.isError && (
        <EmptyState
          variant="quiet"
          tone="error"
          label={isRejection(read.error) ? read.error.message : loadFailed}
          description={
            task ? t('下方为上次读取结果。', 'Showing the last successful read.') : undefined
          }
          action={
            <Button size="sm" variant="secondary" onClick={refresh}>
              {common.retry}
            </Button>
          }
        />
      )}
      {mutation.error && !review && (
        <div role="alert" className="batch-alert-banner">
          <span>{writeError(mutation.error, versioned)}</span>
          <Button size="sm" variant="secondary" onClick={refresh}>
            {common.refresh}
          </Button>
        </div>
      )}
      {task && (
        <>
          <Panel className="grid min-w-0 gap-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2 className="min-w-0 text-base font-semibold">
                  {task.name}{' '}
                  <span className="font-mono text-xs font-normal text-[var(--muted)]">#{id}</span>
                </h2>
                <Badge size="sm" variant={statusVariant(task.status)}>
                  {status[task.status]}
                </Badge>
              </div>
              <span className="font-mono text-xs tabular-nums text-[var(--muted)]" aria-live="polite">
                <strong className="text-[var(--foreground)]">
                  {status.confirmed} {task.confirmed} / {task.total}
                </strong>
                {' · '}
                {status.pending} {task.pending} · {status.review} {reviewCount} · {status.incomplete}{' '}
                {incompleteCount}
              </span>
            </div>
            <div className="batch-stat-pills" aria-label={t('本任务统计', 'Task statistics')}>
              <span className="batch-stat-pill">
                <span>{t('总地址', 'Total')}</span>
                <span className="batch-stat-pill-value">{task.total}</span>
              </span>
              <span className="batch-stat-pill is-good">
                <span>{status.confirmed}</span>
                <span className="batch-stat-pill-value">{task.confirmed}</span>
              </span>
              <span className="batch-stat-pill is-warn">
                <span>{t('待核对', 'Pending')}</span>
                <span className="batch-stat-pill-value">{pendingReviewCount}</span>
              </span>
              <span className="batch-stat-pill is-bad">
                <span>{t('需人工 / 异常', 'Attention')}</span>
                <span className="batch-stat-pill-value">{attentionCount}</span>
              </span>
            </div>
            <progress
              className="h-1.5 w-full accent-[var(--accent)]"
              aria-label={`${title} · ${status.confirmed}`}
              value={task.confirmed}
              max={task.total}
            />
            <div className="batch-detail-meta-strip">
              <span className="batch-detail-meta-item">
                <strong>{modeLabel(task.mode)}</strong> · {task.duration_minutes}{' '}
                {t('分钟', 'min')}
              </span>
              {task.sender && (
                <span className="batch-detail-meta-item">
                  <span>{t('完整发件地址', 'Exact sender address')}</span>
                  <strong>{task.sender}</strong>
                </span>
              )}
              {task.subject && (
                <span className="batch-detail-meta-item">
                  <span>{t('主题包含', 'Subject contains')}</span>
                  <strong>{task.subject}</strong>
                </span>
              )}
              {task.contains && (
                <span className="batch-detail-meta-item">
                  <span>{t('纯文本正文包含', 'Plain text body contains')}</span>
                  <strong>{task.contains}</strong>
                </span>
              )}
            </div>
            {!!task.rounds?.length && (
              <ol className="batch-detail-rounds">
                {task.rounds.map((round) => (
                  <li key={round.id} className="batch-detail-round-row">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-semibold text-[var(--foreground)]">
                        {t('轮次', 'Round')} #{round.id}
                      </span>
                      <Badge size="sm" variant={statusVariant(round.status)}>
                        {status[round.status]}
                      </Badge>
                      <span className="font-mono text-[var(--muted)]">
                        {status.confirmed} {round.confirmed} / {round.total}
                      </span>
                    </span>
                    <span className="font-mono text-[var(--muted)]">
                      {date(round.started_at)} – {date(round.deadline)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
            {active && (
              <div className="batch-detail-actions-box">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[var(--muted)]">
                    {task.status === 'checking'
                      ? t(
                          '只补核截止前本站已接收的信。',
                          'Only messages received before the deadline are being checked.'
                        )
                      : t(
                          '按本站接收时间核对，离页后继续。',
                          'Checked by arrival time. The round continues when you leave.'
                        )}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={blocked || !canStop}
                    leadingIcon={<Square size={13} />}
                    onClick={() => canStop && setConfirm({ roundId })}
                  >
                    {stopTitle}
                  </Button>
                </div>
              </div>
            )}
            {canStart && (
              <div className="batch-detail-actions-box">
                <div className="grid gap-1">
                  <p className="text-xs leading-5 text-[var(--muted)]">
                    {supplement
                      ? task.mode === 'precise'
                        ? t(
                            '只补充未启动项。同一目标可回查到首次开轮，更改已填写的预期值后仅查本轮新信。',
                            'Only unstarted targets enter a follow-up. The same target can look back to the first start. Changing an existing value limits checks to new arrivals.'
                          )
                        : t(
                            '补充轮只等待未启动地址在本轮开始后的新信。',
                            'A follow-up only waits for new arrivals after each remaining address starts.'
                          )
                      : t(
                          '预览清单后再启动。整批要求全部就绪，启动后地址和目标固定。',
                          'Review the list first. Starting all requires every target to be ready. Targets are fixed once started.'
                        )}
                  </p>
                  {task.mode === 'precise' && (
                    <p className="text-xs text-[var(--muted)]">
                      {t(
                        '缺少确定性证据时需要人工确认。',
                        'Confirm manually when the evidence is inconclusive.'
                      )}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2.5">
                  <span className="mr-auto font-mono text-xs tabular-nums text-[var(--muted)]">
                    {t('上次校验就绪', 'Ready at last check')}{' '}
                    <strong className="text-[var(--foreground)]">
                      {ready} / {pending.length}
                    </strong>
                    {dirty && t(' · 修改后将在启动时重新校验', ' · Edits are checked on start')}
                  </span>
                  {pending.length > 1 && eligible < pending.length && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={blocked || !eligible}
                      onClick={() => setConfirm('split')}
                    >
                      {splitTitle}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    leadingIcon={<Play size={14} />}
                    disabled={blocked || eligible !== pending.length}
                    onClick={() => start(false)}
                  >
                    {startTitle}
                  </Button>
                </div>
              </div>
            )}
          </Panel>
          {showAccess && <TaskAccess userId={userId} task={task} disabled={blocked} />}
          <ResultList
            userId={userId}
            task={task}
            editable={canStart}
            edits={edits}
            disabled={blocked}
            onEdit={(id, value) => setEdits({ ...edits, [id]: value })}
            onReview={setReview}
          />
        </>
      )}
      </section>
      {task && review && (
        <CorrectionDialog
          key={review.id}
          userId={userId}
          taskId={id}
          target={review}
          busy={mutation.isPending}
          blocked={blocked}
          error={mutation.error}
          onClose={() => {
            setReview(undefined);
            if (!needsCheck) mutation.reset();
          }}
          onSave={(body) => submit({ action: 'correct', body })}
        />
      )}
      {task && confirm && (
        <ConfirmModal
          open
          danger={confirm !== 'split'}
          confirmDisabled={blocked}
          confirmLoading={mutation.isPending}
          title={`${confirm === 'delete' ? deleteTitle : typeof confirm === 'object' ? `${stopTitle} #${confirm.roundId}` : splitTitle} · ${task.name} #${id}`}
          description={
            confirm === 'delete'
              ? t(
                  '删除本任务的清单、结论和只读授权。原邮箱、邮件和其他任务不受影响。此操作无法撤销。',
                  'Permanently delete this list, results and grants. Mailboxes, messages and other tasks are unaffected.'
                )
              : typeof confirm === 'object'
                ? t(
                    '立即停止本轮自动核对，保留已确认项，不再补核。邮箱仍会收信。',
                    'Stop automatic checks immediately. Confirmed results stay. No further checks will run. Mail delivery continues.'
                  )
                : t(
                    `上次校验有 ${ready} 项就绪，共 ${pending.length} 项未启动。只启动本次校验通过的项目，其余保留待补充。`,
                    `${ready} of ${pending.length} unstarted targets were ready. Start only those passing the new check and keep the rest for a follow-up.`
                  )
          }
          onCancel={() => setConfirm(undefined)}
          onConfirm={() => {
            if (confirm === 'split') start(true);
            else if (typeof confirm === 'object') {
              submit({ action: 'stop', body: { round_id: confirm.roundId } });
            } else submit({ action: 'delete' });
          }}
        />
      )}
    </>
  );
}
