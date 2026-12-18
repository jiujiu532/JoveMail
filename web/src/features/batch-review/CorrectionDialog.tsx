import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DialogShell, EmptyState, LoadingState } from '../../components/shared';
import { Button, Input } from '../../components/ui';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { listCandidates, taskKey } from './api';
import type { Correction, Target } from './types';
import { useReviewText } from './useReviewText';

type Props = {
  userId: number;
  taskId: number;
  target: Target;
  busy: boolean;
  blocked: boolean;
  error: Error | null;
  onClose: () => void;
  onSave: (body: Correction) => void;
};

export function CorrectionDialog({
  userId,
  taskId,
  target,
  busy,
  blocked,
  error,
  onClose,
  onSave,
}: Props) {
  const { t, status, date, common, loadFailed, writeError, discard } = useReviewText();
  const [message, setMessage] = useState('');
  const [reason, setReason] = useState('');
  const candidates = useQuery({
    queryKey: [...taskKey(userId, taskId), 'candidates', target.id],
    queryFn: ({ signal }) => listCandidates(taskId, target.id, signal),
    retry: false,
    gcTime: 0,
  });
  useDirtyNavigationGuard(!!reason || !!message, discard);
  const confirmed = target.status === 'confirmed';
  const validMessage =
    candidates.isSuccess && candidates.data.some(({ id }) => id === message && !!id);
  const save = (id: string) =>
    onSave({
      target_id: target.id,
      revision: target.revision,
      message_id: id,
      reason: reason.trim(),
    });
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <DialogShell titleId="review-dialog-title" onClose={close} closeOnBackdrop={false}>
      <header className="modal-header">
        <div>
          <h2 id="review-dialog-title">
            {t('人工核对', 'Manual review')} · {status[target.status]}
          </h2>
          <p>
            {target.email}
            {target.expected && ` · ${target.expected}`}
          </p>
        </div>
      </header>
      <div className="automation-modal-body min-w-0 text-sm [overflow-wrap:anywhere]">
        <p className="text-xs text-[var(--muted)]">
          {t(
            '仅限此地址原范围内的候选信。更正会留痕，不会重开轮次或改变其他任务。',
            'Only candidates in this address’s original scope are eligible. Changes are recorded and do not restart a round or affect other tasks.'
          )}
        </p>
        {candidates.isPending ? (
          <LoadingState label={common.loading} />
        ) : candidates.isError ? (
          <EmptyState
            variant="quiet"
            tone="error"
            label={loadFailed}
            action={
              <Button variant="secondary" size="sm" onClick={() => candidates.refetch()}>
                {common.retry}
              </Button>
            }
          />
        ) : !candidates.data.length ? (
          <EmptyState variant="quiet" label={t('暂无可用候选信', 'No available candidates')} />
        ) : (
          <fieldset
            className="max-h-60 min-w-0 divide-y divide-[var(--border)] overflow-y-auto"
            disabled={busy}
          >
            <legend className="font-medium">{t('选择候选信', 'Choose a message')}</legend>
            {candidates.data.map((item) => (
              <label key={item.id} className="flex cursor-pointer items-center gap-3 py-2">
                <input
                  type="radio"
                  name="candidate"
                  checked={message === item.id}
                  onChange={() => setMessage(item.id)}
                />
                <span className="grid min-w-0 gap-1">
                  <span>{item.subject || t('无主题', 'No subject')}</span>
                  <span className="text-xs text-[var(--muted)]">
                    {item.from_address} · {date(item.accepted_at)}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <label className="grid gap-1">
          {t('更正原因', 'Reason for change')}
          <Input
            aria-label={t('更正原因', 'Reason for change')}
            placeholder={t('请勿填入正文或验证码', 'Omit message text and codes')}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="text-[var(--bad)]">
            {writeError(error, true)}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {confirmed && (
            <Button
              variant="danger"
              size="sm"
              disabled={!reason.trim() || blocked}
              onClick={() => save('')}
            >
              {t('撤回确认', 'Withdraw confirmation')}
            </Button>
          )}
          <Button size="sm" variant="secondary" disabled={busy} onClick={close}>
            {common.cancel}
          </Button>
          <Button
            size="sm"
            disabled={blocked || !reason.trim() || !validMessage}
            loading={busy}
            onClick={() => save(message)}
          >
            {confirmed ? t('替换证据', 'Replace evidence') : t('确认此信', 'Confirm message')}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
