import { useState, type RefObject } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Gift,
  History,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { InfoTip, SegmentedTabs, SelectDropdown } from '../../components/shared';
import { Button, Input, Switch } from '../../components/ui';
import type { SettingsConflictState } from '../../hooks';
import { useAppStore } from '../../store';
import { formatDonateFieldLabel } from './settingsHelpers';
import {
  parseMachineJSON,
  prizeOdds,
  type DonateRewardSettings,
  type Machine,
  type Prize,
  type PrizeKind,
  type Terms,
} from './types';

const templates: [string, string, Terms][] = [
  [
    '宽松型',
    'Relaxed',
    { min_stay_days: 3, commitment_days: 15, repair_days: 14, violation_days: 30, exit_limit: 5 },
  ],
  [
    '均衡型',
    'Balanced',
    { min_stay_days: 7, commitment_days: 30, repair_days: 7, violation_days: 90, exit_limit: 3 },
  ],
  [
    '严格型',
    'Strict',
    { min_stay_days: 15, commitment_days: 90, repair_days: 3, violation_days: 180, exit_limit: 2 },
  ],
];

const fields: [keyof Terms, string, string, string, string][] = [
  ['min_stay_days', '冷静期', 'Qualification', '天', 'd'],
  ['commitment_days', '最低承诺', 'Commitment', '天', 'd'],
  ['repair_days', '修复宽限', 'Repair grace', '天', 'd'],
  ['violation_days', '违规有效期', 'Violation TTL', '天', 'd'],
  ['exit_limit', '禁捐阈值', 'Exit limit', '次', '×'],
];

const kinds: [PrizeKind, string, string][] = [
  ['balance', '余额（分）', 'Balance (cents)'],
  ['api_calls', 'API 次数', 'API calls'],
  ['plan', '会员时长', 'Membership'],
  ['growth_boost', '成长天数', 'Growth days'],
  ['redraw', '再抽一次', 'Draw again'],
  ['empty', '谢谢参与', 'No prize'],
];

// 推荐示例奖池（总权重 10：余额 ¥1.00 占 20%、API 200 次占 30%、谢谢参与占 50%，载入后可直接编辑）
function createStarterPrizes(): Prize[] {
  return [
    { id: 'p1', kind: 'balance', cents: 100, weight: 2 },
    { id: 'p2', kind: 'api_calls', api_calls: 200, weight: 3 },
    { id: 'p3', kind: 'empty', weight: 5 },
  ];
}

// 实时将「分」换算为人民币元，避免管理员心算
function formatYuanFromCents(cents: number): string {
  if (!Number.isFinite(cents) || cents < 0) return '—';
  return `≈ ¥${(cents / 100).toFixed(2)}`;
}

// 实时将「基点」换算为倍数（10000 基点 = 1.00×）
function formatFactorMultiplier(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  return `${(bps / 10000).toFixed(2)}×`;
}

function matchesTemplate(value: Terms, tpl: Terms) {
  return (
    value.min_stay_days === tpl.min_stay_days &&
    value.commitment_days === tpl.commitment_days &&
    value.repair_days === tpl.repair_days &&
    value.violation_days === tpl.violation_days &&
    value.exit_limit === tpl.exit_limit
  );
}

function amountPreview(m: Machine, bps: number) {
  const [c, a, d, k] = [m.base_cents, m.base_api_calls, m.base_draws, bps];
  if (![c, a, d, k].every((v) => Number.isSafeInteger(v) && v >= 0)) return '—';
  const scale = (v: number, extra = 0) => (BigInt(v) * BigInt(k) + BigInt(extra)) / 10000n;
  return [scale(c, 5000), scale(a), scale(d)].join(' / ');
}

function formatDiffDisplayValue(value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseWholeIntInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isMachineFieldKey(key: string): boolean {
  return (
    key === 'machine_json' ||
    key === 'prizes' ||
    key.startsWith('base_') ||
    key.startsWith('level-') ||
    key.startsWith('prize-')
  );
}

export function DonationSettingsForm({
  value,
  currentVersion,
  change,
  save,
  canSubmit = true,
  pending,
  fieldErrors = {},
  rawNumericDrafts = {},
  onRawNumericChange,
  onClearRawNumericDrafts,
  onClearFieldError,
  conflict = null,
  conflictPanelRef,
  onReloadLatest,
  onRebaseLatest,
  onOpenHistory,
}: {
  value: DonateRewardSettings;
  currentVersion: number;
  change: (
    next: DonateRewardSettings | ((current: DonateRewardSettings) => DonateRewardSettings)
  ) => void;
  save: () => void;
  canSubmit?: boolean;
  pending: boolean;
  fieldErrors?: Record<string, string>;
  rawNumericDrafts?: Record<string, string>;
  onRawNumericChange?: (fieldKey: string, raw: string | null) => void;
  onClearRawNumericDrafts?: (prefix?: string) => void;
  onClearFieldError?: (fieldKey: string) => void;
  conflict?: SettingsConflictState<DonateRewardSettings> | null;
  conflictPanelRef?: RefObject<HTMLDivElement | null>;
  onReloadLatest?: () => void;
  onRebaseLatest?: () => void;
  onOpenHistory?: () => void;
}) {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const [json, setJson] = useState(false);
  const m = parseMachineJSON(value.machine_json);
  // 统一走函数式更新，避免同一渲染帧内连续操作（如点模板 + 新增奖品）用旧闭包覆盖前一次变更
  const patch = (updater: Partial<Machine> | ((currentMachine: Machine) => Partial<Machine>)) =>
    change((current) => {
      const currentMachine = parseMachineJSON(current.machine_json);
      if (!currentMachine) return current;
      const changes = typeof updater === 'function' ? updater(currentMachine) : updater;
      return {
        ...current,
        machine_json: JSON.stringify({ ...currentMachine, ...changes }),
      };
    });
  const prize = (index: number, updater: (currentPrize: Prize) => Prize) =>
    patch((currentMachine) => ({
      prizes: currentMachine.prizes.map((item, i) => (i === index ? updater(item) : item)),
    }));
  const odds = prizeOdds(m?.prizes ?? [], zh);
  const oddsMap = new Map(odds.map((o) => [o.id, o]));
  const totalWeight = odds.reduce((sum, item) => sum + item.weight, 0);
  const effectiveMode: 'form' | 'json' = json || !m ? 'json' : 'form';

  const kindOptions = kinds.map(([v, cn, en]) => ({ value: v, label: zh ? cn : en }));

  const governanceTip = zh
    ? '冷静期与最低承诺期同时起算，确认持续异常时一同暂停。已入池域名沿用原约定，禁捐阈值按当前设置判断。'
    : 'Qualification and commitment start together and pause on confirmed failure. Existing donations retain their terms. The current violation threshold applies.';

  const baseAwardTip = zh
    ? '单域首次达标后发放的一次性基础奖励，省略项默认为 0，至少一项须大于 0；实际数额按入池档位系数缩放。'
    : 'One-time base award per eligible domain. Omitted values default to 0 and at least one must be positive; scaled by entry level multiplier.';

  const levelsTip = zh
    ? '等级从第 0 天开始，天数和系数逐档递增。10000 基点代表 1 倍。预览依次显示余额（分）、API 次数和抽奖次数。'
    : 'Start at day 0. Days and multipliers must increase. 10,000 basis points means 1×. Preview shows cents, API calls and draws.';

  const poolTip = zh
    ? '抽奖时使用当前全站统一配置。可添加同类不同面值，至少启用一个非再抽奖项。'
    : 'All draws use the current site-wide configuration. Multiple values per kind are allowed. Enable at least one prize other than redraw.';

  const addEmptyPrize = () => {
    onClearFieldError?.('prizes');
    patch((currentMachine) => {
      let n = currentMachine.prizes.length + 1;
      while (currentMachine.prizes.some((item) => item.id === `p${n}`)) n++;
      return {
        prizes: [...currentMachine.prizes, { id: `p${n}`, kind: 'empty', weight: 1 }],
      };
    });
  };

  const clearMachineDraftsAndErrors = (prefix?: string) => {
    onClearRawNumericDrafts?.(prefix);
    if (!onClearFieldError) return;
    for (const key of Object.keys(fieldErrors)) {
      if (prefix ? key.startsWith(prefix) : isMachineFieldKey(key)) {
        onClearFieldError(key);
      }
    }
  };

  const loadStarterPrizes = () => {
    onClearFieldError?.('prizes');
    clearMachineDraftsAndErrors('prize-');
    patch({ prizes: createStarterPrizes() });
  };

  // 对序列化在 machine_json 内的数值输入框做安全解析：清空或输入非法数字时仅暂存原始文本，
  // 绝不把 NaN 写进 JSON.stringify 变成 null 导致表单崩溃并被强制踢入 JSON 报错模式。
  const handleMachineNumberChange = (
    key: string,
    raw: string,
    commit: (parsed: number) => void
  ) => {
    onClearFieldError?.(key);
    const parsed = parseWholeIntInput(raw);
    if (parsed === null) {
      onRawNumericChange?.(key, raw);
      return;
    }
    onRawNumericChange?.(key, null);
    commit(parsed);
  };

  const renderNumberField = (
    key: string,
    label: string,
    v: number,
    onChange: (n: number) => void,
    min = 0,
    unit?: string,
    hint?: string,
    options?: { safeMachineJSON?: boolean }
  ) => {
    const error = fieldErrors[key];
    const hasRawOverride = options?.safeMachineJSON && key in rawNumericDrafts;
    const displayValue = hasRawOverride
      ? rawNumericDrafts[key]
      : Number.isNaN(v)
        ? ''
        : v;
    const handleInput = (raw: string) => {
      if (options?.safeMachineJSON) {
        handleMachineNumberChange(key, raw, onChange);
        return;
      }
      onClearFieldError?.(key);
      onChange(raw === '' ? Number.NaN : Number(raw));
    };
    return (
      <label key={key} className="rewards-compact-field">
        <span className="rewards-compact-label-row">
          <span className="rewards-compact-label">{label}</span>
          {hint ? <span className="rewards-live-conversion">{hint}</span> : null}
        </span>
        {unit ? (
          <span className={`rewards-unit-field ${error ? 'is-invalid' : ''}`}>
            <Input
              controlSize="sm"
              className="rewards-number-input"
              data-settings-field={key}
              aria-invalid={Boolean(error)}
              type="number"
              step={1}
              min={min}
              value={displayValue}
              onChange={(e) => handleInput(e.target.value)}
            />
            <span className="rewards-unit-badge">{unit}</span>
          </span>
        ) : (
          <Input
            controlSize="sm"
            className="rewards-mono-input"
            data-settings-field={key}
            aria-invalid={Boolean(error)}
            type="number"
            step={1}
            min={min}
            value={displayValue}
            onChange={(e) => handleInput(e.target.value)}
          />
        )}
        {error ? (
          <span role="alert" className="settings-field-error">
            {error}
          </span>
        ) : null}
      </label>
    );
  };

  // JSON 模式下把所有 machine 相关的语义校验错误一并呈现，避免切换到 JSON 后报错无处展示。
  const jsonModeErrors = Object.entries(fieldErrors)
    .filter(([key]) => isMachineFieldKey(key))
    .map(([, msg]) => msg);
  if (!m && jsonModeErrors.length === 0) {
    jsonModeErrors.push(zh ? '格式无效，请检查成长档位与奖池。' : 'Invalid levels or prize pool.');
  }

  return (
    <form
      noValidate
      className="panel rewards-config-panel rewards-v43-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending && canSubmit) save();
      }}
    >
      {/* 56px 固定卡头：标题 + 规则 InfoTip | 当前版本徽章 + 版本历史入口 + 表单/JSON 双模切换 */}
      <div className="rewards-card-header">
        <div className="rewards-card-header-left">
          <h2 className="rewards-card-title">{zh ? '治理与奖励规则' : 'Governance & reward rules'}</h2>
          <InfoTip wide text={governanceTip} label={zh ? '治理规则说明' : 'Governance rules'} />
          <span className="rewards-version-badge" title={zh ? '当前配置版本号' : 'Current version'}>
            v{currentVersion}
          </span>
        </div>
        <div className="rewards-card-header-right">
          {onOpenHistory ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              leadingIcon={<History size={13} aria-hidden="true" />}
              disabled={pending}
              onClick={onOpenHistory}
            >
              {zh ? '版本历史' : 'Version history'}
            </Button>
          ) : null}
          <SegmentedTabs
            size="xs"
            value={effectiveMode}
            ariaLabel={zh ? '奖励配置编辑模式' : 'Reward configuration mode'}
            disabled={pending}
            items={[
              { value: 'form', label: zh ? '表单' : 'Form', disabled: !m },
              { value: 'json', label: 'JSON' },
            ]}
            onValueChange={(next) => setJson(next === 'json')}
          />
        </div>
      </div>

      {/* 409 VERSION_CONFLICT 冲突差异核对横幅：保留本地草稿并展示线上最新基线差异 */}
      {conflict ? (
        <div
          ref={conflictPanelRef}
          className="rewards-conflict-wrap"
          role="alert"
          data-settings-conflict="true"
        >
          <div className="settings-conflict-panel">
            <div className="settings-conflict-head">
              <div>
                <h3 className="settings-conflict-title">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <span>
                    {zh
                      ? `保存冲突：配置已被其他会话更新至 v${conflict.currentVersion}`
                      : `Save conflict: settings were updated to v${conflict.currentVersion} elsewhere`}
                  </span>
                </h3>
                <p className="settings-conflict-desc">
                  {zh
                    ? '您的本地草稿已完整保留且未覆盖线上更改。请核对以下差异后选择「采用最新基线继续编辑」或「重新加载最新配置」。'
                    : 'Your local draft is preserved without overwriting live changes. Review the differences below and either rebase your draft onto the latest version or reload live values.'}
                </p>
              </div>
              <div className="settings-conflict-actions">
                {onReloadLatest ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                    onClick={onReloadLatest}
                  >
                    {zh ? '重新加载最新配置' : 'Reload latest'}
                  </Button>
                ) : null}
                {onRebaseLatest ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={onRebaseLatest}
                  >
                    {zh
                      ? `保留草稿并基于 v${conflict.currentVersion} 重试`
                      : `Keep draft & rebase to v${conflict.currentVersion}`}
                  </Button>
                ) : null}
              </div>
            </div>

            {conflict.diffs.length > 0 ? (
              <div className="settings-conflict-diffs">
                {conflict.diffs.map((diff) => (
                  <div key={diff.field} className="settings-conflict-diff-row">
                    <span className="settings-conflict-diff-field">
                      {formatDonateFieldLabel(diff.field, zh)}
                    </span>
                    <span className="settings-conflict-diff-col">
                      <small>{zh ? `线上最新 (v${conflict.currentVersion})` : `Live (v${conflict.currentVersion})`}</small>
                      <code>{formatDiffDisplayValue(diff.latestValue)}</code>
                    </span>
                    <span className="settings-conflict-diff-col">
                      <small>{zh ? '当前本地草稿' : 'Local draft'}</small>
                      <code>{formatDiffDisplayValue(diff.draftValue)}</code>
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <fieldset className="rewards-config-body" disabled={pending}>
        {/* 第一区块：治理模板与 5 项核心期限参数（严格保持前 5 个 input[type="number"] 顺序） */}
        <section className="rewards-section">
          <div className="rewards-section-head">
            <div className="rewards-section-title-group">
              <h3 className="rewards-section-title">{zh ? '期限与违规治理' : 'Terms & violation limits'}</h3>
              <InfoTip wide text={governanceTip} />
            </div>
            <div className="rewards-template-strip" role="group" aria-label={zh ? '治理模板预设' : 'Governance presets'}>
              <span className="rewards-template-label">{zh ? '填入治理模板' : 'Templates'}</span>
              {templates.map(([cn, en, t]) => {
                const active = matchesTemplate(value, t);
                return (
                  <Button
                    key={en}
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={`rewards-template-btn ${active ? 'is-active' : ''}`}
                    title={
                      zh
                        ? `冷静 ${t.min_stay_days} 天 · 承诺 ${t.commitment_days} 天 · 宽限 ${t.repair_days} 天 · 违规 ${t.violation_days} 天 · 阈值 ${t.exit_limit} 次`
                        : `Qualify ${t.min_stay_days}d · Commit ${t.commitment_days}d · Grace ${t.repair_days}d · TTL ${t.violation_days}d · Limit ${t.exit_limit}`
                    }
                    onClick={() => change((current) => ({ ...current, ...t }))}
                  >
                    {zh ? cn : en}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="rewards-terms-grid">
            {fields.map(([k, cn, en, unitZh, unitEn]) =>
              renderNumberField(
                k,
                zh ? cn : en,
                value[k],
                (n) => change((current) => ({ ...current, [k]: n })),
                k === 'commitment_days' ? value.min_stay_days : 1,
                zh ? unitZh : unitEn
              )
            )}
          </div>
        </section>

        {json || !m ? (
          <section className="rewards-section rewards-json-panel">
            <div className="rewards-json-head">
              <div className="rewards-section-title-group">
                <h3 className="rewards-section-title">{zh ? '奖励配置 JSON' : 'Reward configuration JSON'}</h3>
                <span
                  className="rewards-json-status"
                  data-invalid={!m || jsonModeErrors.length > 0 ? 'true' : 'false'}
                >
                  {m && jsonModeErrors.length === 0
                    ? zh
                      ? '结构有效'
                      : 'Valid JSON'
                    : zh
                      ? '校验未通过'
                      : 'Invalid config'}
                </span>
              </div>
              <span className="rewards-section-hint">
                {zh
                  ? '省略的基础余额、API 次数和抽奖次数默认为 0，至少一项须大于 0。'
                  : 'Omitted base amounts, API calls and draws default to 0. At least one must be positive.'}
              </span>
            </div>
            <textarea
              className="rewards-json-textarea"
              data-settings-field="machine_json"
              aria-label={zh ? '奖励配置 JSON' : 'Reward configuration JSON'}
              aria-invalid={!m || jsonModeErrors.length > 0}
              value={value.machine_json}
              onChange={(e) => {
                clearMachineDraftsAndErrors();
                const nextJson = e.target.value;
                change((current) => ({ ...current, machine_json: nextJson }));
              }}
            />
            {jsonModeErrors.length > 0 ? (
              <div role="alert" className="rewards-json-error" data-json-errors="true">
                {jsonModeErrors.map((msg, idx) => (
                  <div key={idx}>{msg}</div>
                ))}
              </div>
            ) : null}
          </section>
        ) : (
          <>
            {/* 第二区块：单域一次性基础奖励 */}
            <section className="rewards-section">
              <div className="rewards-section-head">
                <div className="rewards-section-title-group">
                  <h3 className="rewards-section-title">{zh ? '单域一次性奖励' : 'One-time reward per domain'}</h3>
                  <InfoTip wide text={baseAwardTip} />
                </div>
              </div>
              <div className="rewards-base-grid">
                {renderNumberField(
                  'base_cents',
                  zh ? '余额（分）' : 'Balance (cents)',
                  m.base_cents,
                  (n) => patch({ base_cents: n }),
                  0,
                  zh ? '分' : '¢',
                  'base_cents' in rawNumericDrafts ? '—' : formatYuanFromCents(m.base_cents),
                  { safeMachineJSON: true }
                )}
                {renderNumberField(
                  'base_api_calls',
                  zh ? 'API 次数' : 'API calls',
                  m.base_api_calls,
                  (n) => patch({ base_api_calls: n }),
                  0,
                  zh ? '次' : 'req',
                  undefined,
                  { safeMachineJSON: true }
                )}
                {renderNumberField(
                  'base_draws',
                  zh ? '抽奖次数' : 'Draws',
                  m.base_draws,
                  (n) => patch({ base_draws: n }),
                  0,
                  zh ? '抽' : '×',
                  undefined,
                  { safeMachineJSON: true }
                )}
              </div>
            </section>

            {/* 第三区块：成长档位阶梯 */}
            <section className="rewards-section">
              <div className="rewards-section-head">
                <div className="rewards-section-title-group">
                  <h3 className="rewards-section-title">{zh ? '成长档位阶梯' : 'Growth tiers'}</h3>
                  <InfoTip wide text={levelsTip} />
                  <span className="rewards-count-pill">
                    {zh ? `${m.levels.length} 档` : `${m.levels.length} tiers`}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  leadingIcon={<Plus size={13} aria-hidden="true" />}
                  onClick={() =>
                    patch((currentMachine) => {
                      const last = currentMachine.levels[currentMachine.levels.length - 1];
                      return {
                        levels: [
                          ...currentMachine.levels,
                          { name: '', days: last.days + 1, factor_bps: last.factor_bps + 1 },
                        ],
                      };
                    })
                  }
                >
                  {zh ? '添加档位' : 'Add level'}
                </Button>
              </div>

              <div className="rewards-levels-table">
                <div className="rewards-level-grid rewards-level-header" aria-hidden="true">
                  <span>{zh ? '档位名称' : 'Level'}</span>
                  <span>{zh ? '成长天数' : 'Growth days'}</span>
                  <span>{zh ? '系数（基点）' : 'Basis points'}</span>
                  <span>{zh ? '预览（分 / 次 / 抽）' : 'Preview (¢ / calls / draws)'}</span>
                  <span className="rewards-col-right">{zh ? '操作' : 'Action'}</span>
                </div>
                {m.levels.map((l, i) => {
                  const edit = (v: Partial<typeof l>) =>
                    patch((currentMachine) => ({
                      levels: currentMachine.levels.map((level, j) =>
                        i === j ? { ...level, ...v } : level
                      ),
                    }));
                  const nameKey = `level-${i}-name`;
                  const daysKey = `level-${i}-days`;
                  const factorKey = `level-${i}-factor_bps`;
                  const nameErr = fieldErrors[nameKey];
                  const daysErr = fieldErrors[daysKey];
                  const factorErr = fieldErrors[factorKey];
                  return (
                    <div key={i} className="rewards-level-grid rewards-level-row">
                      <label className="rewards-inline-cell">
                        <span className="rewards-mobile-label">{zh ? '档位名称' : 'Level'}</span>
                        <Input
                          controlSize="sm"
                          data-settings-field={nameKey}
                          aria-invalid={Boolean(nameErr)}
                          placeholder={zh ? '如 bronze' : 'e.g. bronze'}
                          value={l.name}
                          onChange={(e) => {
                            onClearFieldError?.(nameKey);
                            edit({ name: e.target.value });
                          }}
                        />
                        {nameErr ? (
                          <span role="alert" className="settings-field-error">
                            {nameErr}
                          </span>
                        ) : null}
                      </label>
                      <label className="rewards-inline-cell">
                        <span className="rewards-mobile-label">{zh ? '成长天数' : 'Growth days'}</span>
                        <span className={`rewards-unit-field ${daysErr ? 'is-invalid' : ''}`}>
                          <Input
                            controlSize="sm"
                            className="rewards-number-input"
                            data-settings-field={daysKey}
                            aria-invalid={Boolean(daysErr)}
                            type="number"
                            step={1}
                            min={0}
                            value={daysKey in rawNumericDrafts ? rawNumericDrafts[daysKey] : l.days}
                            onChange={(e) =>
                              handleMachineNumberChange(daysKey, e.target.value, (n) => edit({ days: n }))
                            }
                          />
                          <span className="rewards-unit-badge">{zh ? '天' : 'd'}</span>
                        </span>
                        {daysErr ? (
                          <span role="alert" className="settings-field-error">
                            {daysErr}
                          </span>
                        ) : null}
                      </label>
                      <label className="rewards-inline-cell">
                        <span className="rewards-mobile-label">{zh ? '系数（基点）' : 'Basis points'}</span>
                        {/* 基点输入内嵌实时倍数换算徽章，避免管理员心算 */}
                        <span className={`rewards-unit-field rewards-factor-field ${factorErr ? 'is-invalid' : ''}`}>
                          <Input
                            controlSize="sm"
                            className="rewards-number-input"
                            data-settings-field={factorKey}
                            aria-invalid={Boolean(factorErr)}
                            type="number"
                            step={1}
                            min={1}
                            value={factorKey in rawNumericDrafts ? rawNumericDrafts[factorKey] : l.factor_bps}
                            onChange={(e) =>
                              handleMachineNumberChange(factorKey, e.target.value, (n) => edit({ factor_bps: n }))
                            }
                          />
                          <span
                            className="rewards-unit-badge rewards-multiplier-badge"
                            title={zh ? '实时换算倍率（10000 基点 = 1.00×）' : 'Live multiplier (10,000 bps = 1.00×)'}
                          >
                            {factorKey in rawNumericDrafts ? '—' : formatFactorMultiplier(l.factor_bps)}
                          </span>
                        </span>
                        {factorErr ? (
                          <span role="alert" className="settings-field-error">
                            {factorErr}
                          </span>
                        ) : null}
                      </label>
                      <div className="rewards-preview-cell">
                        <span className="rewards-mobile-label">{zh ? '预览' : 'Preview'}</span>
                        <output className="rewards-preview-pill">{amountPreview(m, l.factor_bps)}</output>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="rewards-delete-btn"
                        disabled={!i}
                        title={zh ? '移除档位' : 'Remove level'}
                        aria-label={zh ? `移除档位 ${l.name || i + 1}` : `Remove level ${l.name || i + 1}`}
                        onClick={() => {
                          clearMachineDraftsAndErrors('level-');
                          patch((currentMachine) => ({
                            levels: currentMachine.levels.filter((_, j) => j !== i),
                          }));
                        }}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </Button>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 第四区块：全站统一奖池（全量 SelectDropdown + Switch，零原生控件） */}
            <section className="rewards-section">
              <div className="rewards-section-head">
                <div className="rewards-section-title-group">
                  <h3 className="rewards-section-title">{zh ? '全站统一奖池' : 'Site-wide prize pool'}</h3>
                  <InfoTip wide text={poolTip} />
                  <span className="rewards-total-weight-pill" data-warn={odds.length === 0 ? 'true' : 'false'}>
                    {zh
                      ? `启用 ${odds.length}/${m.prizes.length} · 总权重 ${totalWeight}`
                      : `${odds.length}/${m.prizes.length} active · weight ${totalWeight}`}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-settings-field={m.prizes.length === 0 ? 'prizes' : undefined}
                  leadingIcon={<Plus size={13} aria-hidden="true" />}
                  onClick={addEmptyPrize}
                >
                  {zh ? '新增奖品' : 'Add prize'}
                </Button>
              </div>

              {m.prizes.length === 0 ? (
                /* 空奖池引导舞台：区块头已有「新增奖品」，此处仅保留一键载入推荐示例动作 */
                <div className="rewards-prize-empty">
                  <span className="rewards-prize-empty-icon" aria-hidden="true">
                    <Gift size={18} strokeWidth={1.7} />
                  </span>
                  <div className="rewards-prize-empty-copy">
                    <p className="rewards-prize-empty-title">
                      {zh ? '尚未配置抽奖奖品' : 'No prizes configured yet'}
                    </p>
                    <p className="rewards-prize-empty-desc">
                      {zh
                        ? '至少启用一个权重大于 0 的奖项后才能保存，可在右上角新增或一键载入推荐示例。'
                        : 'Enable at least one positive-weight prize to save. Add one from the top-right button or load a starter pool.'}
                    </p>
                  </div>
                  <div className="rewards-prize-empty-actions">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      leadingIcon={<Sparkles size={13} aria-hidden="true" />}
                      onClick={loadStarterPrizes}
                    >
                      {zh ? '载入推荐示例奖池' : 'Load starter pool'}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="rewards-pool-table">
                  <div className="rewards-pool-grid rewards-pool-header" aria-hidden="true">
                    <span>{zh ? '奖项类型' : 'Prize type'}</span>
                    <span>{zh ? '面值参数' : 'Value'}</span>
                    <span className="rewards-col-right">{zh ? '权重' : 'Weight'}</span>
                    <span className="rewards-col-right">{zh ? '实时概率' : 'Odds'}</span>
                    <span>{zh ? '状态' : 'Status'}</span>
                    <span className="rewards-col-right">{zh ? '移除' : 'Remove'}</span>
                  </div>
                  {m.prizes.map((p, i) => {
                    const entry = oddsMap.get(p.id);
                    const pct = entry && totalWeight > 0 ? Math.min(100, (entry.weight / totalWeight) * 100) : 0;
                    const enabled = !p.disabled;
                    const weightKey = `prize-${i}-weight`;
                    const weightErr = fieldErrors[weightKey];
                    return (
                      <div
                        key={p.id}
                        className={`rewards-pool-grid rewards-pool-row ${enabled ? '' : 'is-disabled'}`}
                      >
                        <div className="rewards-pool-kind-cell">
                          <span className="rewards-mobile-label">{zh ? '奖项类型' : 'Prize type'}</span>
                          <SelectDropdown
                            size="sm"
                            value={p.kind}
                            options={kindOptions}
                            ariaLabel={zh ? `奖项 ${p.id} 类型` : `Prize ${p.id} type`}
                            disabled={pending}
                            onChange={(nextKind) => {
                              onClearFieldError?.('prizes');
                              clearMachineDraftsAndErrors(`prize-${i}-`);
                              prize(i, (currentPrize) => ({
                                id: currentPrize.id,
                                kind: nextKind as PrizeKind,
                                weight: currentPrize.weight,
                                disabled: currentPrize.disabled,
                              }));
                            }}
                          />
                        </div>

                        <div className="rewards-pool-params">
                          {p.kind === 'plan' ? (
                            <div className="rewards-pool-param-pair">
                              {renderNumberField(
                                `prize-${i}-plan_id`,
                                zh ? '套餐 ID' : 'Plan ID',
                                p.plan_id ?? 0,
                                (n) => prize(i, (currentPrize) => ({ ...currentPrize, plan_id: n })),
                                1,
                                undefined,
                                undefined,
                                { safeMachineJSON: true }
                              )}
                              {renderNumberField(
                                `prize-${i}-plan_days`,
                                zh ? '会员天数' : 'Plan days',
                                p.plan_days ?? 0,
                                (n) =>
                                  prize(i, (currentPrize) => ({ ...currentPrize, plan_days: n })),
                                1,
                                undefined,
                                undefined,
                                { safeMachineJSON: true }
                              )}
                            </div>
                          ) : p.kind === 'balance' ? (
                            <div className="rewards-pool-balance-param">
                              {renderNumberField(
                                `prize-${i}-cents`,
                                zh ? '分' : 'Cents',
                                p.cents ?? 0,
                                (n) => prize(i, (currentPrize) => ({ ...currentPrize, cents: n })),
                                1,
                                undefined,
                                undefined,
                                { safeMachineJSON: true }
                              )}
                              <span className="rewards-live-conversion rewards-pool-yuan-badge">
                                {`prize-${i}-cents` in rawNumericDrafts ? '—' : formatYuanFromCents(p.cents ?? 0)}
                              </span>
                            </div>
                          ) : p.kind === 'api_calls' ? (
                            renderNumberField(
                              `prize-${i}-api_calls`,
                              zh ? '次数' : 'Calls',
                              p.api_calls ?? 0,
                              (n) =>
                                prize(i, (currentPrize) => ({ ...currentPrize, api_calls: n })),
                              1,
                              undefined,
                              undefined,
                              { safeMachineJSON: true }
                            )
                          ) : p.kind === 'growth_boost' ? (
                            renderNumberField(
                              `prize-${i}-days`,
                              zh ? '天数' : 'Days',
                              p.days ?? 0,
                              (n) => prize(i, (currentPrize) => ({ ...currentPrize, days: n })),
                              1,
                              undefined,
                              undefined,
                              { safeMachineJSON: true }
                            )
                          ) : (
                            <span className="rewards-pool-no-param">
                              {p.kind === 'redraw'
                                ? zh
                                  ? '额外返还 1 次抽奖'
                                  : 'Grants 1 extra draw'
                                : zh
                                  ? '无需面值参数'
                                  : 'No value needed'}
                            </span>
                          )}
                        </div>

                        <label className="rewards-pool-weight-cell">
                          <span className="rewards-mobile-label">{zh ? '权重' : 'Weight'}</span>
                          <Input
                            controlSize="sm"
                            className="rewards-mono-input rewards-prize-weight-input"
                            data-settings-field={weightKey}
                            aria-invalid={Boolean(weightErr)}
                            type="number"
                            step={1}
                            min={1}
                            aria-label={zh ? `奖项 ${p.id} 权重` : `Prize ${p.id} weight`}
                            value={weightKey in rawNumericDrafts ? rawNumericDrafts[weightKey] : p.weight}
                            onChange={(e) => {
                              onClearFieldError?.('prizes');
                              handleMachineNumberChange(weightKey, e.target.value, (nextWeight) =>
                                prize(i, (currentPrize) => ({
                                  ...currentPrize,
                                  weight: nextWeight,
                                }))
                              );
                            }}
                          />
                          {weightErr ? (
                            <span role="alert" className="settings-field-error">
                              {weightErr}
                            </span>
                          ) : null}
                        </label>

                        <div className="rewards-prob-cell">
                          <output className="rewards-odds-pill" data-zero={!entry ? 'true' : 'false'}>
                            {entry?.odds ?? '—'}
                          </output>
                          <span className="rewards-prob-track" aria-hidden="true">
                            <span className="rewards-prob-fill" style={{ width: `${pct}%` }} />
                          </span>
                        </div>

                        <div className="rewards-pool-switch-cell">
                          <Switch
                            size="sm"
                            checked={enabled}
                            disabled={pending}
                            data-settings-field={i === 0 ? 'prizes' : undefined}
                            aria-label={zh ? `启用奖项 ${p.id}` : `Enable prize ${p.id}`}
                            onCheckedChange={(checked) => {
                              onClearFieldError?.('prizes');
                              prize(i, (currentPrize) => ({ ...currentPrize, disabled: !checked }));
                            }}
                          />
                          <span className={`rewards-pool-switch-text ${enabled ? 'is-on' : ''}`}>
                            {enabled ? (zh ? '启用' : 'On') : zh ? '停用' : 'Off'}
                          </span>
                        </div>

                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="rewards-delete-btn"
                          title={zh ? '移除奖项' : 'Remove prize'}
                          aria-label={zh ? `移除奖项 ${p.id}` : `Remove prize ${p.id}`}
                          onClick={() => {
                            onClearFieldError?.('prizes');
                            clearMachineDraftsAndErrors('prize-');
                            patch((currentMachine) => ({
                              prizes: currentMachine.prizes.filter((_, j) => i !== j),
                            }));
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              {odds.length === 0 || fieldErrors.prizes ? (
                <div role="alert" className="rewards-validation-bar">
                  <AlertCircle size={15} className="rewards-validation-icon" aria-hidden="true" />
                  <span>
                    {fieldErrors.prizes ||
                      (zh
                        ? '请至少启用一个权重大于 0 的奖项后再保存配置。'
                        : 'Enable at least one prize with positive weight before saving.')}
                  </span>
                </div>
              ) : null}
            </section>
          </>
        )}
      </fieldset>
    </form>
  );
}
