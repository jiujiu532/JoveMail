import { currentText } from '../locales';
import type { User } from '../api';
import { normalizeNicknameInput, validateNicknameInput } from '../lib/userDisplay';

export type QuotaOverrideFormRow = {
  dimension: string;
  limit: string;
  expires_at: string;
  note: string;
};

export type UserForm = {
  email: string;
  nickname: string;
  password: string;
  role: User['role'];
  enabled: boolean;
  daily_limit: string;
  total_limit: string;
  plan_id: string;
  plan_expires_at: string;
  quota_overrides: QuotaOverrideFormRow[];
};

export function validateEmail(email: string, text: ReturnType<typeof currentText>): string {
  if (!email.trim()) return text.users.emailInvalid;
  if (!email.includes('@')) return text.users.emailInvalid;
  return '';
}

export function emptyCreateForm(): UserForm {
  return {
    email: '',
    nickname: '',
    password: '',
    role: 'user',
    enabled: true,
    daily_limit: '1000',
    total_limit: '0',
    plan_id: '',
    plan_expires_at: '',
    quota_overrides: []
  };
}

/** datetime-local 输入值 → RFC3339（本地时区）；空串原样返回。 */
export function localInputToRFC3339(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return parsed.toISOString();
}

/** RFC3339 → datetime-local 输入值（本地时区）。 */
export function rfc3339ToLocalInput(value?: string | null): string {
  if (!value) return '';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

export function formFromUser(user: User): UserForm {
  return {
    email: user.email,
    nickname: user.nickname || '',
    password: '',
    role: user.role,
    enabled: user.enabled,
    daily_limit: String(user.daily_limit ?? 0),
    total_limit: String(user.total_limit ?? 0),
    plan_id: user.plan_id != null ? String(user.plan_id) : '',
    plan_expires_at: rfc3339ToLocalInput(user.plan_expires_at),
    quota_overrides: (user.quota_overrides || []).map((item) => ({
      dimension: item.dimension,
      limit: String(item.limit),
      expires_at: rfc3339ToLocalInput(item.expires_at),
      note: item.note || ''
    }))
  };
}

export function buildCreatePayload(form: UserForm) {
  const text = currentText();
  const payload = buildBasePayload(form);
  if (form.password.length < 8) throw new Error(text.users.passwordTooShort);
  return { ...payload, role: 'user' as const, password: form.password };
}

export function buildUpdatePayload(form: UserForm, original?: User) {
  const { nickname, enabled, daily_limit, total_limit } = buildBasePayload(form);
  const payload: Record<string, unknown> = { nickname, enabled, daily_limit, total_limit };
  // 仅变更到期时间时不重发指派，避免重置日限或截断未编辑的秒数。
  const changedPlan = form.plan_id !== String(original?.plan_id ?? '');
  if (changedPlan) payload.plan_id = form.plan_id ? Number(form.plan_id) : 0;
  if (form.plan_id && (changedPlan || form.plan_expires_at !== rfc3339ToLocalInput(original?.plan_expires_at))) {
    payload.plan_expires_at = localInputToRFC3339(form.plan_expires_at);
  }
  payload.quota_overrides = form.quota_overrides.map((row) => ({
    dimension: row.dimension,
    limit: Number(row.limit),
    expires_at: row.expires_at ? localInputToRFC3339(row.expires_at) : '',
    note: row.note.trim()
  }));
  return payload;
}

function buildBasePayload(form: UserForm) {
  const text = currentText();
  const email = form.email.trim().toLowerCase();
  if (!email.includes('@')) throw new Error(text.users.emailInvalid);
  const nickname = normalizeNicknameInput(form.nickname);
  const nicknameError = validateNicknameInput(nickname, {
    required: text.users.nicknameRequired,
    tooLong: text.users.nicknameTooLong,
    invalid: text.users.nicknameInvalid
  });
  if (nicknameError) throw new Error(nicknameError);
  const daily = parseQuota(form.daily_limit, text.users.dailyLimit);
  const total = parseQuota(form.total_limit, text.users.totalLimit);
  return {
    email,
    nickname,
    role: form.role,
    enabled: form.enabled,
    daily_limit: daily,
    total_limit: total
  };
}

function parseQuota(value: string, label: string) {
  const text = currentText();
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(text.users.quotaInvalid.replace('{label}', label));
  return parsed;
}

/** 校验 override 行：dimension 必选、limit 非负整数、时间可解析；返回错误文案。 */
export function validateOverrideRows(rows: QuotaOverrideFormRow[]): string {
  const text = currentText();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.dimension) return text.users.overrideDimensionRequired;
    if (seen.has(row.dimension)) return text.users.overrideDimensionDuplicate;
    seen.add(row.dimension);
    const limit = Number(row.limit);
    if (!Number.isInteger(limit) || limit < 0) return text.users.overrideLimitInvalid;
    if (row.expires_at && Number.isNaN(new Date(row.expires_at).getTime())) {
      return text.users.overrideExpiryInvalid;
    }
  }
  return '';
}
