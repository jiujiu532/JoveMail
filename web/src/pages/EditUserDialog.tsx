import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import type { PlanDTO, QuotaDimensionLabelKey, User } from '../api';
import { api } from '../api';
import { useText } from '../locales';
import { DialogShell, IconButton, InfoTip, LoadingIndicator, SelectDropdown } from '../components/shared';
import { queryKeys } from '../lib/queryKeys';
import {
  type QuotaOverrideFormRow,
  type UserForm,
  formFromUser,
  validateEmail,
  validateOverrideRows
} from './userFormHelpers';

/** override 编辑行可选的白名单维度（internal/quota 同序）。 */
const OVERRIDE_DIMENSIONS: QuotaDimensionLabelKey[] = [
  'mailboxesTotal',
  'publicMailboxDaily',
  'domains',
  'apiKeys',
  'apiCallDaily',
  'apiCallMonthly',
  'webhooks',
  'shareLinks',
  'remoteConnections',
  'mailboxRetentionDays',
  'messageSizeMb',
  'webhookDeliveriesDaily',
  'storageBytes',
  'domainMailboxDaily',
  'domainRps',
  'advancedLeaseTotal',
  'advancedLeaseDaily',
  'advancedRps',
  'publicBoxTotal',
  'publicBoxDaily',
  'publicRps'
];

export function EditUserDialog({
  currentUser,
  user,
  isPending,
  onClose,
  onSubmit
}: {
  currentUser: User;
  user: User;
  isPending: boolean;
  onClose: () => void;
  onSubmit: (form: UserForm, origin: HTMLElement | null) => void;
}) {
  const text = useText();
  const [form, setForm] = useState<UserForm>(() => formFromUser(user));
  const [emailError, setEmailError] = useState('');
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const isSelf = currentUser.id === user.id;

  const plans = useQuery({
    queryKey: queryKeys.plans,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/plans'),
    staleTime: 60_000,
    retry: false
  });
  const planOptions = (plans.data?.plans || []).filter((plan) => plan.is_active);

  const set = (key: keyof UserForm, value: string | boolean) => {
    setForm((current) => ({ ...current, [key]: value }));
    if (key === 'email') {
      setEmailError(validateEmail(value as string, text));
    }
  };

  const setOverrideRow = (index: number, key: keyof QuotaOverrideFormRow, value: string) => {
    setForm((current) => ({
      ...current,
      quota_overrides: current.quota_overrides.map((row, i) => (i === index ? { ...row, [key]: value } : row))
    }));
  };

  const addOverrideRow = () => {
    setForm((current) => ({
      ...current,
      quota_overrides: [...current.quota_overrides, { dimension: '', limit: '0', expires_at: '', note: '' }]
    }));
  };

  const removeOverrideRow = (index: number) => {
    setForm((current) => ({
      ...current,
      quota_overrides: current.quota_overrides.filter((_, i) => i !== index)
    }));
  };

  const overrideError = validateOverrideRows(form.quota_overrides);

  const dimensionLabel = (key: QuotaDimensionLabelKey) => text.pricing.dimension[key];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isPending || overrideError) return;
    onSubmit(form, submitButtonRef.current);
  };

  return (
    <DialogShell
      className="modal-panel user-edit-modal"
      titleId="edit-user-title"
      descriptionId="edit-user-desc"
      onClose={onClose}
      initialFocusRef={emailInputRef}
    >
        <div className="modal-header">
          <div>
            <h2 id="edit-user-title">{text.users.editTitle}</h2>
            <p id="edit-user-desc">{user.email}</p>
          </div>
          <IconButton title={text.common.close} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        <form className="user-form" onSubmit={submit}>
          <label className="user-form-field">
            <span>{text.users.email}</span>
            <input ref={emailInputRef} className="input" value={form.email} onChange={(event) => set('email', event.target.value)} />
            {emailError && <span className="field-error">{emailError}</span>}
          </label>
          <label className="user-form-field">
            <span>{text.users.nickname}</span>
            <input className="input" value={form.nickname} onChange={(event) => set('nickname', event.target.value)} placeholder={text.users.nicknamePlaceholder} autoComplete="nickname" />
          </label>
          <label className="user-form-field">
            <span>{text.users.newPassword}</span>
            <input className="input" value={form.password} onChange={(event) => set('password', event.target.value)} placeholder={text.users.passwordPlaceholderEdit} type="password" />
          </label>
          <label className="user-form-field">
            <span>{text.users.role}</span>
            <SelectDropdown
              className="form-select-dropdown"
              value={form.role}
              ariaLabel={text.users.role}
              disabled={isSelf}
              onChange={(value) => set('role', value as User['role'])}
              options={[
                { value: 'user', label: text.role.user },
                { value: 'admin', label: text.role.admin }
              ]}
            />
          </label>
          <div className="toggle-row">
            <span className="toggle-row-label">{text.users.enabled}</span>
            <button
              type="button"
              className={`toggle-switch ${form.enabled ? 'on' : ''}`}
              disabled={isSelf}
              onClick={() => set('enabled', !form.enabled)}
              role="switch"
              aria-checked={form.enabled}
            >
              <span className="toggle-switch-knob" />
            </button>
          </div>
          <div className="user-limit-grid">
            <label className="user-form-field">
              <span>{text.users.dailyLimit}<InfoTip text={text.users.dailyLimitHint} /></span>
              <input className="input" type="number" min={0} value={form.daily_limit} onChange={(event) => set('daily_limit', event.target.value)} />
            </label>
            <label className="user-form-field">
              <span>{text.users.totalLimit}<InfoTip text={text.users.totalLimitHint} /></span>
              <input className="input" type="number" min={0} value={form.total_limit} onChange={(event) => set('total_limit', event.target.value)} />
            </label>
          </div>

          <div className="user-plan-section">
            <div className="user-plan-section-title">
              <span>{text.users.planSection}<InfoTip text={text.users.planSectionHint} /></span>
            </div>
            <div className="user-limit-grid">
              <label className="user-form-field">
                <span>{text.users.planAssign}</span>
                <SelectDropdown
                  className="form-select-dropdown"
                  value={form.plan_id}
                  ariaLabel={text.users.planAssign}
                  onChange={(value) => set('plan_id', value)}
                  options={[
                    { value: '', label: text.users.planDefaultFree },
                    ...planOptions.map((plan) => ({ value: String(plan.id), label: plan.name || plan.code }))
                  ]}
                />
              </label>
              <label className="user-form-field">
                <span>{text.users.planExpires}</span>
                <input
                  className="input"
                  type="datetime-local"
                  value={form.plan_expires_at}
                  onChange={(event) => set('plan_expires_at', event.target.value)}
                  disabled={!form.plan_id}
                />
              </label>
            </div>
            {form.plan_id && (
              <p className="user-form-note">{text.users.planExpiresClearable}</p>
            )}

            <div className="user-override-header">
              <span>{text.users.overrideSection}<InfoTip text={text.users.overrideSectionHint} /></span>
              <button type="button" className="btn-ghost" onClick={addOverrideRow}>
                <Plus size={14} />
                {text.users.overrideAdd}
              </button>
            </div>
            {form.quota_overrides.length > 0 && (
              <div className="user-override-list">
                {form.quota_overrides.map((row, index) => (
                  <div className="user-override-row" key={index}>
                    <SelectDropdown
                      className="form-select-dropdown user-override-dimension"
                      value={row.dimension}
                      ariaLabel={text.users.overrideDimensionLabel}
                      placeholder={text.users.overrideDimensionPlaceholder}
                      onChange={(value) => setOverrideRow(index, 'dimension', value)}
                      options={OVERRIDE_DIMENSIONS.map((key) => ({ value: DIMENSION_NAMES[key], label: dimensionLabel(key) }))}
                    />
                    <input
                      className="input user-override-limit"
                      type="number"
                      min={0}
                      aria-label={text.users.overrideLimitLabel}
                      value={row.limit}
                      onChange={(event) => setOverrideRow(index, 'limit', event.target.value)}
                    />
                    <input
                      className="input user-override-expiry"
                      type="datetime-local"
                      aria-label={text.users.overrideExpiryLabel}
                      value={row.expires_at}
                      onChange={(event) => setOverrideRow(index, 'expires_at', event.target.value)}
                    />
                    <input
                      className="input user-override-note"
                      value={row.note}
                      aria-label={text.users.overrideNoteLabel}
                      placeholder={text.users.overrideNoteLabel}
                      onChange={(event) => setOverrideRow(index, 'note', event.target.value)}
                    />
                    <IconButton title={text.common.delete} onClick={() => removeOverrideRow(index)}>
                      <Trash2 size={14} />
                    </IconButton>
                  </div>
                ))}
                <p className="user-form-note">{text.users.overrideReplaceNote}</p>
              </div>
            )}
            {overrideError && <span className="field-error" role="alert">{overrideError}</span>}
          </div>

          {isSelf && <div className="flex items-center gap-1"><InfoTip text={text.users.selfEditNote} /></div>}
          <div className="modal-actions">
            <button className="btn-secondary" type="button" onClick={onClose}>{text.common.cancel}</button>
            <button ref={submitButtonRef} className="btn-primary" type="submit" disabled={isPending || Boolean(overrideError)}>
              {isPending && <LoadingIndicator />}
              {text.users.save}
            </button>
          </div>
        </form>
    </DialogShell>
  );
}

/** 与 OVERRIDE_DIMENSIONS 对应的 quota.Dimension 字符串。 */
const DIMENSION_NAMES: Record<QuotaDimensionLabelKey, string> = {
  mailboxesTotal: 'mailboxes_total',
  publicMailboxDaily: 'public_mailbox_daily',
  domains: 'domains',
  apiKeys: 'api_keys',
  apiCallDaily: 'api_call_daily',
  apiCallMonthly: 'api_call_monthly',
  webhooks: 'webhooks',
  shareLinks: 'share_links',
  remoteConnections: 'remote_connections',
  mailboxRetentionDays: 'mailbox_retention_days',
  messageSizeMb: 'message_size_mb',
  webhookDeliveriesDaily: 'webhook_deliveries_daily',
  storageBytes: 'storage_bytes',
  domainMailboxDaily: 'domain_mailbox_daily',
  domainRps: 'domain_rps',
  advancedLeaseTotal: 'advanced_lease_total',
  advancedLeaseDaily: 'advanced_lease_daily',
  advancedRps: 'advanced_rps',
  publicBoxTotal: 'public_box_total',
  publicBoxDaily: 'public_box_daily',
  publicRps: 'public_rps'
};
