import { useState } from 'react';
import { EmptyState, SegmentedTabs } from '../../components/shared';
import { Badge, Button, Input, Panel } from '../../components/ui';
import type { Task, Target } from './types';
import { useReviewText } from './useReviewText';

type Props = {
  task: Task;
  editable: boolean;
  edits: Record<number, string>;
  disabled: boolean;
  onEdit: (id: number, value: string) => void;
  onReview: (target: Target) => void;
};

function variant(status: Target['status']) {
  if (status === 'confirmed') return 'success';
  if (status === 'review' || status === 'incomplete') return 'warning';
  return 'secondary';
}

export function ResultList({ task, editable, edits, disabled, onEdit, onReview }: Props) {
  const { t, date, status, problems } = useReviewText();
  const ended = new Set(
    task.rounds
      ?.filter((round) => round.status === 'completed' || round.status === 'stopped')
      .map(({ id }) => id)
  );
  const [filter, setFilter] = useState<'all' | 'open'>('all');
  const [search, setSearch] = useState('');
  const rows = task.targets ?? [];
  const query = search.trim().toLowerCase();
  const visible = rows.filter(
    (row) =>
      (filter === 'all' || row.status !== 'confirmed') && row.email.toLowerCase().includes(query)
  );
  const actions = {
    confirm: t('人工确认', 'Confirmed'),
    replace: t('替换证据', 'Replaced evidence'),
    withdraw: t('撤回确认', 'Withdrew confirmation'),
  };
  const names = new Map(rows.map((row) => [row.id, row.email]));
  return (
    <>
      <Panel className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-semibold">
            {t('逐址结果', 'Results by address')} · {visible.length}
          </h2>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Input
              controlSize="sm"
              className="sm:max-w-56"
              aria-label={t('查找目标地址', 'Find an address')}
              placeholder={t('查找目标地址', 'Find an address')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <SegmentedTabs<'all' | 'open'>
              size="sm"
              value={filter}
              onValueChange={setFilter}
              ariaLabel={t('结果范围', 'Filter results')}
              items={[
                { value: 'all', label: t('全部', 'All') },
                { value: 'open', label: t('未确认', 'Unconfirmed') },
              ]}
            />
          </div>
        </div>
        {!visible.length && (
          <EmptyState
            variant="quiet"
            label={t('没有符合筛选条件的地址', 'No addresses match these filters')}
          />
        )}
        <ul className="divide-y divide-[var(--border)]">
          {visible.map((row) => {
            const pending = row.status === 'pending' && !row.round_id;
            const canReview =
              task.mode === 'precise' &&
              !!row.round_id &&
              ended.has(row.round_id) &&
              row.status !== 'pending';
            return (
              <li
                key={row.id}
                className="grid min-w-0 items-center gap-2 py-3 md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_auto]"
              >
                <div className="grid min-w-0 gap-1">
                  <strong className="font-medium">{row.email}</strong>
                  {row.round_id && (
                    <span className="text-xs text-[var(--muted)]">
                      {t('轮次', 'Round')} #{row.round_id}
                    </span>
                  )}
                  {editable && pending ? (
                    <Input
                      controlSize="sm"
                      aria-label={`${t('预期值', 'Expected value')} ${row.email}`}
                      placeholder={t('预期值（可选）', 'Expected value (optional)')}
                      value={edits[row.id] ?? row.expected ?? ''}
                      disabled={disabled}
                      onChange={(e) => onEdit(row.id, e.target.value)}
                    />
                  ) : (
                    row.expected && (
                      <span className="text-xs text-[var(--muted)]">
                        {t('预期值', 'Expected')} · {row.expected}
                      </span>
                    )
                  )}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                  <Badge variant={variant(row.status)}>{status[row.status]}</Badge>
                  {row.problem && (
                    <span className="text-[var(--muted)]">
                      {problems[row.problem] ?? row.problem}
                    </span>
                  )}
                  {row.corrected && <Badge variant="outline">{t('已更正', 'Corrected')}</Badge>}
                  {row.original_status && (
                    <span>
                      {t('原结论', 'Original')} · {status[row.original_status]}
                    </span>
                  )}
                  {row.message_available === false &&
                    (row.status === 'confirmed' || row.original_status === 'confirmed') && (
                      <span>{t('原信已不可用', 'Original unavailable')}</span>
                    )}
                  {row.message_available === true && (
                    <span>{t('原信可用', 'Original available')}</span>
                  )}
                </div>
                <div className="md:w-24 md:text-right">
                  {canReview && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={disabled || !Number.isSafeInteger(row.revision) || row.revision < 1}
                      aria-label={`${t('核对', 'Review')} ${row.email}`}
                      onClick={() => onReview(row)}
                    >
                      {row.status === 'confirmed' ? t('更正', 'Correct') : t('核对', 'Review')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </Panel>
      {!!task.corrections?.length && (
        <Panel>
          <h2 className="font-semibold">{t('更正记录', 'Correction history')}</h2>
          <ol className="divide-y divide-[var(--border)]">
            {task.corrections.map((entry, index) => (
              <li
                key={`${entry.target_id}-${entry.created_at}-${index}`}
                className="grid gap-1 py-2"
              >
                <span className="text-xs text-[var(--muted)]">
                  {date(entry.created_at)} · {names.get(entry.target_id)} · {actions[entry.action]}
                </span>
                <span>{entry.reason}</span>
              </li>
            ))}
          </ol>
        </Panel>
      )}
    </>
  );
}
