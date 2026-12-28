import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { patchJSON } from '../../../api';
import { DateTimePicker, DialogShell, IconButton } from '../../../components/shared';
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

type Patch = Partial<KeyPolicy & Pick<APIKey, 'name' | 'daily_limit' | 'total_limit' | 'expires_at' | 'scope'>>;

const API_KEY_NAME_MAX_LENGTH = 120;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatLocalDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function isoToLocalDateTime(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return formatLocalDateTime(date);
}

function toRFC3339(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

// 后端清空过期时间后响应中省略 expires_at（undefined），设置时可能省略毫秒或带时区偏移，按时间戳等价核对。
function sameExpiresAt(requested: string, actual: string | undefined): boolean {
  const reqTrimmed = requested.trim();
  const actTrimmed = (actual ?? '').trim();
  if (!reqTrimmed) {
    return !actTrimmed;
  }
  if (!actTrimmed) {
    return false;
  }
  const reqTime = Date.parse(reqTrimmed);
  const actTime = Date.parse(actTrimmed);
  return Number.isFinite(reqTime) && Number.isFinite(actTime) && reqTime === actTime;
}

export function KeyPolicyDialog({ item, close }: { item: APIKey; close: () => void }) {
  const text = useText();
  const en = useAppStore(s => s.language) === 'en-US';
  const client = useQueryClient();
  const initialExpiresAt = useMemo(() => isoToLocalDateTime(item.expires_at), [item.expires_at]);

  const [name, setName] = useState(item.name);
  const [expiresAt, setExpiresAt] = useState(initialExpiresAt);
  const [activePresetHours, setActivePresetHours] = useState<number | null>(null);
  const [draft, setDraft] = useState(() => keyDraft(item));
  const [scope, setScope] = useState(() => item.batch_task_id == null && Array.isArray(item.scope?.operations) ? item.scope : undefined);
  const [daily, setDaily] = useState(String(item.daily_limit));
  const [total, setTotal] = useState(String(item.total_limit));

  const trimmedName = name.trim();
  const nameValid = trimmedName.length > 0 && Array.from(trimmedName).length <= API_KEY_NAME_MAX_LENGTH;
  const expiresChanged = expiresAt !== initialExpiresAt;
  const nextExpiresISO = expiresAt ? toRFC3339(expiresAt) : '';
  const expiresValid = !expiresChanged || !expiresAt || Boolean(nextExpiresISO);

  const expiryPresets = useMemo(
    () => [
      { hours: 24, label: text.shareLinks.presetPlus24h },
      { hours: 24 * 7, label: text.shareLinks.presetPlus7d },
      { hours: 24 * 30, label: text.shareLinks.presetPlus30d }
    ],
    [text.shareLinks.presetPlus24h, text.shareLinks.presetPlus30d, text.shareLinks.presetPlus7d]
  );

  const policy = keyPolicy(draft);
  const dailyLimit = wholeNumber(daily);
  const totalLimit = wholeNumber(total);
  const changes: Patch = {};
  if (nameValid && trimmedName !== item.name) changes.name = trimmedName;
  if (expiresChanged && expiresValid) {
    changes.expires_at = expiresAt ? nextExpiresISO : '';
  }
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
      const { scope: requestedScope, expires_at: requestedExpiresAt, ...fields } = payload;
      if (
        updated?.id !== item.id ||
        (requestedScope && !sameKeyScope(requestedScope, updated.scope)) ||
        (requestedExpiresAt !== undefined && !sameExpiresAt(requestedExpiresAt, updated.expires_at)) ||
        Object.entries(fields).some(([k, v]) => updated[k as keyof typeof fields] !== v)
      ) {
        throw new Error('Unconfirmed key policy');
      }
      return updated;
    },
    onSuccess: (updated, payload) => {
      const cachePatch: Partial<APIKey> = { ...payload };
      if ('expires_at' in payload) {
        cachePatch.expires_at = payload.expires_at ? (updated.expires_at ?? payload.expires_at) : undefined;
      }
      client.setQueryData<APIKey[]>(apiKeysQueryKey, current => current?.map(row =>
        row.id === item.id ? { ...row, ...cachePatch } : row));
      toast.success(text.toast.apiKeyUpdated);
      close();
    },
    onSettled: async () => {
      await client.cancelQueries({ queryKey: apiKeysQueryKey, exact: true });
      await client.invalidateQueries({ queryKey: apiKeysQueryKey, exact: true });
    }
  });
  const unknown = save.isError && !rejected(save.error);
  const canSave = !unknown && !save.isPending && nameValid && expiresValid &&
    dailyLimit != null && totalLimit != null && policy &&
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
          <h2 id="key-policy-title">{en ? 'Edit API key' : '编辑 API 密钥'}</h2>
          <p className="break-all">{item.name} · #{item.id}</p>
        </div>
        <IconButton title={text.common.close} onClick={close} disabled={save.isPending}><X size={16} /></IconButton>
      </div>
      <fieldset className="api-key-form min-w-0 grid-cols-1" disabled={save.isPending || unknown}>
        <div className="share-field-group">
          <label htmlFor="key-policy-name" className="share-field-label">
            {en ? 'Key name' : '密钥名称'}
          </label>
          <Input
            id="key-policy-name"
            required
            maxLength={API_KEY_NAME_MAX_LENGTH}
            value={name}
            placeholder={text.apiKeys.namePlaceholder}
            aria-invalid={!nameValid}
            onChange={e => setName(e.target.value)}
          />
        </div>
        <div className="share-expiry-field">
          <span className="share-field-label">{text.apiKeys.expiresAt}</span>
          <div className="share-expiry-presets" role="group" aria-label={text.apiKeys.expiresAt}>
            {expiryPresets.map((preset) => (
              <button
                key={preset.hours}
                type="button"
                className={`share-expiry-chip${activePresetHours === preset.hours ? ' is-active' : ''}`}
                onClick={() => {
                  setActivePresetHours(preset.hours);
                  setExpiresAt(formatLocalDateTime(new Date(Date.now() + preset.hours * 3600 * 1000)));
                }}
              >
                {preset.label}
              </button>
            ))}
            <button
              type="button"
              className={`share-expiry-chip${!expiresAt ? ' is-active' : ''}`}
              onClick={() => {
                setActivePresetHours(null);
                setExpiresAt('');
              }}
            >
              {text.shareLinks.noExpiry}
            </button>
          </div>
          <DateTimePicker
            value={expiresAt}
            onChange={(next) => {
              setActivePresetHours(null);
              setExpiresAt(next);
            }}
            ariaLabel={text.apiKeys.expiresAt}
          />
        </div>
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
          : (en ? 'Could not save. Check name, expiration, access, limits and budgets.' : '保存失败，请检查名称、有效期、权限范围、限额与预算。')}</p>}
      </fieldset>
      <div className="modal-footer">
        <Button type="button" variant="secondary" disabled={save.isPending} onClick={close}>{text.common.cancel}</Button>
        <Button type="submit" loading={save.isPending} disabled={!canSave}>{en ? 'Save permissions' : '保存授权'}</Button>
      </div>
    </DialogShell>
  );
}
