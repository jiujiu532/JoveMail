import type { SettingsConflictDiff } from '../../hooks';
import {
  parseMachineJSON,
  type DonateRewardSettings,
  type Machine,
  type Prize,
  type Terms,
} from './types';

type NormalizedMachine = {
  base_cents: number;
  base_api_calls: number;
  base_draws: number;
  levels: Array<{ name: string; days: number; factor_bps: number }>;
  prizes: Array<{
    id: string;
    kind: Prize['kind'];
    weight: number;
    disabled: boolean;
    cents: number | null;
    api_calls: number | null;
    days: number | null;
    plan_id: number | null;
    plan_days: number | null;
  }>;
};

function normalizeMachine(parsed: Machine): NormalizedMachine {
  return {
    base_cents: parsed.base_cents,
    base_api_calls: parsed.base_api_calls,
    base_draws: parsed.base_draws,
    levels: parsed.levels.map((level) => ({
      name: level.name,
      days: level.days,
      factor_bps: level.factor_bps,
    })),
    prizes: parsed.prizes.map((p) => ({
      id: p.id,
      kind: p.kind,
      weight: p.weight,
      disabled: Boolean(p.disabled),
      cents: p.cents ?? null,
      api_calls: p.api_calls ?? null,
      days: p.days ?? null,
      plan_id: p.plan_id ?? null,
      plan_days: p.plan_days ?? null,
    })),
  };
}

/** 规范化奖励配置载荷（忽略 version/revision/updated_at，并对 machine_json 做结构化归一化），用于精确净变更判定。 */
export function normalizeDonateRewardSettings(value: DonateRewardSettings) {
  const parsed = parseMachineJSON(value.machine_json);
  return {
    min_stay_days: value.min_stay_days,
    commitment_days: value.commitment_days,
    repair_days: value.repair_days,
    violation_days: value.violation_days,
    exit_limit: value.exit_limit,
    machine: parsed ? normalizeMachine(parsed) : value.machine_json,
  };
}

/** 整页校验奖励配置并返回按页面先后顺序排列的字段错误映射（用于首个错误定位聚焦）。 */
export function validateDonateRewardSettings(
  value: DonateRewardSettings,
  zh: boolean,
  rawNumericDrafts: Record<string, string> = {}
): Record<string, string> {
  const errors: Record<string, string> = {};
  const positiveInt = (n: number) => Number.isSafeInteger(n) && n >= 1;

  if (!positiveInt(value.min_stay_days)) {
    errors.min_stay_days = zh ? '冷静期须为大于等于 1 的整数天' : 'Qualification must be at least 1 day';
  }
  if (!positiveInt(value.commitment_days)) {
    errors.commitment_days = zh ? '最低承诺须为大于等于 1 的整数天' : 'Commitment must be at least 1 day';
  } else if (positiveInt(value.min_stay_days) && value.commitment_days < value.min_stay_days) {
    errors.commitment_days = zh
      ? '最低承诺天数不能小于冷静期天数'
      : 'Commitment days cannot be less than qualification days';
  }
  if (!positiveInt(value.repair_days)) {
    errors.repair_days = zh ? '修复宽限须为大于等于 1 的整数天' : 'Repair grace must be at least 1 day';
  }
  if (!positiveInt(value.violation_days)) {
    errors.violation_days = zh ? '违规有效期须为大于等于 1 的整数天' : 'Violation TTL must be at least 1 day';
  }
  if (!positiveInt(value.exit_limit)) {
    errors.exit_limit = zh ? '禁捐阈值须为大于等于 1 的整数次' : 'Exit limit must be at least 1';
  }

  const m = parseMachineJSON(value.machine_json);
  if (!m) {
    errors.machine_json = zh ? '格式无效，请检查成长档位与奖池 JSON 结构。' : 'Invalid levels or prize pool JSON.';
    return errors;
  }

  for (const key of ['base_cents', 'base_api_calls', 'base_draws']) {
    if (key in rawNumericDrafts) {
      errors[key] = zh ? '请输入大于等于 0 的有效整数' : 'Enter a valid whole number (0 or greater)';
    }
  }

  if (
    !errors.base_cents &&
    !errors.base_api_calls &&
    !errors.base_draws &&
    m.base_cents + m.base_api_calls + m.base_draws <= 0
  ) {
    errors.base_cents = zh
      ? '基础余额、API 次数与抽奖次数至少一项须大于 0'
      : 'At least one base reward must be greater than 0';
  }

  m.levels.forEach((level, idx) => {
    const daysKey = `level-${idx}-days`;
    const factorKey = `level-${idx}-factor_bps`;
    if (!level.name.trim()) {
      errors[`level-${idx}-name`] = zh ? '档位名称不能为空' : 'Level name is required';
    }
    if (daysKey in rawNumericDrafts) {
      errors[daysKey] = zh ? '请输入有效的整数天数' : 'Enter a valid whole number of days';
    } else if (idx === 0 && level.days !== 0) {
      errors[daysKey] = zh ? '首档成长天数必须为 0' : 'First level must start at day 0';
    } else if (idx > 0 && level.days <= m.levels[idx - 1].days) {
      errors[daysKey] = zh ? '成长天数须逐档递增' : 'Growth days must increase per tier';
    }
    if (factorKey in rawNumericDrafts) {
      errors[factorKey] = zh ? '请输入有效的正整数基点' : 'Enter a valid positive integer in bps';
    } else if (!Number.isSafeInteger(level.factor_bps) || level.factor_bps <= 0) {
      errors[factorKey] = zh ? '系数须为正整数基点' : 'Multiplier must be positive';
    } else if (idx > 0 && level.factor_bps <= m.levels[idx - 1].factor_bps) {
      errors[factorKey] = zh ? '系数须逐档递增' : 'Multiplier must increase per tier';
    }
  });

  const enabledNonRedraw = m.prizes.filter(
    (p) => !p.disabled && p.weight > 0 && p.kind !== 'redraw'
  );
  if (enabledNonRedraw.length === 0) {
    errors.prizes = zh
      ? '请至少启用一个权重大于 0 的非再抽奖项后再保存配置。'
      : 'Enable at least one positive-weight non-redraw prize before saving.';
  }

  m.prizes.forEach((p, idx) => {
    const weightKey = `prize-${idx}-weight`;
    if (weightKey in rawNumericDrafts || !Number.isSafeInteger(p.weight) || p.weight < 1) {
      errors[weightKey] = zh ? '奖项权重须为正整数' : 'Weight must be a positive integer';
    }
    if (p.kind === 'balance') {
      const k = `prize-${idx}-cents`;
      if (k in rawNumericDrafts || !Number.isSafeInteger(p.cents) || (p.cents ?? 0) < 1) {
        errors[k] = zh ? '余额面值须大于 0 分' : 'Balance cents must be positive';
      }
    }
    if (p.kind === 'api_calls') {
      const k = `prize-${idx}-api_calls`;
      if (k in rawNumericDrafts || !Number.isSafeInteger(p.api_calls) || (p.api_calls ?? 0) < 1) {
        errors[k] = zh ? 'API 次数须大于 0' : 'API calls must be positive';
      }
    }
    if (p.kind === 'growth_boost') {
      const k = `prize-${idx}-days`;
      if (k in rawNumericDrafts || !Number.isSafeInteger(p.days) || (p.days ?? 0) < 1) {
        errors[k] = zh ? '成长天数须大于 0' : 'Growth days must be positive';
      }
    }
    if (p.kind === 'plan') {
      const idKey = `prize-${idx}-plan_id`;
      const daysKey = `prize-${idx}-plan_days`;
      if (idKey in rawNumericDrafts || !Number.isSafeInteger(p.plan_id) || (p.plan_id ?? 0) < 1) {
        errors[idKey] = zh ? '请输入有效套餐 ID' : 'Valid plan ID required';
      }
      if (daysKey in rawNumericDrafts || !Number.isSafeInteger(p.plan_days) || (p.plan_days ?? 0) < 1) {
        errors[daysKey] = zh ? '会员天数须大于 0' : 'Plan days must be positive';
      }
    }
  });

  return errors;
}

/** 映射后端历史差异 / 冲突差异的字段名到人类可读标签。 */
export function formatDonateFieldLabel(field: string, zh: boolean): string {
  const labels: Record<string, [string, string]> = {
    min_stay_days: ['冷静期（天）', 'Qualification (days)'],
    commitment_days: ['最低承诺（天）', 'Commitment (days)'],
    repair_days: ['修复宽限（天）', 'Repair grace (days)'],
    violation_days: ['违规有效期（天）', 'Violation TTL (days)'],
    exit_limit: ['禁捐阈值（次）', 'Exit limit'],
    'machine.base_cents': ['基础余额（分）', 'Base balance (cents)'],
    'machine.base_api_calls': ['基础 API 次数', 'Base API calls'],
    'machine.base_draws': ['基础抽奖次数', 'Base draws'],
    'machine.levels': ['成长档位阶梯', 'Growth tiers'],
    'machine.prizes': ['全站统一奖池', 'Prize pool'],
    machine_json: ['奖励配置 JSON', 'Reward machine JSON'],
  };
  const found = labels[field];
  return found ? (zh ? found[0] : found[1]) : field;
}

function summarizeLevels(levels: NormalizedMachine['levels'], zh: boolean): string {
  const unit = zh ? '天' : 'd';
  const items = levels.map(
    (level) => `${level.name || '?'}(${level.days}${unit}/${(level.factor_bps / 10000).toFixed(2)}×)`
  );
  return zh ? `${levels.length} 档：${items.join('，')}` : `${levels.length} tiers: ${items.join(', ')}`;
}

function summarizePrizeValue(p: NormalizedMachine['prizes'][number], zh: boolean): string {
  switch (p.kind) {
    case 'balance':
      return `¥${((p.cents ?? 0) / 100).toFixed(2)}`;
    case 'api_calls':
      return zh ? `API ${p.api_calls ?? 0}次` : `API ${p.api_calls ?? 0}`;
    case 'plan':
      return zh ? `套餐#${p.plan_id ?? 0}/${p.plan_days ?? 0}天` : `plan#${p.plan_id ?? 0}/${p.plan_days ?? 0}d`;
    case 'growth_boost':
      return zh ? `成长+${p.days ?? 0}天` : `growth+${p.days ?? 0}d`;
    case 'redraw':
      return zh ? '再抽一次' : 'redraw';
    case 'empty':
      return zh ? '谢谢参与' : 'empty';
  }
}

function summarizePrizes(prizes: NormalizedMachine['prizes'], zh: boolean): string {
  const items = prizes.map((p) => {
    const val = summarizePrizeValue(p, zh);
    const state = p.disabled ? (zh ? '停用' : 'off') : zh ? '启用' : 'on';
    const w = zh ? `权重${p.weight}` : `w=${p.weight}`;
    return `${p.id}:${val}(${w},${state})`;
  });
  return zh ? `${prizes.length} 项：${items.join('；')}` : `${prizes.length} prizes: ${items.join('; ')}`;
}

/** 构造 409 VERSION_CONFLICT 核对差异列表（基于规范化结构比较，支持双语与具体值摘要）。 */
export function computeDonateConflictDiffs(
  latest: DonateRewardSettings,
  draft: DonateRewardSettings,
  zh = true
): SettingsConflictDiff[] {
  const diffs: SettingsConflictDiff[] = [];
  const compareScalar = (key: keyof Terms) => {
    if (latest[key] !== draft[key]) {
      diffs.push({ field: key, latestValue: latest[key], draftValue: draft[key] });
    }
  };
  compareScalar('min_stay_days');
  compareScalar('commitment_days');
  compareScalar('repair_days');
  compareScalar('violation_days');
  compareScalar('exit_limit');

  const latestRaw = parseMachineJSON(latest.machine_json);
  const draftRaw = parseMachineJSON(draft.machine_json);
  if (latestRaw && draftRaw) {
    const latestM = normalizeMachine(latestRaw);
    const draftM = normalizeMachine(draftRaw);
    if (latestM.base_cents !== draftM.base_cents) {
      diffs.push({
        field: 'machine.base_cents',
        latestValue: latestM.base_cents,
        draftValue: draftM.base_cents,
      });
    }
    if (latestM.base_api_calls !== draftM.base_api_calls) {
      diffs.push({
        field: 'machine.base_api_calls',
        latestValue: latestM.base_api_calls,
        draftValue: draftM.base_api_calls,
      });
    }
    if (latestM.base_draws !== draftM.base_draws) {
      diffs.push({
        field: 'machine.base_draws',
        latestValue: latestM.base_draws,
        draftValue: draftM.base_draws,
      });
    }
    if (JSON.stringify(latestM.levels) !== JSON.stringify(draftM.levels)) {
      diffs.push({
        field: 'machine.levels',
        latestValue: summarizeLevels(latestM.levels, zh),
        draftValue: summarizeLevels(draftM.levels, zh),
      });
    }
    if (JSON.stringify(latestM.prizes) !== JSON.stringify(draftM.prizes)) {
      diffs.push({
        field: 'machine.prizes',
        latestValue: summarizePrizes(latestM.prizes, zh),
        draftValue: summarizePrizes(draftM.prizes, zh),
      });
    }
  } else if (latest.machine_json !== draft.machine_json) {
    diffs.push({
      field: 'machine_json',
      latestValue: latest.machine_json,
      draftValue: draft.machine_json,
    });
  }
  return diffs;
}
