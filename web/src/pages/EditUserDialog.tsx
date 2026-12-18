import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import type { PlanDTO, User } from '../api';
import { api } from '../api';
import { benefitLabel } from '../features/billing/planBenefits';
import { QUOTA_DIMENSION_KEYS } from '../lib/quotaDimensions';
import { useAppStore } from '../store';
import { useText } from '../locales';
import { DateTimePicker, DialogShell, IconButton, InfoTip, LoadingIndicator, SelectDropdown } from '../components/shared';
import { Switch } from '../components/ui';
import { queryKeys } from '../lib/queryKeys';
import {
  type QuotaOverrideFormRow,
  type UserForm,
  formFromUser,
  rfc3339ToLocalInput,
  validateOverrideRows
} from './userFormHelpers';

// 月抵扣是可单独覆盖的权益，不进入套餐配额 JSON。
const OVERRIDE_DIMENSIONS = [...QUOTA_DIMENSION_KEYS, 'domain_free_monthly'] as const;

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

  const assignmentOptions = planOptions.map((plan) => ({ value: String(plan.id), label: plan.name || plan.code }));
  if (user.plan_id != null && !planOptions.some((plan) => plan.id === user.plan_id)) {
    assignmentOptions.push({ value: String(user.plan_id), label: user.plan_name || `#${user.plan_id}` });
  }

  const set = (key: keyof UserForm, value: string | boolean) => {
    setForm((current) => ({ ...current, [key]: value }));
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

  const en = useAppStore((state) => state.language === 'en-US');
  const overrideOptions = OVERRIDE_DIMENSIONS.map((value) => ({
    value, label: benefitLabel(value, text, en)
  }));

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
            <input ref={emailInputRef} className="input" value={form.email} readOnly />
          </label>
          <label className="user-form-field">
            <span>{text.users.nickname}</span>
            <input className="input" value={form.nickname} onChange={(event) => set('nickname', event.target.value)} placeholder={text.users.nicknamePlaceholder} autoComplete="nickname" />
          </label>
          <div className="toggle-row">
            <span className="toggle-row-label">{text.users.enabled}</span>
            <Switch
              size="sm"
              checked={form.enabled}
              disabled={isSelf}
              onCheckedChange={(checked) => set('enabled', checked)}
              aria-label={text.users.enabled}
            />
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
            <p className="user-form-note">
              {text.dashboard.quotaPlanLabel} <strong>{user.effective_plan_name || text.users.planFreeBadge}</strong>
            </p>
            <div className="user-limit-grid">
              <label className="user-form-field">
                <span>{text.users.planAssign}</span>
                <SelectDropdown
                  className="form-select-dropdown"
                  value={form.plan_id}
                  ariaLabel={text.users.planAssign}
                  onChange={(value) => setForm((current) => current.plan_id === value ? current : {
                    ...current, plan_id: value,
                    plan_expires_at: value === String(user.plan_id) ? rfc3339ToLocalInput(user.plan_expires_at) : ''
                  })}
                  options={[
                    { value: '', label: en ? 'No manual assignment' : '无人工指派' },
                    ...assignmentOptions
                  ]}
                />
              </label>
              <label className="user-form-field">
                <span>{text.users.planExpires}</span>
                <DateTimePicker
                  value={form.plan_expires_at}
                  onChange={(value) => set('plan_expires_at', value)}
                  ariaLabel={text.users.planExpires}
                  disabled={!form.plan_id}
                />
              </label>
            </div>
            {form.plan_id && (
              <p className="user-form-note">{en ? 'Leave blank for a permanent assignment. Other grants keep their own expiry dates.' : '留空表示永久指派。兑换和奖励的有效期独立计算。'}</p>
            )}

            <div className="user-override-header">
              <span>{text.users.overrideSection}<InfoTip text={text.users.purchaseOverrideHint} /></span>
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
                      options={overrideOptions}
                    />
                    <input
                      className="input user-override-limit"
                      type="number"
                      min={0}
                      aria-label={row.dimension === 'domain_free_monthly' ? text.users.monthlyOverrideLimit : text.users.overrideLimitLabel}
                      value={row.limit}
                      onChange={(event) => setOverrideRow(index, 'limit', event.target.value)}
                    />
                    <DateTimePicker
                      className="user-override-expiry"
                      ariaLabel={text.users.overrideExpiryLabel}
                      value={row.expires_at}
                      onChange={(value) => setOverrideRow(index, 'expires_at', value)}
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
