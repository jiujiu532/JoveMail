import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { patchJSON } from '../../../api';
import { DialogShell, IconButton } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { rejected, wholeNumber, type KeyPolicy } from '../../billing/contracts';
import { apiKeysQueryKey } from '../queries';
import type { APIKey } from '../types';
import { sameKeyScope, scopeError, scopeForRequest } from '../keyScope';
import { KeyScopeFields } from './KeyScopeFields';
import { KeyPolicyFields } from './KeyPolicyFields';
import { keyDraft, keyPolicy } from '../keyPolicy';

type Patch = Partial<KeyPolicy & Pick<APIKey, 'daily_limit' | 'total_limit' | 'scope'>>;

export function KeyPolicyDialog({ item, close }: { item: APIKey; close: () => void }) {
  const text = useText();
  const en = useAppStore(s => s.language) === 'en-US';
  const client = useQueryClient();
  const [draft, setDraft] = useState(() => keyDraft(item));
  const [scope, setScope] = useState(() => item.batch_task_id == null && Array.isArray(item.scope?.operations) ? item.scope : undefined);
  const [daily, setDaily] = useState(String(item.daily_limit));
  const [total, setTotal] = useState(String(item.total_limit));
  const policy = keyPolicy(draft);
  const dailyLimit = wholeNumber(daily);
  const totalLimit = wholeNumber(total);
  const changes: Patch = {};
  if (scope && item.batch_task_id == null) {
    const next = scopeForRequest(scope);
    if (!sameKeyScope(next, item.scope)) changes.scope = next;
  }
  if (dailyLimit != null && dailyLimit !== item.daily_limit) changes.daily_limit = dailyLimit;
  if (totalLimit != null && totalLimit !== item.total_limit) changes.total_limit = totalLimit;
  if (policy) {
    if (policy.allow_api_wallet !== Boolean(item.allow_api_wallet)) changes.allow_api_wallet = policy.allow_api_wallet;
    if (policy.auto_exchange !== Boolean(item.auto_exchange)) changes.auto_exchange = policy.auto_exchange;
    if (policy.auto_exchange) {
      if (policy.exchange_daily_cents !== item.exchange_daily_cents) changes.exchange_daily_cents = policy.exchange_daily_cents;
      if (policy.exchange_monthly_cents !== item.exchange_monthly_cents) changes.exchange_monthly_cents = policy.exchange_monthly_cents;
    }
    if (item.batch_task_id == null && policy.allow_mailbox_spend !== Boolean(item.allow_mailbox_spend)) {
      changes.allow_mailbox_spend = policy.allow_mailbox_spend;
    }
  }
  const mutationKey = ['api-key-policy', item.id];
  const save = useMutation({
    mutationKey,
    scope: { id: `api-key-enabled-${item.id}` },
    retry: false,
    mutationFn: async (payload: Patch) => {
      const updated = await patchJSON<APIKey>(`/api/api-keys/${item.id}`, payload);
      const { scope: requestedScope, ...fields } = payload;
      if (updated?.id !== item.id || (requestedScope && !sameKeyScope(requestedScope, updated.scope)) ||
        Object.entries(fields).some(([k, v]) => updated[k as keyof typeof fields] !== v)) {
        throw new Error('Unconfirmed key policy');
      }
      return updated;
    },
    onSuccess: (_updated, payload) => {
      client.setQueryData<APIKey[]>(apiKeysQueryKey, current => current?.map(row =>
        row.id === item.id ? { ...row, ...payload } : row));
      toast.success(text.toast.apiKeyUpdated);
      close();
    },
    onSettled: async () => {
      await client.cancelQueries({ queryKey: apiKeysQueryKey, exact: true });
      await client.invalidateQueries({ queryKey: apiKeysQueryKey, exact: true });
    }
  });
  const unknown = save.isError && !rejected(save.error);
  const canSave = !unknown && !save.isPending && dailyLimit != null && totalLimit != null && policy &&
    (!changes.scope || !scopeError(changes.scope, en)) && Object.keys(changes).length > 0;
  return (
    <DialogShell open as="form" titleId="key-policy-title" onClose={() => { if (!save.isPending) close(); }}
      onSubmit={event => {
        event.preventDefault();
        if (client.isMutating({ mutationKey })) return;
        if (canSave) save.mutate(changes);
      }}>
      <div className="modal-header">
        <div className="min-w-0">
          <h2 id="key-policy-title">{en ? 'Access, limits and spending' : '权限范围、限额与消费'}</h2>
          <p className="break-all">{item.name} · #{item.id}</p>
        </div>
        <IconButton title={text.common.close} onClick={close} disabled={save.isPending}><X size={16} /></IconButton>
      </div>
      <fieldset className="api-key-form min-w-0 grid-cols-1" disabled={save.isPending || unknown}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="api-key-field">{text.apiKeys.dailyLimit}
            <Input inputMode="numeric" required value={daily} aria-invalid={dailyLimit == null} onChange={e => setDaily(e.target.value)} />
          </label>
          <label className="api-key-field">{text.apiKeys.totalLimit}
            <Input inputMode="numeric" required value={total} aria-invalid={totalLimit == null} onChange={e => setTotal(e.target.value)} />
          </label>
        </div>
        <p className="text-xs text-[var(--muted)]">{en ? 'Use whole numbers. Zero removes the individual limit for this key.' : '请输入非负整数。0 表示不单独限制这把密钥。'}</p>
        <KeyPolicyFields draft={draft} change={setDraft} item={item} />
        {item.batch_task_id == null && (scope
          ? <KeyScopeFields scope={scope} change={setScope} />
          : <p className="text-xs text-[var(--muted)]">{en ? 'Access details unavailable. Saving will leave access unchanged.' : '未能读取权限范围，本次保存不会更改范围。'}</p>)}
        {save.isError && <p className="field-error" role="alert">{unknown
          ? (en ? 'Save unconfirmed. Close and review the refreshed key before editing.' : '保存结果待核对，请关闭后查看刷新后的授权。')
          : (en ? 'Could not save. Check access, limits and budgets.' : '保存失败，请检查权限范围、限额与预算。')}</p>}
      </fieldset>
      <div className="modal-footer">
        <Button type="button" variant="secondary" disabled={save.isPending} onClick={close}>{text.common.cancel}</Button>
        <Button type="submit" loading={save.isPending} disabled={!canSave}>{en ? 'Save permissions' : '保存授权'}</Button>
      </div>
    </DialogShell>
  );
}
