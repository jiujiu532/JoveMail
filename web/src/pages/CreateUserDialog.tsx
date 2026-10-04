import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { X } from 'lucide-react';
import type { User } from '../api';
import { useText } from '../locales';
import { DialogShell, IconButton, InfoTip, LoadingIndicator, SelectDropdown } from '../components/shared';
import { normalizeNicknameInput, validateNicknameInput } from '../lib/userDisplay';
import { type UserForm, emptyCreateForm, validateEmail } from './userFormHelpers';

export function CreateUserDialog({
  isPending,
  onClose,
  onSubmit
}: {
  isPending: boolean;
  onClose: () => void;
  onSubmit: (form: UserForm, origin: HTMLElement | null) => void;
}) {
  const text = useText();
  const [form, setForm] = useState<UserForm>(() => emptyCreateForm());
  const [emailError, setEmailError] = useState('');
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);

  const set = (key: keyof UserForm, value: string | boolean) => {
    setForm((current) => ({ ...current, [key]: value }));
    if (key === 'email') {
      setEmailError(validateEmail(value as string, text));
    }
  };
  const nicknameError = validateNicknameInput(normalizeNicknameInput(form.nickname), {
    required: text.users.nicknameRequired,
    tooLong: text.users.nicknameTooLong,
    invalid: text.users.nicknameInvalid
  });
  const canCreate =
    !emailError &&
    !validateEmail(form.email, text) &&
    !nicknameError &&
    form.password.length >= 8;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isPending && canCreate) onSubmit(form, submitButtonRef.current);
  };

  return (
    <DialogShell
      className="modal-panel user-edit-modal"
      titleId="create-user-title"
      descriptionId="create-user-desc"
      onClose={onClose}
      initialFocusRef={emailInputRef}
    >
        <div className="modal-header">
          <div>
            <h2 id="create-user-title">{text.users.createTitle}</h2>
            <p id="create-user-desc">{text.users.desc}</p>
          </div>
          <IconButton title={text.common.close} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        <form className="user-form" onSubmit={submit}>
          <label className="user-form-field">
            <span>{text.users.email}</span>
            <input ref={emailInputRef} className="input" value={form.email} onChange={(event) => set('email', event.target.value)} placeholder="user@example.com" />
            {emailError && <span className="field-error">{emailError}</span>}
          </label>
          <label className="user-form-field">
            <span>{text.users.nickname}</span>
            <input className="input" value={form.nickname} onChange={(event) => set('nickname', event.target.value)} placeholder={text.users.nicknamePlaceholder} autoComplete="nickname" />
            {nicknameError && form.nickname.trim() ? <span className="field-error">{nicknameError}</span> : null}
          </label>
          <label className="user-form-field">
            <span>{text.users.password}</span>
            <input className="input" value={form.password} onChange={(event) => set('password', event.target.value)} placeholder={text.users.passwordPlaceholder} type="password" />
          </label>
          <label className="user-form-field">
            <span>{text.users.role}</span>
            <SelectDropdown
              className="form-select-dropdown"
              value={form.role}
              ariaLabel={text.users.role}
              onChange={(value) => set('role', value as User['role'])}
              options={[
                { value: 'user', label: text.role.user },
                { value: 'admin', label: text.role.admin }
              ]}
            />
          </label>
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
          <div className="flex items-center gap-1"><InfoTip text={text.users.quotaNote} /></div>
          <div className="modal-actions">
            <button className="btn-secondary" type="button" onClick={onClose}>{text.common.cancel}</button>
            <button ref={submitButtonRef} className="btn-primary" type="submit" disabled={isPending || !canCreate}>
              {isPending && <LoadingIndicator />}
              {text.users.createTitle}
            </button>
          </div>
        </form>
    </DialogShell>
  );
}
