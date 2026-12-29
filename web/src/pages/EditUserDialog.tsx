import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Award, Plus, Trash2, X } from 'lucide-react';
import type { User } from '../api';
import { isSiteRoot } from '../features/admin/permissions';
import { benefitLabel } from '../features/billing/planBenefits';
import { QUOTA_DIMENSION_KEYS } from '../lib/quotaDimensions';
import { useAppStore } from '../store';
import { useText } from '../locales';
import { DateTimePicker, DialogShell, IconButton, InfoTip, LoadingIndicator, SelectDropdown } from '../components/shared';
import { Switch } from '../components/ui';
import {
  type QuotaOverrideFormRow,
  type UserForm,
  formFromUser,
  validateOverrideRows
} from './userFormHelpers';

// 月抵扣是可单独覆盖的权益，不进入套餐配额 JSON。
const OVERRIDE_DIMENSIONS = [...QUOTA_DIMENSION_KEYS, 'domain_free_monthly'] as const;

function formatProjectionTime(value?: string | null, en = false): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(en ? 'en-US' : 'zh-CN');
}

export function EditUserDialog({
  currentUser,
  user,
  isPending,
  onClose,
  onSubmit,
  onManageEntitlements
}: {
  currentUser: User;
  user: User;
  isPending: boolean;
  onClose: () => void;
  onSubmit: (form: UserForm, origin: HTMLElement | null) => void;
  onManageEntitlements?: () => void;
}) {
  const text = useText();
  const [form, setForm] = useState<UserForm>(() => formFromUser(user));
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const isSelf = currentUser.id === user.id;
  const root = isSiteRoot(currentUser);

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

  const effectiveEnd = user.effective_segment_end ?? user.effective_plan_expires_at ?? null;
  const effectiveSummaryParts: string[] = [];
  if (effectiveEnd) {
    effectiveSummaryParts.push(
      en
        ? `Current term ends ${formatProjectionTime(effectiveEnd, true)}`
        : `当前段截止 ${formatProjectionTime(effectiveEnd, false)}`
    );
  }
  if (user.effective_timed_queue_end && user.effective_timed_queue_end !== effectiveEnd) {
    effectiveSummaryParts.push(
      en
        ? `Queue ends ${formatProjectionTime(user.effective_timed_queue_end, true)}`
        : `队列总截止 ${formatProjectionTime(user.effective_timed_queue_end, false)}`
    );
  }
  if (user.has_permanent_base) {
    effectiveSummaryParts.push(en ? 'Has permanent base' : '含永久底座');
  }
  if (user.next_change_at && user.next_change_at !== effectiveEnd) {
    effectiveSummaryParts.push(
      en
        ? `Next change ${formatProjectionTime(user.next_change_at, true)}`
        : `下次变动 ${formatProjectionTime(user.next_change_at, false)}`
    );
  }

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
            <div className="user-entitlement-readonly">
              <p className="user-form-note">
                {text.dashboard.quotaPlanLabel}{' '}
                <strong>{user.effective_plan_name || text.users.planFreeBadge}</strong>
                {user.effective_benefit_id != null && (
                  <span className="user-entitlement-benefit-id">
                    {en ? ` · Benefit #${user.effective_benefit_id}` : ` · 权益 #${user.effective_benefit_id}`}
                  </span>
                )}
              </p>
              {effectiveSummaryParts.length > 0 && (
                <p className="user-form-note">{effectiveSummaryParts.join(' · ')}</p>
              )}
              {root && (
                <div className="user-entitlement-handoff">
                  <span className="user-form-note">
                    {en
                      ? 'Manual plan grants and revocations are managed separately from profile edits.'
                      : '会员权益人工授予与撤销已拆至独立入口，此处仅编辑资料与单维度覆盖。'}
                  </span>
                  {onManageEntitlements && !isSelf && !user.is_root && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={onManageEntitlements}
                    >
                      <Award size={14} />
                      {en ? 'Manage entitlements' : '管理会员权益'}
                    </button>
                  )}
                </div>
              )}
            </div>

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
