import { useState } from 'react';
import { Button, Input } from '../../components/ui';
import { useAppStore } from '../../store';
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
const fields: [keyof Terms, string, string][] = [
  ['min_stay_days', '冷静期（天）', 'Qualification days'],
  ['commitment_days', '最低承诺（天）', 'Commitment days'],
  ['repair_days', '修复宽限（天）', 'Repair days'],
  ['violation_days', '违规有效期（天）', 'Violation days'],
  ['exit_limit', '禁捐阈值（次）', 'Violation limit'],
];
const kinds: [PrizeKind, string, string][] = [
  ['balance', '余额（分）', 'Balance (cents)'],
  ['api_calls', 'API 次数', 'API calls'],
  ['plan', '会员时长', 'Membership'],
  ['growth_boost', '成长天数', 'Growth days'],
  ['redraw', '再抽一次', 'Draw again'],
  ['empty', '谢谢参与', 'No prize'],
];

function amountPreview(m: Machine, bps: number) {
  const [c, a, d, k] = [m.base_cents, m.base_api_calls, m.base_draws, bps];
  if (![c, a, d, k].every((v) => Number.isSafeInteger(v) && v >= 0)) return '—';
  const scale = (v: number, extra = 0) => (BigInt(v) * BigInt(k) + BigInt(extra)) / 10000n;
  return [scale(c, 5000), scale(a), scale(d)].join(' / ');
}

export function DonationSettingsForm({
  value,
  change,
  save,
  reset,
  pending,
  dirty,
}: {
  value: DonateRewardSettings;
  change: (v: DonateRewardSettings) => void;
  save: () => void;
  reset: () => void;
  pending: boolean;
  dirty: boolean;
}) {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const [json, setJson] = useState(false);
  const m = parseMachineJSON(value.machine_json);
  const patch = (changes: Partial<Machine>) =>
    change({ ...value, machine_json: JSON.stringify({ ...m, ...changes }) });
  const prize = (index: number, next: Prize) =>
    patch({ prizes: m?.prizes.map((p, i) => (i === index ? next : p)) });
  const odds = prizeOdds(m?.prizes ?? [], zh);
  const num = (label: string, v: number, onChange: (n: number) => void, min = 0) => (
    <label key={label} className="grid gap-1 text-sm">
      {label}
      <Input
        type="number"
        step={1}
        min={min}
        required
        value={v}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
  return (
    <form
      className="panel rewards-config-panel grid gap-4 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (m && dirty && !pending) save();
      }}
    >
      <fieldset className="grid gap-4" disabled={pending}>
        <div className="flex flex-wrap items-center gap-2">
          <strong>{zh ? '填入治理模板' : 'Fill governance template'}</strong>
          {templates.map(([cn, en, t]) => (
            <Button
              key={en}
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => change({ ...value, ...t })}
            >
              {zh ? cn : en}
            </Button>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {fields.map(([k, cn, en]) =>
            num(
              zh ? cn : en,
              value[k],
              (n) => change({ ...value, [k]: n }),
              k === 'commitment_days' ? value.min_stay_days : 1
            )
          )}
        </div>
        <p>
          {zh
            ? '冷静期与最低承诺期同时起算，确认持续异常时一同暂停。已入池域名沿用原约定，禁捐阈值按当前设置判断。'
            : 'Qualification and commitment start together and pause on confirmed failure. Existing donations retain their terms. The current violation threshold applies.'}
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>{zh ? '单域一次性奖励' : 'One-time reward per domain'}</strong>
          <Button type="button" variant="secondary" onClick={() => setJson(!json)}>
            {json ? (zh ? '表单' : 'Form') : 'JSON'}
          </Button>
        </div>
        {json || !m ? (
          <label>
            {zh ? '奖励配置 JSON' : 'Reward configuration JSON'}
            <span className="block text-sm">
              {zh
                ? '省略的基础余额、API 次数和抽奖次数默认为 0，至少一项须大于 0。'
                : 'Omitted base amounts, API calls and draws default to 0. At least one must be positive.'}
            </span>
            <textarea
              className="rewards-json-textarea"
              value={value.machine_json}
              onChange={(e) => change({ ...value, machine_json: e.target.value })}
            />
            {!m && (
              <span role="alert">
                {zh ? '格式无效，请检查成长档位与奖池。' : 'Invalid levels or prize pool.'}
              </span>
            )}
          </label>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              {num(zh ? '余额（分）' : 'Balance (cents)', m.base_cents, (n) =>
                patch({ base_cents: n })
              )}
              {num(zh ? 'API 次数' : 'API calls', m.base_api_calls, (n) =>
                patch({ base_api_calls: n })
              )}
              {num(zh ? '抽奖次数' : 'Draws', m.base_draws, (n) => patch({ base_draws: n }))}
            </div>
            <p>
              {zh
                ? '等级从第 0 天开始，天数和系数逐档递增。10000 基点代表 1 倍。预览依次显示分、API 次数和抽数。'
                : 'Start at day 0. Days and multipliers must increase. 10,000 basis points means 1×. Preview shows cents, calls and draws.'}
            </p>
            {m.levels.map((l, i) => {
              const edit = (v: Partial<typeof l>) =>
                patch({
                  levels: m.levels.map((level, j) => (i === j ? { ...level, ...v } : level)),
                });
              return (
                <div key={i} className="grid items-end gap-2 sm:grid-cols-5">
                  <label>
                    {zh ? '档位名称' : 'Level'}
                    <Input
                      required
                      value={l.name}
                      onChange={(e) => edit({ name: e.target.value })}
                    />
                  </label>
                  {num(zh ? '成长天数' : 'Growth days', l.days, (n) => edit({ days: n }))}
                  {num(
                    zh ? '系数（基点）' : 'Basis points',
                    l.factor_bps,
                    (n) => edit({ factor_bps: n }),
                    1
                  )}
                  <output>{amountPreview(m, l.factor_bps)}</output>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={!i}
                    onClick={() => patch({ levels: m.levels.filter((_, j) => j !== i) })}
                  >
                    {zh ? '移除档位' : 'Remove level'}
                  </Button>
                </div>
              );
            })}
            <div>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  const last = m.levels[m.levels.length - 1];
                  patch({
                    levels: [
                      ...m.levels,
                      { name: '', days: last.days + 1, factor_bps: last.factor_bps + 1 },
                    ],
                  });
                }}
              >
                {zh ? '添加档位' : 'Add level'}
              </Button>
            </div>
            <strong>{zh ? '全站统一奖池' : 'Site-wide prize pool'}</strong>
            <p>
              {zh
                ? '抽奖时使用当前配置。可添加同类不同面值，至少启用一个非再抽奖项。'
                : 'All draws use the current configuration. Multiple values per kind are allowed. Enable at least one prize other than redraw.'}
            </p>
            {m.prizes.map((p, i) => (
              <div key={p.id} className="flex flex-wrap items-end gap-3 border-t py-2">
                <label className="grid gap-1">
                  {zh ? '奖项' : 'Prize'}
                  <select
                    value={p.kind}
                    onChange={(e) =>
                      prize(i, {
                        id: p.id,
                        kind: e.target.value as PrizeKind,
                        weight: p.weight,
                        disabled: p.disabled,
                      })
                    }
                  >
                    {kinds.map(([v, cn, en]) => (
                      <option key={v} value={v}>
                        {zh ? cn : en}
                      </option>
                    ))}
                  </select>
                </label>
                {p.kind === 'plan' && (
                  <>
                    {num(
                      zh ? '套餐 ID' : 'Plan ID',
                      p.plan_id ?? 0,
                      (n) => prize(i, { ...p, plan_id: n }),
                      1
                    )}
                    {num(
                      zh ? '会员天数' : 'Plan days',
                      p.plan_days ?? 0,
                      (n) => prize(i, { ...p, plan_days: n }),
                      1
                    )}
                  </>
                )}
                {p.kind === 'balance' &&
                  num(zh ? '分' : 'Cents', p.cents ?? 0, (n) => prize(i, { ...p, cents: n }), 1)}
                {p.kind === 'api_calls' &&
                  num(
                    zh ? '次数' : 'Calls',
                    p.api_calls ?? 0,
                    (n) => prize(i, { ...p, api_calls: n }),
                    1
                  )}
                {p.kind === 'growth_boost' &&
                  num(zh ? '天数' : 'Days', p.days ?? 0, (n) => prize(i, { ...p, days: n }), 1)}
                {num(zh ? '权重' : 'Weight', p.weight, (n) => prize(i, { ...p, weight: n }), 1)}
                <output>{odds.find((o) => o.id === p.id)?.odds ?? '—'}</output>
                <label>
                  <input
                    type="checkbox"
                    checked={!p.disabled}
                    onChange={(e) => prize(i, { ...p, disabled: !e.target.checked })}
                  />
                  {zh ? '启用' : 'Enabled'}
                </label>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => patch({ prizes: m.prizes.filter((_, j) => i !== j) })}
                >
                  {zh ? '移除奖项' : 'Remove prize'}
                </Button>
              </div>
            ))}
            <div>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  let n = m.prizes.length + 1;
                  while (m.prizes.some((p) => p.id === `p${n}`)) n++;
                  patch({ prizes: [...m.prizes, { id: `p${n}`, kind: 'empty', weight: 1 }] });
                }}
              >
                {zh ? '新增奖品' : 'Add prize'}
              </Button>
            </div>
          </>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={!dirty || !m || !odds.length}>
            {zh ? '保存奖励配置' : 'Save reward settings'}
          </Button>
          <Button type="button" variant="secondary" onClick={reset}>
            {zh ? '放弃草稿并重新读取' : 'Discard draft and reload'}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
