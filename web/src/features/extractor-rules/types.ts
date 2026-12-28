export const RULES_PATH = '/api/extractor-rules';
export const RULES_KEY = ['extractor-rules'] as const;

export const FIELDS = ['subject', 'text', 'html', 'from'] as const;
export type Field = (typeof FIELDS)[number];
export const DEFAULT_TARGET_FIELDS: readonly Field[] = ['subject', 'text', 'html'];

export const FLAGS_ORDER = ['i', 'm', 's'] as const;
export type FlagChar = (typeof FLAGS_ORDER)[number];

export type Sample = Record<Field, string>;

export type Match = {
  source_field: Field;
  value: string;
};

export type Extraction = Match & {
  id: number;
  message_id: string;
  rule_name: string;
};

export type RuleDraft = {
  name: string;
  pattern: string;
  flags: string;
  result_mode: string;
  capture_group_index: number;
  target_fields: Field[];
  sender_contains: string;
  subject_contains: string;
};

export type ExtractorRule = RuleDraft & {
  id: number;
  owner_id?: number;
  label: string;
  enabled: boolean;
};

export type PreviewState =
  | { state: 'pending' }
  | { state: 'error'; error: string }
  | { state: 'ready'; matches: Match[] };

export type ExtractorDialogMode = 'create' | 'edit' | 'sandbox';
export type RuleStatusFilter = 'all' | 'enabled' | 'disabled';

export type RulePreset = {
  zh: string;
  en: string;
  pattern: string;
};

export const RULE_PRESETS: readonly RulePreset[] = [
  { zh: '6 位验证码', en: '6-digit code', pattern: '\\d{6}' },
  { zh: '4 位验证码', en: '4-digit code', pattern: '\\b\\d{4}\\b' },
  { zh: '激活链接', en: 'Activation link', pattern: 'https?://\\S+' },
  { zh: '字母数字码', en: 'Alphanumeric code', pattern: '[A-Z0-9]{6,8}' }
];
