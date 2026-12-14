import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Eraser,
  FlaskConical,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import { type FormEvent, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';
import { EmptyState, IconButton, InfoTip, StatusPill, TitleWithHelp } from '../components/shared';
import { Badge, Button, Input, PageHeader, Panel } from '../components/ui';
import type { HelpBlock } from '../lib/automationHelp';
import { copy } from '../lib/clipboard';
import { useText } from '../locales';
import { useAppStore } from '../store';
import '../styles/automation.css';

type ExtractorRule = {
  id: number;
  name: string;
  label?: string;
  enabled: boolean;
  pattern: string;
  flags?: string;
  result_mode: string;
  sender_contains?: string;
  subject_contains?: string;
};

type RulePreset = {
  id: string;
  labelZh: string;
  labelEn: string;
  ruleNameZh: string;
  ruleNameEn: string;
  pattern: string;
};

type RegexMatchItem = {
  value: string;
  start: number;
  end: number;
};

type RegexEvaluation =
  | { state: 'empty' }
  | { state: 'invalid'; error: string }
  | { state: 'ready'; matches: RegexMatchItem[]; truncated: boolean };

const MAX_TEST_MATCHES = 30;

const RULE_PRESETS: RulePreset[] = [
  {
    id: 'code-6',
    labelZh: '6 位验证码',
    labelEn: '6-digit code',
    ruleNameZh: '6 位验证码',
    ruleNameEn: '6-digit code',
    pattern: '\\d{6}'
  },
  {
    id: 'code-4',
    labelZh: '4 位验证码',
    labelEn: '4-digit code',
    ruleNameZh: '4 位验证码',
    ruleNameEn: '4-digit code',
    pattern: '\\b\\d{4}\\b'
  },
  {
    id: 'link',
    labelZh: '激活链接',
    labelEn: 'Activation link',
    ruleNameZh: '激活链接',
    ruleNameEn: 'Activation link',
    pattern: 'https?://\\S+'
  },
  {
    id: 'alnum',
    labelZh: '字母数字码',
    labelEn: 'Alphanumeric code',
    ruleNameZh: '字母数字码',
    ruleNameEn: 'Alphanumeric code',
    pattern: '[A-Z0-9]{6,8}'
  }
];

const DEFAULT_SAMPLE_ZH = [
  '【JoveMail】您好，您本次登录的安全验证码为 482910（10 分钟内有效）。',
  '如使用快捷口令请输入 7391，或使用邀请码 JM7X9K2P。',
  '激活地址：https://app.jovemail.dev/verify?token=ab92k8'
].join('\n');

const DEFAULT_SAMPLE_EN = [
  '[JoveMail] Your verification code is 482910 (valid for 10 minutes).',
  'Quick PIN: 7391 · Backup invite code: JM7X9K2P.',
  'Activation link: https://app.jovemail.dev/verify?token=ab92k8'
].join('\n');

/** 安全执行正则试匹配，避免零宽匹配或过多命中导致卡顿。 */
function evaluateRegex(pattern: string, sample: string): RegexEvaluation {
  const trimmed = pattern.trim();
  if (!trimmed) {
    return { state: 'empty' };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(trimmed, 'g');
  } catch (err) {
    return {
      state: 'invalid',
      error: err instanceof Error ? err.message : String(err)
    };
  }
  if (!sample) {
    return { state: 'ready', matches: [], truncated: false };
  }
  const matches: RegexMatchItem[] = [];
  let truncated = false;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(sample)) !== null) {
    if (matches.length >= MAX_TEST_MATCHES) {
      truncated = true;
      break;
    }
    const matchedText = match[0];
    const start = match.index;
    const end = start + matchedText.length;
    if (matchedText.length > 0) {
      matches.push({ value: matchedText, start, end });
    } else {
      regex.lastIndex += 1;
    }
    if (regex.lastIndex > sample.length) break;
  }
  return { state: 'ready', matches, truncated };
}

function buildHighlightedSegments(sample: string, matches: RegexMatchItem[]) {
  if (!sample || matches.length === 0) return null;
  const parts: Array<{ text: string; isMatch: boolean; isFirst: boolean; key: string }> = [];
  let cursor = 0;
  matches.forEach((item, index) => {
    if (item.start > cursor) {
      parts.push({
        text: sample.slice(cursor, item.start),
        isMatch: false,
        isFirst: false,
        key: `t-${cursor}-${item.start}`
      });
    }
    if (item.end > item.start && item.start >= cursor) {
      parts.push({
        text: sample.slice(item.start, item.end),
        isMatch: true,
        isFirst: index === 0,
        key: `m-${index}-${item.start}`
      });
      cursor = item.end;
    }
  });
  if (cursor < sample.length) {
    parts.push({
      text: sample.slice(cursor),
      isMatch: false,
      isFirst: false,
      key: `t-${cursor}-${sample.length}`
    });
  }
  return parts;
}

export function extractorErrorMessage(message: string, text: ReturnType<typeof useText>) {
  if (message === 'name and pattern are required') {
    return `${text.extractorRules.nameRequired} / ${text.extractorRules.patternRequired}`;
  }
  return message;
}

export function ExtractorRulesPage() {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
  const queryClient = useQueryClient();

  const nameInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(text.extractorRules.defaultName);
  const [pattern, setPattern] = useState('\\d{6}');
  const [senderContains, setSenderContains] = useState('');
  const [subjectContains, setSubjectContains] = useState('');
  const [appliedPresetId, setAppliedPresetId] = useState<string | null>(null);
  const [sampleText, setSampleText] = useState(() => (isZh ? DEFAULT_SAMPLE_ZH : DEFAULT_SAMPLE_EN));
  const [ruleSearch, setRuleSearch] = useState('');

  const uiCopy = useMemo(
    () =>
      isZh
        ? {
            ruleCountUnit: '条规则',
            presetsLabel: '常用规则预设',
            appliedTag: '已填充',
            patternValid: '语法有效',
            patternInvalid: '语法错误',
            resetForm: '重置',
            sandboxTitle: '实时正则试匹配',
            sandboxTip: '粘贴真实邮件片段即可实时检验当前正则语法与提取结果；默认采用首条命中（first_match）。',
            fillSample: '填入示例',
            clearSample: '清空',
            samplePlaceholder: '在此粘贴示例邮件正文或主题，实时预览高亮命中结果…',
            sandboxEmptyPattern: '输入正则表达式后即可实时试匹配。',
            sandboxEmptySample: '粘贴邮件示例文本，或点击右上角「填入示例」立即试测。',
            sandboxInvalidTitle: '正则表达式语法有误',
            sandboxNoMatch: '当前示例未命中任何内容，可微调正则或更换文本。',
            sandboxMatchedCount: (count: number, truncated: boolean) =>
              `已命中 ${count}${truncated ? '+' : ''} 处`,
            firstMatchTag: '首条提取',
            copyMatchHint: '点击复制命中值',
            listTitle: '已配置规则',
            searchPlaceholder: '搜索规则名称、正则、发件人或主题…',
            clearSearch: '清空搜索',
            noSearchMatch: '没有匹配的提取规则',
            emptyDesc: '配置好正则后，本地 SMTP 新入库邮件会自动提取验证码或链接并写入结果字段。',
            applySixDigitCta: '一键套用「6 位验证码」模板',
            testRuleAction: '载入试测',
            copyPatternAction: '复制正则',
            loadedToTester: '已载入规则到试测区',
            scopeAll: '全部字段'
          }
        : {
            ruleCountUnit: 'rules',
            presetsLabel: 'Quick presets',
            appliedTag: 'Applied',
            patternValid: 'Valid regex',
            patternInvalid: 'Invalid regex',
            resetForm: 'Reset',
            sandboxTitle: 'Live regex tester',
            sandboxTip: 'Paste an email snippet to validate syntax and preview matches in real time (first_match mode).',
            fillSample: 'Fill sample',
            clearSample: 'Clear',
            samplePlaceholder: 'Paste a sample email body or subject here to preview live matches…',
            sandboxEmptyPattern: 'Enter a regex pattern to preview matches in real time.',
            sandboxEmptySample: 'Paste sample text or click “Fill sample” to test immediately.',
            sandboxInvalidTitle: 'Invalid regex syntax',
            sandboxNoMatch: 'No matches found in the sample text. Adjust the pattern or sample.',
            sandboxMatchedCount: (count: number, truncated: boolean) =>
              `${count}${truncated ? '+' : ''} ${count === 1 ? 'match' : 'matches'}`,
            firstMatchTag: 'First match',
            copyMatchHint: 'Click to copy value',
            listTitle: 'Configured rules',
            searchPlaceholder: 'Search by name, pattern, sender, or subject…',
            clearSearch: 'Clear search',
            noSearchMatch: 'No matching extractor rules',
            emptyDesc: 'Incoming local SMTP mail is matched automatically to extract codes and links.',
            applySixDigitCta: 'Apply “6-digit code” template',
            testRuleAction: 'Test in sandbox',
            copyPatternAction: 'Copy pattern',
            loadedToTester: 'Loaded rule into tester',
            scopeAll: 'All fields'
          },
    [isZh]
  );

  const help = useMemo<HelpBlock>(
    () => ({
      title: text.extractorRules.title,
      summary: text.extractorRules.helpSummary,
      steps: [
        text.extractorRules.helpStep1,
        text.extractorRules.helpStep2,
        text.extractorRules.helpStep3,
        text.extractorRules.helpStep4
      ],
      tips: [text.extractorRules.helpTip1, text.extractorRules.helpTip2]
    }),
    [text]
  );

  const rules = useQuery({
    queryKey: ['extractor-rules'],
    queryFn: () => api<ExtractorRule[]>('/api/extractor-rules')
  });

  const createRule = useMutation({
    mutationFn: () =>
      postJSON('/api/extractor-rules', {
        name: name.trim(),
        label: name.trim(),
        pattern: pattern.trim(),
        enabled: true,
        result_mode: 'first_match',
        target_fields: ['subject', 'text', 'html'],
        sender_contains: senderContains.trim() || undefined,
        subject_contains: subjectContains.trim() || undefined
      }),
    onSuccess: async () => {
      toast.success(text.extractorRules.created);
      setSenderContains('');
      setSubjectContains('');
      await queryClient.invalidateQueries({ queryKey: ['extractor-rules'] });
    },
    onError: (err: Error) => toast.error(extractorErrorMessage(err.message, text))
  });

  const deleteRule = useMutation({
    mutationFn: (id: number) => api(`/api/extractor-rules/${id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.success(text.extractorRules.deleted);
      await queryClient.invalidateQueries({ queryKey: ['extractor-rules'] });
    },
    onError: (err: Error) => toast.error(extractorErrorMessage(err.message, text))
  });

  const list = useMemo(() => (Array.isArray(rules.data) ? rules.data : []), [rules.data]);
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

  const regexEval = useMemo(() => evaluateRegex(pattern, sampleText), [pattern, sampleText]);
  const highlightedSegments = useMemo(
    () => (regexEval.state === 'ready' ? buildHighlightedSegments(sampleText, regexEval.matches) : null),
    [regexEval, sampleText]
  );

  const canCreate = Boolean(name.trim() && pattern.trim() && regexEval.state !== 'invalid');

  const applyPreset = (preset: RulePreset, focusInput = false) => {
    setName(isZh ? preset.ruleNameZh : preset.ruleNameEn);
    setPattern(preset.pattern);
    setAppliedPresetId(preset.id);
    if (!sampleText.trim()) {
      setSampleText(isZh ? DEFAULT_SAMPLE_ZH : DEFAULT_SAMPLE_EN);
    }
    window.setTimeout(() => {
      setAppliedPresetId((current) => (current === preset.id ? null : current));
    }, 1500);
    if (focusInput) {
      nameInputRef.current?.focus();
    }
  };

  const resetForm = () => {
    setName(text.extractorRules.defaultName);
    setPattern('\\d{6}');
    setSenderContains('');
    setSubjectContains('');
    setAppliedPresetId(null);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canCreate || createRule.isPending) return;
    createRule.mutate();
  };

  const loadRuleIntoTester = (rule: ExtractorRule) => {
    setName(rule.name);
    setPattern(rule.pattern);
    setSenderContains(rule.sender_contains || '');
    setSubjectContains(rule.subject_contains || '');
    if (!sampleText.trim()) {
      setSampleText(isZh ? DEFAULT_SAMPLE_ZH : DEFAULT_SAMPLE_EN);
    }
    toast.success(uiCopy.loadedToTester);
    nameInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  return (
    <div className="automation-page extractor-page">
      <Panel className="automation-panel extractor-panel">
        <PageHeader
          title={<TitleWithHelp title={text.extractorRules.title} help={help} />}
          actions={
            <div className="extractor-header-actions">
              <span className="extractor-count-pill" aria-live="polite">
                {list.length} {uiCopy.ruleCountUnit}
              </span>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<RefreshCw size={14} className={rules.isFetching ? 'animate-spin' : ''} />}
                onClick={() => {
                  void rules.refetch();
                }}
              >
                {text.common.refresh}
              </Button>
            </div>
          }
        />

        {/* 两列工作区：左侧规则构建表单 + 右侧实时正则试匹配沙盒 */}
        <div className="extractor-workbench">
          <form
            className="extractor-composer panel-inset"
            data-onboarding-target="extractor-create"
            onSubmit={handleSubmit}
          >
            <div className="extractor-card-head">
              <div className="extractor-card-heading">
                <span className="extractor-icon-badge" aria-hidden="true">
                  <ScanSearch size={15} />
                </span>
                <span className="automation-compose-title">
                  <span>{text.extractorRules.compose}</span>
                  <InfoTip text={text.extractorRules.composeHint} />
                </span>
              </div>
              {regexEval.state === 'invalid' ? (
                <Badge size="sm" variant="danger">
                  {uiCopy.patternInvalid}
                </Badge>
              ) : regexEval.state === 'ready' ? (
                <Badge size="sm" variant="success">
                  {uiCopy.patternValid}
                </Badge>
              ) : null}
            </div>

            {/* 常用规则预设快捷填充栏 */}
            <div className="extractor-presets-block">
              <span className="extractor-presets-label">
                <Sparkles size={13} aria-hidden="true" />
                <span>{uiCopy.presetsLabel}</span>
              </span>
              <div className="extractor-preset-list" role="group" aria-label={uiCopy.presetsLabel}>
                {RULE_PRESETS.map((preset) => {
                  const isActive = pattern.trim() === preset.pattern;
                  const isApplied = appliedPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`extractor-preset-pill ${isActive ? 'is-active' : ''} ${isApplied ? 'is-applied' : ''}`}
                      onClick={() => applyPreset(preset)}
                    >
                      <span className="extractor-preset-name">
                        {isApplied ? <Check size={12} aria-hidden="true" /> : null}
                        {isZh ? preset.labelZh : preset.labelEn}
                      </span>
                      <code className="extractor-preset-code">{preset.pattern}</code>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="automation-form-grid">
              <label className="api-key-field">
                <span className="field-label-with-tip">
                  {text.extractorRules.name}
                  <InfoTip text={text.extractorRules.nameTip} />
                </span>
                <input
                  ref={nameInputRef}
                  className="input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={text.extractorRules.namePlaceholder}
                />
              </label>
              <label className="api-key-field">
                <span className="field-label-with-tip">
                  {text.extractorRules.pattern}
                  <InfoTip text={text.extractorRules.patternTip} />
                </span>
                <input
                  className={`input mono-input ${regexEval.state === 'invalid' ? 'extractor-input-invalid' : ''}`}
                  value={pattern}
                  onChange={(e) => setPattern(e.target.value)}
                  placeholder={text.extractorRules.patternPlaceholder}
                  spellCheck={false}
                />
              </label>
              <label className="api-key-field">
                <span className="field-label-with-tip">
                  {text.extractorRules.sender}
                  <InfoTip text={text.extractorRules.senderTip} />
                </span>
                <input
                  className="input"
                  value={senderContains}
                  onChange={(e) => setSenderContains(e.target.value)}
                  placeholder={text.extractorRules.senderPlaceholder}
                />
              </label>
              <label className="api-key-field">
                <span className="field-label-with-tip">
                  {text.extractorRules.subject}
                  <InfoTip text={text.extractorRules.subjectTip} />
                </span>
                <input
                  className="input"
                  value={subjectContains}
                  onChange={(e) => setSubjectContains(e.target.value)}
                  placeholder={text.extractorRules.subjectPlaceholder}
                />
              </label>
            </div>

            {/* 表单底部内联操作栏 */}
            <div className="extractor-form-footer">
              <p className="automation-hint">{text.extractorRules.formHint}</p>
              <div className="extractor-form-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  leadingIcon={<RotateCcw size={13} />}
                  onClick={resetForm}
                >
                  {uiCopy.resetForm}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  leadingIcon={<Plus size={15} />}
                  loading={createRule.isPending}
                  disabled={createRule.isPending || !canCreate}
                >
                  {text.extractorRules.add}
                </Button>
              </div>
            </div>
          </form>

          {/* 右侧实时正则试匹配沙盒 */}
          <section className="extractor-sandbox panel-inset" aria-label={uiCopy.sandboxTitle}>
            <div className="extractor-card-head">
              <div className="extractor-card-heading">
                <span className="extractor-icon-badge is-sandbox" aria-hidden="true">
                  <FlaskConical size={15} />
                </span>
                <span className="automation-compose-title">
                  <span>{uiCopy.sandboxTitle}</span>
                  <InfoTip wide text={uiCopy.sandboxTip} />
                </span>
              </div>
              <div className="extractor-sandbox-tools">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setSampleText(isZh ? DEFAULT_SAMPLE_ZH : DEFAULT_SAMPLE_EN)}
                >
                  {uiCopy.fillSample}
                </Button>
                {sampleText ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    leadingIcon={<Eraser size={13} />}
                    onClick={() => setSampleText('')}
                  >
                    {uiCopy.clearSample}
                  </Button>
                ) : null}
              </div>
            </div>

            <textarea
              className="extractor-sample-textarea"
              rows={4}
              value={sampleText}
              onChange={(e) => setSampleText(e.target.value)}
              placeholder={uiCopy.samplePlaceholder}
              spellCheck={false}
            />

            <div className="extractor-sandbox-result" aria-live="polite">
              {regexEval.state === 'empty' ? (
                <p className="extractor-sandbox-note">{uiCopy.sandboxEmptyPattern}</p>
              ) : regexEval.state === 'invalid' ? (
                <div className="extractor-sandbox-error" role="alert">
                  <AlertCircle size={15} aria-hidden="true" />
                  <div className="extractor-sandbox-error-body">
                    <strong>{uiCopy.sandboxInvalidTitle}</strong>
                    <code>{regexEval.error}</code>
                  </div>
                </div>
              ) : !sampleText.trim() ? (
                <p className="extractor-sandbox-note">{uiCopy.sandboxEmptySample}</p>
              ) : regexEval.matches.length === 0 ? (
                <p className="extractor-sandbox-note">{uiCopy.sandboxNoMatch}</p>
              ) : (
                <div className="extractor-match-panel">
                  <div className="extractor-match-summary">
                    <span className="extractor-match-ok">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      <span>{uiCopy.sandboxMatchedCount(regexEval.matches.length, regexEval.truncated)}</span>
                    </span>
                    <span className="extractor-match-first-hint">
                      {uiCopy.firstMatchTag}：<code>{regexEval.matches[0].value}</code>
                    </span>
                  </div>

                  {highlightedSegments ? (
                    <div className="extractor-highlight-preview">
                      {highlightedSegments.map((segment) =>
                        segment.isMatch ? (
                          <mark
                            key={segment.key}
                            className={`extractor-highlight ${segment.isFirst ? 'is-first' : ''}`}
                          >
                            {segment.text}
                          </mark>
                        ) : (
                          <span key={segment.key}>{segment.text}</span>
                        )
                      )}
                    </div>
                  ) : null}

                  <div className="extractor-match-chips" aria-label={uiCopy.copyMatchHint}>
                    {regexEval.matches.map((item, idx) => (
                      <button
                        key={`${idx}-${item.start}`}
                        type="button"
                        className={`extractor-match-chip ${idx === 0 ? 'is-first' : ''}`}
                        title={uiCopy.copyMatchHint}
                        onClick={(event) => {
                          void copy(item.value, { event });
                        }}
                      >
                        <span className="extractor-match-index">#{idx + 1}</span>
                        <code className="extractor-match-value">{item.value}</code>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>

        {/* 规则列表工具条与内容区 */}
        <section className="extractor-list-section">
          <div className="extractor-list-toolbar">
            <div className="extractor-list-heading">
              <h2 className="extractor-list-title">{uiCopy.listTitle}</h2>
              <Badge size="sm" variant="secondary">
                {ruleSearch.trim() ? `${filteredList.length} / ${list.length}` : list.length}
              </Badge>
            </div>
            {list.length > 0 ? (
              <div className="extractor-list-search">
                <Search size={14} aria-hidden="true" />
                <Input
                  controlSize="sm"
                  value={ruleSearch}
                  placeholder={uiCopy.searchPlaceholder}
                  onChange={(event) => setRuleSearch(event.target.value)}
                />
                {ruleSearch ? (
                  <button
                    type="button"
                    className="extractor-search-clear"
                    aria-label={uiCopy.clearSearch}
                    onClick={() => setRuleSearch('')}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {rules.isError ? (
            <EmptyState label={rules.error.message} />
          ) : rules.isLoading ? (
            <EmptyState label={text.common.loading} />
          ) : list.length === 0 ? (
            <div className="extractor-empty-card" role="status" aria-live="polite">
              <span className="extractor-empty-badge" aria-hidden="true">
                <ScanSearch size={20} />
              </span>
              <p className="extractor-empty-title">{text.extractorRules.empty}</p>
              <p className="extractor-empty-desc">{uiCopy.emptyDesc}</p>
              <Button
                type="button"
                variant="primary"
                size="sm"
                leadingIcon={<Sparkles size={14} />}
                onClick={() => applyPreset(RULE_PRESETS[0], true)}
              >
                {uiCopy.applySixDigitCta}
              </Button>
            </div>
          ) : filteredList.length === 0 ? (
            <div className="extractor-empty-card is-compact" role="status" aria-live="polite">
              <p className="extractor-empty-title">{uiCopy.noSearchMatch}</p>
              <Button type="button" variant="secondary" size="sm" onClick={() => setRuleSearch('')}>
                {uiCopy.clearSearch}
              </Button>
            </div>
          ) : (
            <ul className="extractor-rule-list">
              {filteredList.map((rule) => (
                <li key={rule.id} className="extractor-rule-row">
                  <div className="extractor-rule-main">
                    <div className="extractor-rule-head">
                      <span className="automation-primary-cell">{rule.name}</span>
                      <StatusPill ok={rule.enabled}>
                        {rule.enabled ? text.extractorRules.enabled : text.extractorRules.disabled}
                      </StatusPill>
                    </div>
                    <div className="extractor-rule-detail">
                      <code className="automation-code extractor-rule-pattern">{rule.pattern}</code>
                      <div className="extractor-rule-tags">
                        {rule.sender_contains ? (
                          <span className="extractor-scope-chip">
                            {text.extractorRules.senderPrefix.replace('{value}', rule.sender_contains)}
                          </span>
                        ) : null}
                        {rule.subject_contains ? (
                          <span className="extractor-scope-chip">
                            {text.extractorRules.subjectPrefix.replace('{value}', rule.subject_contains)}
                          </span>
                        ) : null}
                        {!rule.sender_contains && !rule.subject_contains ? (
                          <span className="extractor-scope-chip is-muted">
                            {text.extractorRules.defaultFields || uiCopy.scopeAll}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  <div className="extractor-rule-actions">
                    <IconButton
                      title={uiCopy.copyPatternAction}
                      onClick={(event) => {
                        void copy(rule.pattern, { event });
                      }}
                    >
                      <Copy size={14} aria-hidden="true" />
                    </IconButton>
                    <Button
                      variant="ghost"
                      size="sm"
                      leadingIcon={<FlaskConical size={13} />}
                      onClick={() => loadRuleIntoTester(rule)}
                    >
                      {uiCopy.testRuleAction}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      leadingIcon={<Trash2 size={14} />}
                      disabled={deleteRule.isPending}
                      onClick={() => deleteRule.mutate(rule.id)}
                    >
                      {text.common.delete}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </Panel>
    </div>
  );
}
