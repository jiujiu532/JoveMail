import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CopyPlus, KeyRound, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { ConfirmModal, EmptyState, IconButton, LoadingState } from '../../components/shared';
import { Badge, Button, Panel } from '../../components/ui';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { useVisibleRefetchInterval } from '../../hooks/useVisibleRefetchInterval';
import { changeTask, getTask, isActive, isRejection, taskKey } from './api';
import type { TaskChange } from './api';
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
    enabled: !mutation.isPending,
    gcTime: 0,
  });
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
  const blocked = mutation.isPending || needsCheck || read.isError;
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

  function submit(change: TaskChange) {
    if (blocked) return;
    mutation.mutate(change, {
      onSuccess: (result) => {
        setConfirm(undefined);
        if (!result) {
          client.removeQueries({ queryKey: key });
          onBack();
          return;
        }
        client.setQueryData(key, result);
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
    void read.refetch().then((result) => {
      if (result.isSuccess) mutation.reset();
    });
  }
  const leave = () => !dirty || window.confirm(discard);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          size="sm"
          variant="ghost"
          leadingIcon={<ArrowLeft size={15} />}
          onClick={() => {
            if (leave()) onBack();
          }}
        >
          {back}
        </Button>
        <div className="flex flex-wrap items-center gap-2">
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
        <div role="alert" className="flex flex-wrap items-center gap-2 text-[var(--bad)]">
          {writeError(mutation.error, versioned)}
          <Button size="sm" variant="secondary" onClick={refresh}>
            {common.refresh}
          </Button>
        </div>
      )}
      {task && (
        <>
          <Panel className="grid min-w-0 gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="min-w-0 text-base font-semibold">
                {task.name} <span className="text-[var(--muted)]">#{id}</span>
              </h2>
              <Badge variant={active ? 'default' : 'secondary'}>{status[task.status]}</Badge>
            </div>
            <div
              className="flex flex-wrap items-center justify-between gap-2 tabular-nums"
              aria-live="polite"
            >
              <strong>
                {status.confirmed} {task.confirmed} / {task.total}
              </strong>
              <span>
                {status.pending} {task.pending} · {status.review}{' '}
                {rows.filter((row) => row.status === 'review').length} · {status.incomplete}{' '}
                {rows.filter((row) => row.status === 'incomplete').length}
              </span>
            </div>
            <progress
              className="h-1.5 w-full accent-[var(--accent)]"
              aria-label={`${title} · ${status.confirmed}`}
              value={task.confirmed}
              max={task.total}
            />
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--muted)]">
              <span>
                {modeLabel(task.mode)} · {task.duration_minutes} {t('分钟', 'min')}
              </span>
              {task.sender && (
                <span>
                  {t('完整发件地址', 'Exact sender address')} · {task.sender}
                </span>
              )}
              {task.subject && (
                <span>
                  {t('主题包含', 'Subject contains')} · {task.subject}
                </span>
              )}
              {task.contains && (
                <span>
                  {t('纯文本正文包含', 'Plain text body contains')} · {task.contains}
                </span>
              )}
            </div>
            {!!task.rounds?.length && (
              <ol className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
                {task.rounds.map((round) => (
                  <li
                    key={round.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs tabular-nums"
                  >
                    <span>
                      {t('轮次', 'Round')} #{round.id} · {status[round.status]} · {status.confirmed}{' '}
                      {round.confirmed} / {round.total}
                    </span>
                    <span className="text-[var(--muted)]">
                      {date(round.started_at)} – {date(round.deadline)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
            {active && (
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
            )}
            {canStart && (
              <div className="grid gap-2 border-t border-[var(--border)] pt-3">
                <p className="text-[var(--muted)]">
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
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mr-auto text-xs">
                    {t('上次校验就绪', 'Ready at last check')} {ready} / {pending.length}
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
            task={task}
            editable={canStart}
            edits={edits}
            disabled={blocked}
            onEdit={(id, value) => setEdits({ ...edits, [id]: value })}
            onReview={setReview}
          />
          {review && (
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
          {confirm && (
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
      )}
    </>
  );
}
