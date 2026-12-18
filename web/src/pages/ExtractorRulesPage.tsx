import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle, Check, CheckCircle2, Copy, Eraser, FlaskConical, Loader2, Pencil, Plus,
  RefreshCw, RotateCcw, ScanSearch, Search, Sparkles, Trash2, X
} from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, patchJSON, postJSON } from '../api';
import { ConfirmModal, EmptyState, IconButton, InfoTip, SelectDropdown, StatusPill } from '../components/shared';
import { Badge, Button, Input, Switch } from '../components/ui';
import { copy } from '../lib/clipboard';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { extractorErrorMessage } from './extractorRuleErrors';
import '../styles/automation.css';

const RULES_PATH = '/api/extractor-rules';
const RULES_KEY = ['extractor-rules'] as const;
const FIELDS = ['subject', 'text', 'html', 'from'] as const;
type Field = (typeof FIELDS)[number];
type Sample = Record<Field, string>;
type Match = { source_field: Field; value: string };
type Extraction = Match & { id: number; message_id: string; rule_name: string };
type RuleDraft = {
  name: string;
  pattern: string;
  flags: string;
  result_mode: string;
  capture_group_index: number;
  target_fields: Field[];
  sender_contains: string;
  subject_contains: string;
};
type ExtractorRule = RuleDraft & { id: number; owner_id?: number; label: string; enabled: boolean };
type Preview = { state: 'pending' } | { state: 'error'; error: string } | { state: 'ready'; matches: Match[] };

const RULE_PRESETS = [
  { zh: '6 位验证码', en: '6-digit code', pattern: '\\d{6}' },
  { zh: '4 位验证码', en: '4-digit code', pattern: '\\b\\d{4}\\b' },
  { zh: '激活链接', en: 'Activation link', pattern: 'https?://\\S+' },
  { zh: '字母数字码', en: 'Alphanumeric code', pattern: '[A-Z0-9]{6,8}' }
];

function exampleSample(isZh: boolean): Sample {
  return {
    from: 'shop@example.test',
    subject: isZh ? '发货通知' : 'Dispatch notice',
    text: isZh
      ? '订单 A-17 已发货。取件号 482910，柜号 7391。\nhttps://example.test/orders/A-17'
      : 'Order A-17 shipped. Pickup number 482910, locker 7391.\nhttps://example.test/orders/A-17',
    html: ''
  };
}

function draftFor(name: string, rule?: ExtractorRule): RuleDraft {
  return {
    name,
    pattern: rule?.pattern ?? RULE_PRESETS[0].pattern,
    flags: rule?.flags ?? '',
    result_mode: rule?.result_mode || 'first_match',
    capture_group_index: rule?.capture_group_index ?? 0,
    target_fields: rule?.target_fields?.length ? rule.target_fields : ['subject', 'text', 'html'],
    sender_contains: rule?.sender_contains ?? '',
    subject_contains: rule?.subject_contains ?? ''
  };
}

function fieldLabels(isZh: boolean) {
  return isZh
    ? { subject: '主题', text: '纯文本', html: 'HTML', from: '发件人' }
    : { subject: 'Subject', text: 'Plain text', html: 'HTML', from: 'Sender' };
}

function ruleProblem(message: string, isZh: boolean) {
  switch (message) {
    case 'extractor: invalid pattern':
      return isZh ? '请使用 Go 正则，最长 512 字节。前瞻、后顾和反向引用不受支持。' : 'Use Go regex up to 512 bytes. Lookaround and backreferences are unsupported.';
    case 'extractor: invalid capture group':
      return isZh ? '请核对捕获组编号，0 表示整个匹配。' : 'Check the capture group number. Group 0 is the whole match.';
    case 'extractor: invalid flags':
      return isZh ? '修饰符只支持 i、m、s，每个最多一次。' : 'Use only i, m and s, at most once each.';
    case 'extractor: invalid result mode':
      return isZh ? '请选择有效的结果模式。' : 'Select a valid result mode.';
    case 'extractor: invalid target fields':
      return isZh ? '请选择不重复的提取字段。' : 'Select distinct target fields.';
    case 'extractor: invalid rule':
      return isZh ? '名称最多 120 个字符，每个筛选条件最多 255 个字符。' : 'Use up to 120 characters for the name and 255 for each filter.';
    case 'invalid extractor sample':
      return isZh ? '请缩短样例，试匹配请求最多 1 MiB。' : 'Shorten the sample. The preview request is limited to 1 MiB.';
    case 'extractor rule changed':
    case 'rule not found':
      return isZh ? '规则已变化，请刷新列表后核对。' : 'This rule has changed. Refresh the list and check it again.';
    default:
      return '';
  }
}

// 只挂载在第一方邮件详情，展示入站时保存的结果，不在本地重新匹配正文。
export function MessageExtractions({ messageId }: { messageId: string }) {
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const text = useText();
  const fields = fieldLabels(isZh);
  const results = useQuery({
    queryKey: ['message-extractions', messageId],
    queryFn: async ({ signal }) => {
      const rows = await api<Extraction[]>(`/api/messages/${encodeURIComponent(messageId)}/extractions`, { signal });
      if (!Array.isArray(rows) || rows.some((row) => row.message_id !== messageId)) throw new Error('Invalid extractions');
      return rows;
    },
    enabled: Boolean(messageId),
    retry: false,
    gcTime: 0
  });
  if (!messageId) return null;
  const title = isZh ? '规则提取结果' : 'Rule extractions';
  return (
    <section className="grid min-w-0 gap-1 text-sm" aria-label={title}>
      <strong>{title}</strong>
      {results.isError ? (
        <div role="alert">
          {isZh ? '无法读取提取结果' : 'Could not load extractions'}
          <Button size="sm" variant="ghost" onClick={() => void results.refetch()} disabled={results.isFetching}>
            {text.common.retry}
          </Button>
        </div>
      ) : results.isPending ? (
        <span role="status">{text.common.loading}</span>
      ) : results.data.length === 0 ? (
        <span className="automation-muted-cell">{isZh ? '此邮件没有已保存的提取结果' : 'No saved extractions for this message'}</span>
      ) : (
        <dl className="max-h-40 overflow-auto">
          {results.data.map((row) => (
            <div key={row.id} className="flex min-w-0 flex-wrap gap-2 py-1">
              <dt className="break-all">{row.rule_name} · {fields[row.source_field] ?? row.source_field}</dt>
              <dd className="min-w-0 whitespace-pre-wrap break-all">{row.value || (isZh ? '空字符串' : 'Empty string')}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

export function ExtractorRulesPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const queryClient = useQueryClient();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<ExtractorRule | null>(null);
  const [draft, setDraft] = useState(() => draftFor(text.extractorRules.defaultName));
  const [sample, setSample] = useState(() => exampleSample(isZh));
  const [previewResult, setPreview] = useState<(Preview & { enabled: boolean }) | null>(null);
  const previewRequest = useRef<AbortController | null>(null);
  const [ruleSearch, setRuleSearch] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ExtractorRule | null>(null);
  const [saveError, setSaveError] = useState('');
  const fields = fieldLabels(isZh);
  const modeOptions = [
    { value: 'first_match', label: isZh ? '首条命中' : 'First match' },
    { value: 'all_matches', label: isZh ? '全部命中' : 'All matches' },
    { value: 'capture_group', label: isZh ? '捕获组' : 'Capture group' }
  ];
  const uiCopy = {
    presetsLabel: isZh ? '常用规则预设' : 'Quick presets',
    resetForm: isZh ? '重置' : 'Reset',
    sandboxTitle: isZh ? '规则试匹配' : 'Rule preview',
    preview: isZh ? '试匹配' : 'Run preview',
    edit: isZh ? '编辑规则' : 'Edit rule',
    mode: isZh ? '提取方式' : 'Result mode',
    flag: isZh ? '修饰符' : 'Flags',
    capture: isZh ? '捕获组编号' : 'Group number',
    listTitle: isZh ? '已配置规则' : 'Configured rules',
    searchPlaceholder: isZh ? '搜索规则名称、正则、发件人或主题…' : 'Search by name, pattern, sender, or subject…',
    clearSearch: isZh ? '清空搜索' : 'Clear search',
    noSearchMatch: isZh ? '没有匹配的提取规则' : 'No matching extractor rules',
    emptyDesc: isZh ? '规则在域名邮箱的新邮件入库时执行。' : 'Rules run when new domain mail is stored.',
    applySixDigitCta: isZh ? '套用 6 位数字模板' : 'Use the 6-digit template',
    testRuleAction: isZh ? '载入试测' : 'Load for testing',
    copyPatternAction: isZh ? '复制正则' : 'Copy pattern',
    saveFailed: isZh ? '保存结果未确认，请刷新列表核对。' : 'Save not confirmed. Refresh the list to check.',
    previewFailed: isZh ? '试匹配暂不可用，请稍后重试。' : 'Preview unavailable. Try again later.'
  };

  useEffect(() => () => previewRequest.current?.abort(), []);
  const clearPreview = () => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    setPreview(null);
  };
  const updateDraft = (changes: Partial<RuleDraft>) => {
    clearPreview();
    setSaveError('');
    setDraft((prev) => ({ ...prev, ...changes }));
  };
  const updateSample = (changes: Partial<Sample>) => {
    clearPreview();
    setSample((prev) => ({ ...prev, ...changes }));
  };
  const loadDraft = (rule?: ExtractorRule, edit = false) => {
    setEditing(edit && rule ? rule : null);
    updateDraft(draftFor(rule?.name ?? text.extractorRules.defaultName, rule));
    if (rule) nameInputRef.current?.focus();
  };
  const rules = useQuery({
    queryKey: RULES_KEY,
    queryFn: ({ signal }) => api<ExtractorRule[]>(RULES_PATH, { signal })
  });
  const list = useMemo(() => (Array.isArray(rules.data) ? rules.data : []), [rules.data]);
  // 编辑沿用当前启停状态；载入试测只复制匹配条件，不修改原规则。
  const enabled = editing ? (list.find((rule) => rule.id === editing.id)?.enabled ?? editing.enabled) : true;
  const preview = previewResult?.enabled === enabled ? previewResult : null;
  const payload = {
    ...draft,
    name: draft.name.trim(), pattern: draft.pattern.trim(), flags: draft.flags.trim(),
    sender_contains: draft.sender_contains.trim(), subject_contains: draft.subject_contains.trim()
  };
  const validFields = draft.target_fields.length > 0 && Boolean(payload.pattern)
    && Number.isSafeInteger(draft.capture_group_index) && draft.capture_group_index >= 0;
  const runPreview = async () => {
    if (!validFields || preview?.state === 'pending') return;
    previewRequest.current?.abort();
    const request = new AbortController();
    previewRequest.current = request;
    setPreview({ state: 'pending', enabled });
    try {
      const visibleSample = {
        from: sample.from, subject: sample.subject,
        text: draft.target_fields.includes('text') ? sample.text : undefined,
        html: draft.target_fields.includes('html') ? sample.html : undefined
      };
      const result = await postJSON<{ matches: Match[] }>(`${RULES_PATH}/preview`, { ...payload, enabled, sample: visibleSample }, { signal: request.signal });
      if (!Array.isArray(result?.matches) || result.matches.some((item) => !FIELDS.includes(item.source_field) || typeof item.value !== 'string')) {
        throw new Error('Invalid preview');
      }
      if (!request.signal.aborted) setPreview({ state: 'ready', enabled, matches: result.matches });
    } catch (error) {
      if (!request.signal.aborted) setPreview({ state: 'error', enabled, error: error instanceof Error ? error.message : '' });
    } finally {
      if (previewRequest.current === request) previewRequest.current = null;
    }
  };

  const refreshRules = async () => {
    await queryClient.cancelQueries({ queryKey: RULES_KEY });
    await queryClient.invalidateQueries({ queryKey: RULES_KEY });
  };
  const saveRule = useMutation({
    mutationFn: ({ id, input }: { id?: number; input: RuleDraft & { label?: string } }) =>
      id ? patchJSON(`${RULES_PATH}/${id}`, input) : postJSON(RULES_PATH, input),
    onSuccess: async (_, { id }) => {
      toast.success(id ? (isZh ? '规则已更新' : 'Rule updated') : text.extractorRules.created);
      loadDraft();
      await refreshRules();
    },
    onError: (err: Error) => setSaveError(err.message || 'unknown')
  });
  const toggleRule = useMutation({
    mutationFn: (rule: ExtractorRule) => patchJSON(`${RULES_PATH}/${rule.id}`, { enabled: !rule.enabled }),
    onError: (err: Error) => toast.error(ruleProblem(err.message, isZh) || uiCopy.saveFailed),
    onSettled: refreshRules
  });
  const deleteRule = useMutation({
    mutationFn: (id: number) => api(`${RULES_PATH}/${id}`, { method: 'DELETE' }),
    onSuccess: async (_, id) => {
      setDeleteTarget(null);
      if (editing?.id === id) loadDraft();
      toast.success(text.extractorRules.deleted);
      await refreshRules();
    },
    onError: (err: Error) => toast.error(ruleProblem(err.message, isZh) || (isZh ? '删除未确认，请刷新核对。' : 'Deletion not confirmed. Refresh to check.'))
  });
  const filteredList = useMemo(() => {
    const query = ruleSearch.trim().toLowerCase();
    if (!query) return list;
    return list.filter((rule) => {
      const haystack = [rule.name, rule.pattern, rule.sender_contains || '', rule.subject_contains || '']
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [list, ruleSearch]);
  const applyPreset = (preset: (typeof RULE_PRESETS)[number], focusInput = false) => {
    updateDraft({ name: isZh ? preset.zh : preset.en, pattern: preset.pattern });
    if (focusInput) nameInputRef.current?.focus();
  };
  const invalid = preview?.state === 'error' && preview.error.startsWith('extractor:');
  const busy = saveRule.isPending || deleteRule.isPending || toggleRule.isPending;
  const canSave = validFields && Boolean(payload.name) && !invalid && preview?.state !== 'pending' && !busy;
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    setSaveError('');
    // 单独设置的标签不随名称修改。编辑不改变启停、优先级等独立字段。
    const label = !editing || editing.label === editing.name ? payload.name : undefined;
    saveRule.mutate({ id: editing?.id, input: { ...payload, label } });
  };

  return (
    <div className="extractor-page-flat">
      <header className="extractor-page-head">
        <h1>{text.extractorRules.title}</h1>
        <div className="console-list-head-actions">
          <IconButton title={text.common.refresh} onClick={() => void rules.refetch()} disabled={rules.isFetching} className={rules.isFetching ? 'is-pending' : ''}>
            <RefreshCw size={15} />
          </IconButton>
        </div>
      </header>
      <div className="extractor-workbench">
        <form className="extractor-composer panel-inset" data-onboarding-target="extractor-create" onSubmit={handleSubmit}>
          <div className="extractor-card-head">
            <div className="extractor-card-heading">
              <span className="extractor-icon-badge" aria-hidden="true"><ScanSearch size={15} /></span>
              <span className="automation-compose-title break-all">
                {editing ? `${uiCopy.edit} · ${editing.name}` : text.extractorRules.compose}
              </span>
            </div>
            {invalid ? <Badge size="sm" variant="danger">{isZh ? '规则无效' : 'Invalid rule'}</Badge> : null}
          </div>
          <div className="extractor-presets-block">
            <span className="extractor-presets-label"><Sparkles size={13} aria-hidden="true" />{uiCopy.presetsLabel}</span>
            <div className="extractor-preset-list" role="group" aria-label={uiCopy.presetsLabel}>
              {RULE_PRESETS.map((preset) => {
                const active = payload.pattern === preset.pattern;
                return (
                  <button key={preset.pattern} type="button" disabled={saveRule.isPending}
                    className={`extractor-preset-pill ${active ? 'is-active' : ''}`} onClick={() => applyPreset(preset)}>
                    <span className="extractor-preset-name">
                      {active && <Check size={12} aria-hidden="true" />}{isZh ? preset.zh : preset.en}
                    </span>
                    <code className="extractor-preset-code">{preset.pattern}</code>
                  </button>
                );
              })}
            </div>
          </div>
          <fieldset disabled={saveRule.isPending} className="automation-form-grid min-w-0">
            <label className="api-key-field">
              <span>{text.extractorRules.name}</span>
              <Input ref={nameInputRef} value={draft.name} maxLength={120} onChange={(e) => updateDraft({ name: e.target.value })} placeholder={text.extractorRules.namePlaceholder} />
            </label>
            <label className="api-key-field">
              <span className="field-label-with-tip">
                {text.extractorRules.pattern}
                <InfoTip text={isZh ? '使用 Go 正则，最多 512 字节。每个字段最多搜索前 128 KiB。' : 'Go regex, up to 512 bytes. Searches the first 128 KiB of each field.'} />
              </span>
              <Input className="mono-input" value={draft.pattern} onChange={(e) => updateDraft({ pattern: e.target.value })}
                placeholder={text.extractorRules.patternPlaceholder} spellCheck={false} invalid={invalid} />
            </label>
            <label className="api-key-field">
              <span>{text.extractorRules.sender}</span>
              <Input value={draft.sender_contains} maxLength={255} onChange={(e) => updateDraft({ sender_contains: e.target.value })} placeholder={text.extractorRules.senderPlaceholder} />
            </label>
            <label className="api-key-field">
              <span>{text.extractorRules.subject}</span>
              <Input value={draft.subject_contains} maxLength={255} onChange={(e) => updateDraft({ subject_contains: e.target.value })} placeholder={text.extractorRules.subjectPlaceholder} />
            </label>
            <div className="api-key-field">
              <span>{uiCopy.mode}</span>
              <SelectDropdown ariaLabel={uiCopy.mode} value={draft.result_mode} options={modeOptions} disabled={saveRule.isPending}
                onChange={(result_mode) => updateDraft({ result_mode, capture_group_index: result_mode === 'capture_group' ? 1 : 0 })} />
            </div>
            <label className="api-key-field">
              <span className="field-label-with-tip">{uiCopy.flag}
                <InfoTip text={isZh ? 'i 忽略大小写，m 按行匹配首尾，s 让点号匹配换行。' : 'i ignores case, m enables line anchors, s lets a dot match newlines.'} />
              </span>
              <Input value={draft.flags} maxLength={3} spellCheck={false} placeholder="ims" onChange={(e) => updateDraft({ flags: e.target.value })} />
            </label>
            {draft.result_mode === 'capture_group' && (
              <label className="api-key-field">
                <span>{uiCopy.capture}</span>
                <Input type="number" min={0} step={1} value={Number.isNaN(draft.capture_group_index) ? '' : draft.capture_group_index}
                  onChange={(e) => updateDraft({ capture_group_index: e.target.valueAsNumber })} />
              </label>
            )}
          </fieldset>
          <div className="extractor-preset-list" role="group" aria-label={isZh ? '提取字段' : 'Target fields'}>
            {FIELDS.map((field) => {
              const order = draft.target_fields.indexOf(field);
              return (
                <button key={field} type="button" aria-pressed={order >= 0} disabled={saveRule.isPending}
                  className={`extractor-preset-pill ${order >= 0 ? 'is-active' : ''}`}
                  onClick={() => updateDraft({ target_fields: order >= 0 ? draft.target_fields.filter((f) => f !== field) : [...draft.target_fields, field] })}>
                  {order >= 0 && <span className="extractor-preset-code">{order + 1}</span>}{fields[field]}
                </button>
              );
            })}
          </div>
          {!draft.target_fields.length && <p role="alert">{isZh ? '请至少选择一个字段。' : 'Select at least one field.'}</p>}
          {saveError && <div role="alert" className="extractor-sandbox-error">
            {saveError === 'name and pattern are required' ? extractorErrorMessage(saveError, text) : ruleProblem(saveError, isZh) || uiCopy.saveFailed}
          </div>}
          <div className="extractor-form-footer">
            <p className="automation-hint">
              {draft.result_mode === 'all_matches'
                ? (isZh ? '每个字段最多保留 25 项。' : 'Up to 25 matches per field.')
                : draft.result_mode === 'capture_group'
                  ? (isZh ? '每字段取首次命中的指定组。' : 'Selected group of the first match per field.')
                  : (isZh ? '按所选顺序取第一项。' : 'First match in the selected order.')}
            </p>
            <div className="extractor-form-actions">
              <Button type="button" variant="ghost" size="sm" leadingIcon={<RotateCcw size={13} />} onClick={() => loadDraft()} disabled={saveRule.isPending}>
                {editing ? text.common.cancel : uiCopy.resetForm}
              </Button>
              <Button type="submit" variant="primary" size="sm" leadingIcon={editing ? <Check size={15} /> : <Plus size={15} />}
                loading={saveRule.isPending} disabled={!canSave}>
                {editing ? (isZh ? '保存更改' : 'Save changes') : text.extractorRules.add}
              </Button>
            </div>
          </div>
        </form>
        <section className="extractor-sandbox panel-inset" aria-label={uiCopy.sandboxTitle}>
          <div className="extractor-card-head">
            <div className="extractor-card-heading">
              <span className="extractor-icon-badge is-sandbox" aria-hidden="true"><FlaskConical size={15} /></span>
              <span className="automation-compose-title">{uiCopy.sandboxTitle}</span>
            </div>
            <div className="extractor-sandbox-tools">
              <Button type="button" variant="secondary" size="sm" onClick={() => updateSample(exampleSample(isZh))}>
                {isZh ? '填入示例' : 'Fill sample'}
              </Button>
              <IconButton title={isZh ? '清空样例' : 'Clear sample'} onClick={() => updateSample({ from: '', subject: '', text: '', html: '' })}>
                <Eraser size={14} />
              </IconButton>
            </div>
          </div>
          <div className="automation-form-grid">
            {(['from', 'subject'] as const).map((field) => (
              <label key={field} className="api-key-field">
                <span>{fields[field]}</span>
                <Input value={sample[field]} onChange={(e) => updateSample({ [field]: e.target.value })} />
              </label>
            ))}
          </div>
          {(['text', 'html'] as const).map((field) => draft.target_fields.includes(field) && (
            <label key={field} className="api-key-field">
              <span>{fields[field]}</span>
              <textarea className="extractor-sample-textarea" rows={3} value={sample[field]} spellCheck={false}
                onChange={(e) => updateSample({ [field]: e.target.value })} />
            </label>
          ))}
          <div className="extractor-form-footer">
            <p className="automation-hint">
              {isZh ? '点击后将样例发到本站，请使用虚构内容。' : 'Preview sends the sample to this site. Use fictional data.'}
              {!enabled && (isZh ? ' 当前规则已停用。可用「载入试测」单独测试。' : ' This rule is disabled. Use “Load for testing” to try a copy.')}
            </p>
            <Button type="button" variant="secondary" size="sm" onClick={() => void runPreview()} disabled={!validFields || preview?.state === 'pending'} loading={preview?.state === 'pending'}>
              {uiCopy.preview}
            </Button>
          </div>
          <div className="extractor-sandbox-result" aria-live="polite">
            {preview?.state === 'pending' ? <span>{text.common.loading}</span> : preview?.state === 'error' ? (
              <div className="extractor-sandbox-error" role="alert">
                <AlertCircle size={15} aria-hidden="true" />{ruleProblem(preview.error, isZh) || uiCopy.previewFailed}
              </div>
            ) : preview?.state === 'ready' ? (
              preview.matches.length ? (
                <div className="extractor-match-panel">
                  <div className="extractor-match-summary">
                    <span className="extractor-match-ok"><CheckCircle2 size={14} aria-hidden="true" />
                      {isZh ? `命中 ${preview.matches.length} 项` : `Matches · ${preview.matches.length}`}
                    </span>
                  </div>
                  <div className="extractor-match-chips">
                    {preview.matches.map((item, idx) => (
                      <button key={idx} type="button" className={`extractor-match-chip ${idx === 0 ? 'is-first' : ''}`}
                        title={isZh ? '复制匹配值' : 'Copy match'} onClick={(event) => void copy(item.value, { event })}>
                        <span className="extractor-match-index">{fields[item.source_field]}</span>
                        <code className="extractor-match-value">{item.value || (isZh ? '空字符串' : 'Empty string')}</code>
                      </button>
                    ))}
                  </div>
                </div>
              ) : <p className="extractor-sandbox-note">
                {enabled
                  ? (isZh ? '样例未命中，请核对筛选条件和提取字段。' : 'No matches. Check the filters and target fields.')
                  : (isZh ? '规则已停用，不提取内容。' : 'This rule is disabled. No values are extracted.')}
              </p>
            ) : <p className="extractor-sandbox-note">{isZh ? '点击试匹配查看当前规则的结果。' : 'Run a preview to check the current rule.'}</p>}
          </div>
        </section>
      </div>
      <section className="extractor-list-section extractor-list-card">
        <div className="extractor-list-toolbar">
          <div className="extractor-list-heading">
            <h2 className="extractor-list-title">{uiCopy.listTitle}</h2>
            <Badge size="sm" variant="secondary">{ruleSearch.trim() ? `${filteredList.length} / ${list.length}` : list.length}</Badge>
          </div>
          {list.length > 0 && (
            <div className="extractor-list-search">
              <Search size={14} aria-hidden="true" />
              <Input controlSize="sm" value={ruleSearch} placeholder={uiCopy.searchPlaceholder} onChange={(event) => setRuleSearch(event.target.value)} />
              {ruleSearch && (
                <button type="button" className="extractor-search-clear" aria-label={uiCopy.clearSearch} onClick={() => setRuleSearch('')}>
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
        {rules.isError ? (
          <EmptyState tone="error" label={isZh ? '读取规则失败，请刷新重试。' : 'Could not load rules. Refresh to retry.'} />
        ) : rules.isLoading ? (
          <EmptyState tone="neutral" icon={<Loader2 size={18} className="animate-spin" />} label={text.common.loading} />
        ) : list.length === 0 ? (
          <div className="extractor-empty-card" role="status" aria-live="polite">
            <span className="extractor-empty-badge" aria-hidden="true"><ScanSearch size={20} /></span>
            <p className="extractor-empty-title">{text.extractorRules.empty}</p>
            <p className="extractor-empty-desc">{uiCopy.emptyDesc}</p>
            <Button type="button" variant="secondary" size="sm" leadingIcon={<Sparkles size={14} />} disabled={busy} onClick={() => applyPreset(RULE_PRESETS[0], true)}>
              {uiCopy.applySixDigitCta}
            </Button>
          </div>
        ) : filteredList.length === 0 ? (
          <div className="extractor-empty-card is-compact" role="status" aria-live="polite">
            <p className="extractor-empty-title">{uiCopy.noSearchMatch}</p>
            <Button type="button" variant="secondary" size="sm" onClick={() => setRuleSearch('')}>{uiCopy.clearSearch}</Button>
          </div>
        ) : (
          <ul className="extractor-rule-list">
            {filteredList.map((rule) => (
              <li key={rule.id} className="extractor-rule-row">
                <div className="extractor-rule-main">
                  <div className="extractor-rule-head">
                    <span className="automation-primary-cell">{rule.name}</span>
                    <StatusPill ok={rule.enabled}>{rule.enabled ? text.extractorRules.enabled : text.extractorRules.disabled}</StatusPill>
                    {!rule.owner_id && <span className="extractor-scope-chip">{isZh ? '全站只读' : 'Site rule · read only'}</span>}
                  </div>
                  <div className="extractor-rule-detail">
                    <code className="automation-code extractor-rule-pattern">{rule.pattern}</code>
                    <div className="extractor-rule-tags">
                      <span className="extractor-scope-chip is-muted">{modeOptions.find((mode) => mode.value === rule.result_mode)?.label || rule.result_mode}</span>
                      <span className="extractor-scope-chip is-muted">{draftFor(rule.name, rule).target_fields.map((field) => fields[field]).join(' · ')}</span>
                      {rule.sender_contains && <span className="extractor-scope-chip">{text.extractorRules.senderPrefix.replace('{value}', rule.sender_contains)}</span>}
                      {rule.subject_contains && <span className="extractor-scope-chip">{text.extractorRules.subjectPrefix.replace('{value}', rule.subject_contains)}</span>}
                    </div>
                  </div>
                </div>
                <div className="extractor-rule-actions flex-wrap">
                  <IconButton title={uiCopy.copyPatternAction} onClick={(event) => void copy(rule.pattern, { event })}>
                    <Copy size={14} aria-hidden="true" />
                  </IconButton>
                  <Button variant="ghost" size="sm" leadingIcon={<FlaskConical size={13} />} disabled={busy} onClick={() => loadDraft(rule)}>
                    {uiCopy.testRuleAction}
                  </Button>
                  {Boolean(rule.owner_id) && (
                    <>
                      <Switch size="sm" aria-label={`${rule.enabled ? (isZh ? '停用' : 'Disable') : (isZh ? '启用' : 'Enable')} ${rule.name}`}
                        checked={rule.enabled} disabled={busy} pending={toggleRule.isPending && toggleRule.variables.id === rule.id}
                        onCheckedChange={() => toggleRule.mutate(rule)} />
                      <IconButton title={uiCopy.edit} ariaLabel={`${uiCopy.edit} ${rule.name}`} disabled={busy} onClick={() => loadDraft(rule, true)}>
                        <Pencil size={14} />
                      </IconButton>
                      <IconButton title={text.common.delete} ariaLabel={`${text.common.delete} ${rule.name}`} disabled={busy} onClick={() => setDeleteTarget(rule)}>
                        <Trash2 size={14} />
                      </IconButton>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <ConfirmModal open={Boolean(deleteTarget)} title={isZh ? '删除提取规则' : 'Delete extractor rule'}
        description={isZh ? `删除「${deleteTarget?.name}」后，新邮件将不再执行这条规则。` : `New messages will no longer use “${deleteTarget?.name}”.`}
        danger confirmLoading={deleteRule.isPending} confirmText={text.common.delete} cancelText={text.common.cancel}
        onCancel={() => setDeleteTarget(null)} onConfirm={() => { if (deleteTarget && !busy) deleteRule.mutate(deleteTarget.id); }} />
    </div>
  );
}
