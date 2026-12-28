import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { DialogShell, EmptyState, IconButton, LoadingState } from '../../components/shared';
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
          <p className="font-mono text-xs">
            {target.email}
            {target.expected && ` · ${target.expected}`}
          </p>
        </div>
        <IconButton
          className="modal-close-btn"
          title={common.close}
          disabled={busy}
          onClick={close}
        >
          <X size={16} />
        </IconButton>
      </header>
      <div className="modal-body min-w-0 text-sm [overflow-wrap:anywhere]">
        <p className="batch-notice-inset m-0">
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
          <fieldset className="batch-candidate-list" disabled={busy}>
            <legend className="mb-1.5 text-xs font-semibold text-[var(--muted)]">
              {t('选择候选信', 'Choose a message')}
            </legend>
            {candidates.data.map((item) => {
              const isChecked = message === item.id;
              return (
                <label
                  key={item.id}
                  className={`batch-candidate-option${isChecked ? ' is-checked' : ''}`}
                >
                  <input
                    type="radio"
                    name="candidate"
                    className="mt-0.5"
                    checked={isChecked}
                    onChange={() => setMessage(item.id)}
                  />
                  <span className="grid min-w-0 gap-1">
                    <span className="font-medium text-[var(--foreground)]">
                      {item.subject || t('无主题', 'No subject')}
                    </span>
                    <span className="font-mono text-xs text-[var(--muted)]">
                      {item.from_address} · {date(item.accepted_at)}
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>
        )}
        <label className="grid gap-1.5">
          <span className="text-xs font-medium text-[var(--muted)]">
            {t('更正原因', 'Reason for change')}
          </span>
          <Input
            aria-label={t('更正原因', 'Reason for change')}
            placeholder={t('请勿填入正文或验证码', 'Omit message text and codes')}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="batch-alert-banner m-0">
            {writeError(error, true)}
          </p>
        )}
      </div>
      <div className="modal-footer">
        {confirmed && (
          <Button
            variant="danger"
            size="sm"
            className="mr-auto"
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
    </DialogShell>
  );
}
