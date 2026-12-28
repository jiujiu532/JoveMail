import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eraser,
  FlaskConical,
  Loader2,
  Mail,
  Plus,
  RotateCcw,
  ScanSearch,
  Sparkles,
  X
} from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, patchJSON, postJSON, type MessageDetail, type MessageSummary, type PaginatedResponse } from '../../api';
import { DialogShell, IconButton, InfoTip, SelectDropdown } from '../../components/shared';
import { Badge, Button, Input } from '../../components/ui';
import { copy } from '../../lib/clipboard';
import { relativeTime } from '../../lib/display';
import { useText } from '../../locales';
import { extractorErrorMessage } from '../../pages/extractorRuleErrors';
import { useAppStore } from '../../store';
import {
  FIELDS,
  RULE_PRESETS,
  RULES_PATH,
  type ExtractorDialogMode,
  type ExtractorRule,
  type FlagChar,
  type Match,
  type PreviewState,
  type RuleDraft,
  type Sample
} from './types';
import {
  buildHighlightGroups,
  draftFor,
  exampleSample,
  fieldLabels,
  formatCharSize,
  ruleProblem,
  toggleFlag
} from './utils';

const FLAG_META: ReadonlyArray<{ flag: FlagChar; zh: string; en: string }> = [
  { flag: 'i', zh: '忽略大小写', en: 'Ignore case' },
  { flag: 'm', zh: '多行模式', en: 'Multiline' },
  { flag: 's', zh: '点号跨行', en: 'Dot matches newline' }
];

const RECENT_EMAILS_LIMIT = 15;

export type ExtractorRuleDialogProps = {
  mode: ExtractorDialogMode;
  rule?: ExtractorRule | null;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
};

/** 宽版双栏提取规则弹窗：左侧配置规则与限定条件，右侧实时试匹配并支持按需载入最近邮件。 */
export function ExtractorRuleDialog({ mode, rule, onClose, onSaved }: ExtractorRuleDialogProps) {
  const text = useText();
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const nameInputRef = useRef<HTMLInputElement>(null);
  const recentTriggerRef = useRef<HTMLButtonElement>(null);
  const recentPickerRef = useRef<HTMLDivElement>(null);
  const previewRequest = useRef<AbortController | null>(null);
  const emailFetchRequest = useRef<AbortController | null>(null);

  const initialDraft = useMemo(
    () => draftFor(rule?.name ?? text.extractorRules.defaultName, rule),
    [rule, text.extractorRules.defaultName]
  );

  const [draft, setDraft] = useState<RuleDraft>(() => initialDraft);
  const [sample, setSample] = useState<Sample>(() => exampleSample(isZh));
  const [htmlExpanded, setHtmlExpanded] = useState(false);
  const [simulateEnabled, setSimulateEnabled] = useState(false);
  const [previewResult, setPreviewResult] = useState<(PreviewState & { enabled: boolean }) | null>(null);
  const [saveError, setSaveError] = useState('');
  const [recentPickerOpen, setRecentPickerOpen] = useState(false);
  const [loadingEmailId, setLoadingEmailId] = useState<string | null>(null);

  const fields = useMemo(() => fieldLabels(isZh), [isZh]);
  const modeOptions = useMemo(
    () => [
      { value: 'first_match', label: isZh ? '首条命中' : 'First match' },
      { value: 'all_matches', label: isZh ? '全部命中' : 'All matches' },
      { value: 'capture_group', label: isZh ? '捕获组' : 'Capture group' }
    ],
    [isZh]
  );

  // 仅在用户主动点击「从最近邮件载入」时才发起查询，避免弹窗打开就触发无意义请求。
  const recentEmails = useQuery({
    queryKey: ['extractor-recent-emails', RECENT_EMAILS_LIMIT],
    queryFn: ({ signal }) =>
      api<PaginatedResponse<MessageSummary> | MessageSummary[]>(
        `/api/emails/recent?limit=${RECENT_EMAILS_LIMIT}`,
        { signal }
      ),
    enabled: recentPickerOpen,
    staleTime: 15_000,
    retry: false
  });

  const recentItems = useMemo(() => {
    if (!recentEmails.data) return [];
    if (Array.isArray(recentEmails.data)) return recentEmails.data;
    return Array.isArray(recentEmails.data.items) ? recentEmails.data.items : [];
  }, [recentEmails.data]);

  useEffect(() => () => {
    previewRequest.current?.abort();
    emailFetchRequest.current?.abort();
  }, []);

  // 打开最近邮件下拉后支持点击外部或按 Escape 优先关闭下拉，不直接关闭外层规则弹窗。
  useEffect(() => {
    if (!recentPickerOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (recentPickerRef.current?.contains(target) || recentTriggerRef.current?.contains(target)) return;
      setRecentPickerOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setRecentPickerOpen(false);
      recentTriggerRef.current?.focus();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [recentPickerOpen]);

  const clearPreview = () => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    setPreviewResult(null);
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

  // 编辑模式默认实时读取原规则启用态（支持勾选「按启用状态试测」）；新建与全站只读规则试测始终按启用态试匹配。
  const liveRuleEnabled = mode === 'edit' ? (rule?.enabled ?? true) : true;
  const effectiveEnabled = mode === 'edit' ? (liveRuleEnabled || simulateEnabled) : true;
  const preview = previewResult?.enabled === effectiveEnabled ? previewResult : null;

  const payload = {
    ...draft,
    name: draft.name.trim(),
    pattern: draft.pattern.trim(),
    flags: draft.flags.trim(),
    sender_contains: draft.sender_contains.trim(),
    subject_contains: draft.subject_contains.trim()
  };

  const validFields =
    draft.target_fields.length > 0 &&
    Boolean(payload.pattern) &&
    Number.isSafeInteger(draft.capture_group_index) &&
    draft.capture_group_index >= 0;

  const runPreview = async () => {
    if (!validFields || preview?.state === 'pending') return;
    previewRequest.current?.abort();
    const request = new AbortController();
    previewRequest.current = request;
    setPreviewResult({ state: 'pending', enabled: effectiveEnabled });
    try {
      const visibleSample = {
        from: sample.from,
        subject: sample.subject,
        text: draft.target_fields.includes('text') ? sample.text : undefined,
        html: draft.target_fields.includes('html') ? sample.html : undefined
      };
      const result = await postJSON<{ matches: Match[] }>(
        `${RULES_PATH}/preview`,
        { ...payload, enabled: effectiveEnabled, sample: visibleSample },
        { signal: request.signal }
      );
      if (
        !Array.isArray(result?.matches) ||
        result.matches.some((item) => !FIELDS.includes(item.source_field) || typeof item.value !== 'string')
      ) {
        throw new Error('Invalid preview');
      }
      if (!request.signal.aborted) {
        setPreviewResult({ state: 'ready', enabled: effectiveEnabled, matches: result.matches });
      }
    } catch (error) {
      if (!request.signal.aborted) {
        setPreviewResult({
          state: 'error',
          enabled: effectiveEnabled,
          error: error instanceof Error ? error.message : ''
        });
      }
    } finally {
      if (previewRequest.current === request) previewRequest.current = null;
    }
  };

  const pickRecentEmail = async (summary: MessageSummary) => {
    emailFetchRequest.current?.abort();
    const request = new AbortController();
    emailFetchRequest.current = request;
    setLoadingEmailId(summary.id);
    try {
      const detail = await api<MessageDetail>(`/api/email/${encodeURIComponent(summary.id)}`, {
        signal: request.signal
      });
      if (request.signal.aborted) return;
      const textBody = detail.text_content || '';
      const htmlBody = detail.html_content || '';
      updateSample({
        from: detail.from_address || summary.from_address || '',
        subject: detail.subject || summary.subject || '',
        text: textBody,
        html: htmlBody
      });
      if (!textBody.trim() && htmlBody.trim()) {
        setHtmlExpanded(true);
      }
      setRecentPickerOpen(false);
      toast.success(isZh ? '已载入最近邮件作为试测样例' : 'Loaded message as preview sample');
    } catch {
      if (!request.signal.aborted) {
        toast.error(isZh ? '无法载入该邮件正文，请稍后重试。' : 'Could not load message body. Try again.');
      }
    } finally {
      if (emailFetchRequest.current === request) {
        emailFetchRequest.current = null;
        setLoadingEmailId(null);
      }
    }
  };

  const saveRule = useMutation({
    mutationFn: ({ id, input }: { id?: number; input: RuleDraft & { label?: string } }) =>
      id ? patchJSON(`${RULES_PATH}/${id}`, input) : postJSON(RULES_PATH, input),
    onSuccess: async (_, { id }) => {
      toast.success(id ? (isZh ? '规则已更新' : 'Rule updated') : text.extractorRules.created);
      await onSaved();
      onClose();
    },
    onError: (err: Error) => setSaveError(err.message || 'unknown')
  });

  const invalid = preview?.state === 'error' && preview.error.startsWith('extractor:');
  const canSave = validFields && Boolean(payload.name) && !invalid && preview?.state !== 'pending' && !saveRule.isPending;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    setSaveError('');
    if (mode === 'edit' && rule) {
      // 保留用户自定义 label，且绝不附带 enabled / sample / owner_id / id。
      const label = rule.label === rule.name ? payload.name : undefined;
      saveRule.mutate({ id: rule.id, input: { ...payload, ...(label !== undefined ? { label } : {}) } });
      return;
    }
    saveRule.mutate({ input: { ...payload, label: payload.name } });
  };

  const applyPreset = (preset: (typeof RULE_PRESETS)[number]) => {
    updateDraft({ name: isZh ? preset.zh : preset.en, pattern: preset.pattern });
  };

  const resetDraft = () => {
    clearPreview();
    setSaveError('');
    setSimulateEnabled(false);
    setDraft(initialDraft);
  };

  const dialogTitle =
    mode === 'edit' && rule
      ? `${isZh ? '编辑规则' : 'Edit rule'} · ${rule.name}`
      : mode === 'sandbox'
        ? rule
          ? `${isZh ? '全站规则试测' : 'Test site rule'} · ${rule.name}`
          : (isZh ? '全站规则试测' : 'Test site rule')
        : (isZh ? '新增提取规则' : 'Add extractor rule');

  const dialogDesc =
    mode === 'edit'
      ? (isZh
        ? '修改规则并在右侧实时试匹配；保存前不会影响已生效规则，且不改变启停状态。'
        : 'Edit the rule and test it live on the right; changes do not apply until saved and keep the current enabled state.')
      : mode === 'sandbox'
        ? (isZh
          ? '此为全站只读规则，不可直接修改；可在右侧直接试匹配，或调整参数后另存为个人规则。'
          : 'Read-only site rule. Test it live on the right, or tweak and save as your own rule.')
        : (isZh
          ? '配置正则表达式与筛选范围，保存后对新入库的域名邮件自动生效。'
          : 'Configure a regex and scope. Saved rules apply automatically to new domain mail.');

  const submitLabel =
    mode === 'edit'
      ? (isZh ? '保存更改' : 'Save changes')
      : mode === 'sandbox'
        ? (isZh ? '另存为个人规则' : 'Save as my rule')
        : text.extractorRules.add;

  const modeHint =
    draft.result_mode === 'all_matches'
      ? (isZh ? '每个字段最多保留 25 项。' : 'Up to 25 matches per field.')
      : draft.result_mode === 'capture_group'
        ? (isZh ? '每字段取首次命中的指定组。' : 'Selected group of the first match per field.')
        : (isZh ? '按所选顺序取第一项。' : 'First match in the selected order.');

  const highlightGroups = useMemo(
    () => (preview?.state === 'ready' ? buildHighlightGroups(preview.matches, sample) : []),
    [preview, sample]
  );

  return (
    <DialogShell
      as="form"
      className="modal-panel automation-dialog extractor-rule-dialog"
      titleId="extractor-rule-dialog-title"
      descriptionId="extractor-rule-dialog-desc"
      onClose={onClose}
      onSubmit={handleSubmit}
      initialFocusRef={nameInputRef}
      closeOnEscape={!recentPickerOpen}
    >
      <div className="modal-header">
        <div>
          <h2 id="extractor-rule-dialog-title">{dialogTitle}</h2>
          <p id="extractor-rule-dialog-desc">{dialogDesc}</p>
        </div>
        <IconButton
          className="modal-close-btn"
          title={text.common.close}
          onClick={onClose}
        >
          <X size={16} />
        </IconButton>
      </div>

      <div className="extractor-dialog-grid">
        {/* 左栏：规则配置 */}
        <div className="extractor-composer">
          <div className="extractor-card-head">
            <div className="extractor-card-heading">
              <span className="extractor-icon-badge" aria-hidden="true">
                <ScanSearch size={15} />
              </span>
              <span className="automation-compose-title">
                {isZh ? '规则配置' : 'Rule settings'}
              </span>
              {mode === 'sandbox' ? (
                <Badge size="sm" variant="muted">
                  {isZh ? '全站只读' : 'Site rule'}
                </Badge>
              ) : null}
            </div>
            {invalid ? <Badge size="sm" variant="danger">{isZh ? '规则无效' : 'Invalid rule'}</Badge> : null}
          </div>

          <div className="extractor-presets-block">
            <span className="extractor-presets-label">
              <Sparkles size={13} aria-hidden="true" />
              {isZh ? '常用规则预设' : 'Quick presets'}
            </span>
            <div className="extractor-preset-list" role="group" aria-label={isZh ? '常用规则预设' : 'Quick presets'}>
              {RULE_PRESETS.map((preset) => {
                const active = payload.pattern === preset.pattern;
                return (
                  <button
                    key={preset.pattern}
                    type="button"
                    disabled={saveRule.isPending}
                    className={`extractor-preset-pill ${active ? 'is-active' : ''}`}
                    onClick={() => applyPreset(preset)}
                  >
                    <span className="extractor-preset-name">
                      {active ? <Check size={12} aria-hidden="true" /> : null}
                      {isZh ? preset.zh : preset.en}
                    </span>
                    <code className="extractor-preset-code">{preset.pattern}</code>
                  </button>
                );
              })}
            </div>
          </div>

          <fieldset disabled={saveRule.isPending} className="extractor-composer-fields min-w-0">
            <div className="automation-form-grid">
              <label className="api-key-field">
                <span>{text.extractorRules.name}</span>
                <Input
                  ref={nameInputRef}
                  value={draft.name}
                  maxLength={120}
                  onChange={(event) => updateDraft({ name: event.target.value })}
                  placeholder={text.extractorRules.namePlaceholder}
                />
              </label>

              <label className="api-key-field">
                <span className="field-label-with-tip">
                  {text.extractorRules.pattern}
                  <InfoTip
                    text={
                      isZh
                        ? '使用 Go 正则，最多 512 字节。每个字段最多搜索前 128 KiB。'
                        : 'Go regex, up to 512 bytes. Searches the first 128 KiB of each field.'
                    }
                  />
                </span>
                <Input
                  className="mono-input"
                  value={draft.pattern}
                  onChange={(event) => updateDraft({ pattern: event.target.value })}
                  placeholder={text.extractorRules.patternPlaceholder}
                  spellCheck={false}
                  invalid={invalid}
                />
              </label>
            </div>

            <div className={`automation-form-grid${draft.result_mode !== 'capture_group' ? ' is-single' : ''}`}>
              <div className="api-key-field">
                <span>{isZh ? '提取方式' : 'Result mode'}</span>
                <SelectDropdown
                  ariaLabel={isZh ? '提取方式' : 'Result mode'}
                  value={draft.result_mode}
                  options={modeOptions}
                  disabled={saveRule.isPending}
                  onChange={(result_mode) =>
                    updateDraft({
                      result_mode,
                      capture_group_index: result_mode === 'capture_group' ? 1 : 0
                    })
                  }
                />
              </div>
              {draft.result_mode === 'capture_group' ? (
                <label className="api-key-field">
                  <span>{isZh ? '捕获组编号' : 'Capture group'}</span>
                  <Input
                    type="number"
                    min={0}
                    step={1}
                    value={Number.isNaN(draft.capture_group_index) ? '' : draft.capture_group_index}
                    onChange={(event) => updateDraft({ capture_group_index: event.target.valueAsNumber })}
                  />
                </label>
              ) : null}
            </div>

            {/* 修饰符：i / m / s 三枚直观切换按钮，始终生成规范顺序 ims */}
            <div className="extractor-field-block">
              <div className="extractor-field-head">
                <span className="extractor-field-label">{isZh ? '修饰符' : 'Flags'}</span>
                <span className="extractor-field-hint">
                  {draft.flags ? <code className="extractor-flag-pill">{draft.flags}</code> : (isZh ? '默认无修饰符' : 'None')}
                </span>
              </div>
              <div className="extractor-flag-group" role="group" aria-label={isZh ? '修饰符' : 'Flags'}>
                {FLAG_META.map((item) => {
                  const active = draft.flags.includes(item.flag);
                  return (
                    <button
                      key={item.flag}
                      type="button"
                      aria-pressed={active}
                      data-flag={item.flag}
                      disabled={saveRule.isPending}
                      className={`extractor-flag-btn ${active ? 'is-active' : ''}`}
                      onClick={() => updateDraft({ flags: toggleFlag(draft.flags, item.flag) })}
                    >
                      <code className="extractor-flag-char">{item.flag}</code>
                      <span>{isZh ? item.zh : item.en}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 提取字段（按点击顺序匹配） */}
            <div className="extractor-field-block">
              <div className="extractor-field-head">
                <span className="extractor-field-label">{isZh ? '提取字段' : 'Target fields'}</span>
                <span className="extractor-field-hint">
                  {isZh ? '按点击顺序匹配' : 'Matched in click order'}
                </span>
              </div>
              <div className="extractor-preset-list" role="group" aria-label={isZh ? '提取字段' : 'Target fields'}>
                {FIELDS.map((field) => {
                  const order = draft.target_fields.indexOf(field);
                  return (
                    <button
                      key={field}
                      type="button"
                      aria-pressed={order >= 0}
                      disabled={saveRule.isPending}
                      className={`extractor-preset-pill ${order >= 0 ? 'is-active' : ''}`}
                      onClick={() =>
                        updateDraft({
                          target_fields:
                            order >= 0
                              ? draft.target_fields.filter((f) => f !== field)
                              : [...draft.target_fields, field]
                        })
                      }
                    >
                      {order >= 0 ? <span className="extractor-preset-code">{order + 1}</span> : null}
                      <span>{fields[field]}</span>
                    </button>
                  );
                })}
              </div>
              {draft.target_fields.length === 0 ? (
                <p role="alert" className="extractor-field-alert">
                  {isZh ? '请至少选择一个字段。' : 'Select at least one field.'}
                </p>
              ) : null}
            </div>

            {/* 限定条件（可选） */}
            <div className="extractor-field-block">
              <span className="extractor-field-label">
                {isZh ? '限定条件（可选）' : 'Filters (optional)'}
              </span>
              <div className="automation-form-grid">
                <label className="api-key-field">
                  <span>{isZh ? '发件人包含' : 'Sender contains'}</span>
                  <Input
                    value={draft.sender_contains}
                    maxLength={255}
                    onChange={(event) => updateDraft({ sender_contains: event.target.value })}
                    placeholder={text.extractorRules.senderPlaceholder}
                  />
                </label>
                <label className="api-key-field">
                  <span>{isZh ? '主题包含' : 'Subject contains'}</span>
                  <Input
                    value={draft.subject_contains}
                    maxLength={255}
                    onChange={(event) => updateDraft({ subject_contains: event.target.value })}
                    placeholder={text.extractorRules.subjectPlaceholder}
                  />
                </label>
              </div>
            </div>
          </fieldset>

          {saveError ? (
            <div role="alert" className="extractor-sandbox-error">
              <AlertCircle size={15} aria-hidden="true" />
              <span>
                {saveError === 'name and pattern are required'
                  ? extractorErrorMessage(saveError, text)
                  : ruleProblem(saveError, isZh) ||
                    (isZh ? '保存结果未确认，请刷新列表核对。' : 'Save not confirmed. Refresh the list to check.')}
              </span>
            </div>
          ) : null}
        </div>

        {/* 右栏：实时试匹配 */}
        <section className="extractor-sandbox" aria-label={isZh ? '规则试匹配' : 'Rule preview'}>
          <div className="extractor-card-head">
            <div className="extractor-card-heading">
              <span className="extractor-icon-badge is-sandbox" aria-hidden="true">
                <FlaskConical size={15} />
              </span>
              <span className="automation-compose-title">
                {isZh ? '规则试匹配' : 'Rule preview'}
              </span>
            </div>
            <div className="extractor-sandbox-tools">
              <Button
                ref={recentTriggerRef}
                type="button"
                variant="secondary"
                size="sm"
                leadingIcon={<Mail size={13} />}
                aria-expanded={recentPickerOpen}
                aria-haspopup="true"
                onClick={() => setRecentPickerOpen((prev) => !prev)}
              >
                {isZh ? '从最近邮件载入' : 'Load recent email'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => updateSample(exampleSample(isZh))}
              >
                {isZh ? '填入示例' : 'Fill sample'}
              </Button>
              <IconButton
                title={isZh ? '清空样例' : 'Clear sample'}
                onClick={() => updateSample({ from: '', subject: '', text: '', html: '' })}
              >
                <Eraser size={14} />
              </IconButton>
            </div>
          </div>

          {recentPickerOpen ? (
            <div
              ref={recentPickerRef}
              className="extractor-recent-picker"
              role="region"
              aria-label={isZh ? '选择最近邮件' : 'Choose a recent email'}
            >
              <div className="extractor-recent-picker-head">
                <span>{isZh ? '选择一封最近邮件填入样例' : 'Pick a recent email to populate the sample'}</span>
                <button
                  type="button"
                  className="extractor-recent-picker-close"
                  aria-label={text.common.close}
                  onClick={() => setRecentPickerOpen(false)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
              {recentEmails.isLoading ? (
                <div className="extractor-recent-picker-state">
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  <span>{text.common.loading}</span>
                </div>
              ) : recentEmails.isError ? (
                <div className="extractor-recent-picker-state">
                  <span>{isZh ? '读取最近邮件失败' : 'Failed to load recent emails'}</span>
                  <Button type="button" size="sm" variant="secondary" onClick={() => void recentEmails.refetch()}>
                    {text.common.retry}
                  </Button>
                </div>
              ) : recentItems.length === 0 ? (
                <div className="extractor-recent-picker-state">
                  <span>{isZh ? '暂无最近邮件' : 'No recent emails found'}</span>
                </div>
              ) : (
                <ul className="extractor-recent-picker-list">
                  {recentItems.map((item) => {
                    const picking = loadingEmailId === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          className="extractor-recent-picker-item"
                          disabled={loadingEmailId !== null}
                          onClick={() => void pickRecentEmail(item)}
                        >
                          <span className="extractor-recent-picker-row">
                            <strong className="extractor-recent-picker-subject">
                              {item.subject || text.common.noSubject}
                            </strong>
                            <span className="extractor-recent-picker-time">
                              {picking ? <Loader2 size={12} className="animate-spin" /> : relativeTime(item.created_at)}
                            </span>
                          </span>
                          <span className="extractor-recent-picker-meta">
                            <span>{item.from_address}</span>
                            {item.recipient ? <span>→ {item.recipient}</span> : null}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          <div className="automation-form-grid">
            {(['from', 'subject'] as const).map((field) => (
              <label key={field} className="api-key-field">
                <span>{fields[field]}</span>
                <Input
                  value={sample[field]}
                  onChange={(event) => updateSample({ [field]: event.target.value })}
                />
              </label>
            ))}
          </div>

          {draft.target_fields.includes('text') ? (
            <label className="api-key-field">
              <span>{fields.text}</span>
              <textarea
                className="extractor-sample-textarea"
                rows={4}
                value={sample.text}
                spellCheck={false}
                onChange={(event) => updateSample({ text: event.target.value })}
              />
            </label>
          ) : null}

          {draft.target_fields.includes('html') ? (
            <div className="extractor-html-section">
              <button
                type="button"
                className={`extractor-html-toggle ${htmlExpanded ? 'is-open' : ''}`}
                aria-expanded={htmlExpanded}
                onClick={() => setHtmlExpanded((prev) => !prev)}
              >
                <span className="extractor-html-toggle-lead">
                  {htmlExpanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                  <span>
                    {htmlExpanded
                      ? (isZh ? '收起 HTML 正文' : 'Hide HTML body')
                      : (isZh ? '展开 HTML 样例' : 'HTML body')}
                  </span>
                </span>
                <span className={`extractor-html-badge ${sample.html.length > 0 ? 'has-content' : ''}`}>
                  {sample.html.length > 0
                    ? (isZh ? `已载入 · ${formatCharSize(sample.html, true)}` : `Loaded · ${formatCharSize(sample.html, false)}`)
                    : (isZh ? '可选' : 'Optional')}
                </span>
              </button>
              {htmlExpanded ? (
                <textarea
                  className="extractor-sample-textarea extractor-html-textarea"
                  aria-label={fields.html}
                  rows={4}
                  value={sample.html}
                  spellCheck={false}
                  placeholder={isZh ? '粘贴或从最近邮件载入 HTML 正文…' : 'Paste or load HTML body…'}
                  onChange={(event) => updateSample({ html: event.target.value })}
                />
              ) : null}
            </div>
          ) : null}

          <div className="extractor-form-footer">
            <div className="extractor-sandbox-hint-col">
              <p className="automation-hint">
                {isZh ? '服务端按 Go 正则执行，不保存样例。' : 'Runs Go regex on server; sample is not saved.'}
                {mode === 'edit' && !liveRuleEnabled
                  ? (isZh ? ' 当前规则已停用。' : ' This rule is disabled.')
                  : ''}
              </p>
              {mode === 'edit' && !liveRuleEnabled ? (
                <label className="extractor-sim-toggle">
                  <input
                    type="checkbox"
                    checked={simulateEnabled}
                    onChange={(event) => {
                      clearPreview();
                      setSimulateEnabled(event.target.checked);
                    }}
                  />
                  <span>{isZh ? '按启用状态试测' : 'Simulate enabled'}</span>
                </label>
              ) : null}
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void runPreview()}
              disabled={!validFields || preview?.state === 'pending'}
              loading={preview?.state === 'pending'}
            >
              {isZh ? '试匹配' : 'Run preview'}
            </Button>
          </div>

          <div className="extractor-sandbox-result" aria-live="polite">
            {preview?.state === 'pending' ? (
              <span className="extractor-sandbox-note">{text.common.loading}</span>
            ) : preview?.state === 'error' ? (
              <div className="extractor-sandbox-error" role="alert">
                <AlertCircle size={15} aria-hidden="true" />
                <span>
                  {ruleProblem(preview.error, isZh) ||
                    (isZh ? '试匹配暂不可用，请稍后重试。' : 'Preview unavailable. Try again later.')}
                </span>
              </div>
            ) : preview?.state === 'ready' ? (
              preview.matches.length > 0 ? (
                <div className="extractor-match-panel">
                  <div className="extractor-match-summary">
                    <span className="extractor-match-ok">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      {isZh ? `命中 ${preview.matches.length} 项` : `Matches · ${preview.matches.length}`}
                    </span>
                  </div>
                  {highlightGroups.length > 0 ? (
                    <div
                      className="extractor-highlight-preview"
                      aria-label={isZh ? '命中高亮预览' : 'Highlighted preview'}
                    >
                      {highlightGroups.map((group) => (
                        <div key={group.field} className="extractor-highlight-group">
                          {highlightGroups.length > 1 ? (
                            <span className="extractor-highlight-field">{fields[group.field]}</span>
                          ) : null}
                          <p className="extractor-highlight-text">
                            {group.segments.map((seg, idx) =>
                              seg.matched ? (
                                <mark
                                  key={idx}
                                  className={`extractor-highlight${seg.isFirst ? ' is-first' : ''}`}
                                >
                                  {seg.text}
                                </mark>
                              ) : (
                                <span key={idx}>{seg.text}</span>
                              )
                            )}
                          </p>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <div className="extractor-match-chips">
                    {preview.matches.map((item, idx) => (
                      <button
                        key={`${item.source_field}-${idx}`}
                        type="button"
                        className={`extractor-match-chip ${idx === 0 ? 'is-first' : ''}`}
                        title={isZh ? '复制匹配值' : 'Copy match'}
                        onClick={(event) => void copy(item.value, { event })}
                      >
                        <span className="extractor-match-index">{fields[item.source_field]}</span>
                        <code className="extractor-match-value">
                          {item.value || (isZh ? '空字符串' : 'Empty string')}
                        </code>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="extractor-sandbox-note">
                  {effectiveEnabled
                    ? (isZh ? '样例未命中，请核对筛选条件和提取字段。' : 'No matches. Check the filters and target fields.')
                    : (isZh ? '规则已停用，不提取内容。' : 'This rule is disabled. No values are extracted.')}
                </p>
              )
            ) : (
              <p className="extractor-sandbox-note">
                {isZh ? '点击试匹配查看当前规则的结果。' : 'Run a preview to check the current rule.'}
              </p>
            )}
          </div>
        </section>
      </div>

      <div className="modal-footer extractor-dialog-footer">
        <p className="automation-hint">{modeHint}</p>
        <div className="extractor-form-actions">
          {mode !== 'edit' ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              leadingIcon={<RotateCcw size={13} />}
              onClick={resetDraft}
              disabled={saveRule.isPending}
            >
              {isZh ? '重置' : 'Reset'}
            </Button>
          ) : null}
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saveRule.isPending}>
            {mode === 'sandbox' ? text.common.close : text.common.cancel}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            leadingIcon={mode === 'edit' ? <Check size={15} /> : <Plus size={15} />}
            loading={saveRule.isPending}
            disabled={!canSave}
          >
            {submitLabel}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
