import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, postJSON } from '../../api';
import { ConfirmModal } from '../../components/shared';
import { Button, Input, Panel } from '../../components/ui';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { copy } from '../../lib/clipboard';
import { removeResource, taskKey, taskPath } from './api';
import type { Task } from './types';
import { useReviewText } from './useReviewText';

type Grant = NonNullable<Task['keys']>[number];
type Props = { userId: number; task: Task; disabled: boolean };

export function TaskAccess({ userId, task, disabled }: Props) {
  const { t, common } = useReviewText();
  const [name, setName] = useState('');
  const [revoke, setRevoke] = useState<Grant>();
  const [issued, setIssued] = useState(false);
  const secret = useRef<HTMLInputElement>(null);
  const client = useQueryClient();
  const path = `${taskPath(task.id)}/key`;
  const change = useMutation({
    mutationFn: async (grant: Grant | null) => {
      if (grant) {
        await removeResource(`${path}/${grant.id}`);
        return null;
      }
      // 明文只交给当前挂载的一次性回执。缓存、日志及错误上报均不接收原响应。
      try {
        const reply = await postJSON<{ key_id: number; plain_key: string }>(path, {
          name: name.trim(),
        });
        if (!reply?.key_id || !reply.plain_key) throw new Error('Invalid grant response');
        if (secret.current) secret.current.value = reply.plain_key;
        return reply.key_id;
      } catch (error) {
        throw new ApiError(
          'Could not issue task key',
          error instanceof ApiError ? error.status : 0
        );
      }
    },
    onError: () => setRevoke(undefined),
    retry: false,
    gcTime: 0,
  });
  const busy = change.isPending || disabled;
  useDirtyNavigationGuard(
    issued,
    t('密钥仅显示一次。确定已保存并离开吗？', 'This key is shown once. Leave after saving it?')
  );
  function submit(grant: Grant | null) {
    if (busy || issued) return;
    change.mutate(grant, {
      onSuccess: () => {
        setRevoke(undefined);
        if (!grant) {
          setName('');
          setIssued(true);
        }
        void client.invalidateQueries({ queryKey: taskKey(userId, task.id), exact: true });
      },
    });
  }
  return (
    <Panel className="grid min-w-0 gap-3.5">
      <div className="grid gap-1">
        <h2 className="font-semibold">{t('本任务只读授权', 'Read-only access to this task')}</h2>
        <p className="text-xs text-[var(--muted)]">
          {t(
            '仅可读取本任务进度和结果。无权读取原信、访问其他任务或更正结论。',
            'Allows reading progress and results for this task only. No access to messages, other tasks or changes.'
          )}
        </p>
      </div>
      <div className="batch-notice-inset flex flex-wrap items-center gap-2">
        <code className="automation-code">GET {taskPath(task.id)}/results</code>
      </div>
      <div hidden={issued}>
        <div className="flex flex-wrap items-end gap-2.5">
          <label className="grid min-w-0 flex-1 basis-48 gap-1.5">
            <span className="text-xs font-medium text-[var(--muted)]">
              {t('授权名称', 'Grant name')}
            </span>
            <Input
              aria-label={t('授权名称', 'Grant name')}
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <Button disabled={!name.trim() || busy} onClick={() => submit(null)}>
            {t('生成只读密钥', 'Create read-only key')}
          </Button>
        </div>
      </div>
      <div hidden={!issued}>
        <div className="one-time-secret-card !mb-0">
          <div className="min-w-0">
            <strong>
              {t('密钥仅显示一次', 'This key is shown only once')} #{change.data}
            </strong>
            <p>{t('请妥善保存，关闭后无法再次查看。', 'Save it securely before closing.')}</p>
            <Input
              ref={secret}
              controlSize="sm"
              className="font-mono"
              readOnly
              autoComplete="off"
              aria-label={t('一次性密钥', 'One-time key')}
              onFocus={(e) => e.target.select()}
            />
          </div>
          <Button size="sm" variant="secondary" onClick={() => copy(secret.current?.value ?? '')}>
            {common.copy}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (secret.current) secret.current.value = '';
              setIssued(false);
            }}
          >
            {t('我已保存', 'Saved')}
          </Button>
        </div>
      </div>
      {change.isError && (
        <p role="alert" className="batch-alert-banner m-0">
          {t(
            '授权操作未确认，请刷新检查。若密钥未保存，可撤销后重新生成。',
            'Refresh to check this grant. If the key was lost, revoke it before creating another.'
          )}
        </p>
      )}
      {!!task.keys?.length && (
        <ul className="divide-y divide-[var(--border)] border-t border-[var(--border)] pt-1">
          {task.keys.map((grant) => (
            <li key={grant.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <span className="text-sm font-medium text-[var(--foreground)]">
                {grant.name}{' '}
                <span className="font-mono text-xs font-normal text-[var(--muted)]">
                  #{grant.id}
                </span>
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || issued}
                aria-label={`${t('撤销授权', 'Revoke grant')} #${grant.id}`}
                onClick={() => setRevoke(grant)}
              >
                {t('撤销授权', 'Revoke grant')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {revoke && (
        <ConfirmModal
          open
          danger
          title={`${t('撤销授权', 'Revoke grant')} · ${revoke.name} #${revoke.id}`}
          description={t(
            '该密钥将失去本任务的读取权限。',
            'This key will lose access to this task.'
          )}
          onCancel={() => setRevoke(undefined)}
          confirmDisabled={busy}
          confirmLoading={change.isPending}
          onConfirm={() => submit(revoke)}
        />
      )}
    </Panel>
  );
}
