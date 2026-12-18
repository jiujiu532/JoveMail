import { Input, Switch } from '../../../components/ui';
import { useAppStore } from '../../../store';
import { money, parseCents } from '../../billing/contracts';
import { useWallet } from '../../billing/queries';
import type { APIKey } from '../types';
import { keyPolicy, type Draft } from '../keyPolicy';

export function KeyPolicyFields({ draft, change, item }: {
  draft: Draft;
  change: (next: Draft) => void;
  item?: APIKey;
}) {
  const en = useAppStore(s => s.language) === 'en-US';
  const wallet = useWallet(1, draft.auto);
  const pack = wallet.isSuccess ? wallet.data : null;
  const update = (patch: Partial<Draft>) => change({ ...draft, ...patch });
  const policy = keyPolicy(draft);
  const low = policy && pack && (
    policy.exchange_daily_cents - (item?.exchange_used_today_cents ?? 0) < pack.api_pack_cents ||
    policy.exchange_monthly_cents - (item?.exchange_used_month_cents ?? 0) < pack.api_pack_cents
  );
  const toggle = (label: string, checked: boolean, onChange: (checked: boolean) => void, disabled = false) => (
    <div className="flex items-center justify-between gap-2 text-sm">
      <span>{label}</span>
      <Switch size="sm" checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
    </div>
  );
  return (
    <div className="grid min-w-0 gap-3 border-t border-[var(--border)] pt-3">
      <p className="text-xs leading-5 text-[var(--muted)]">{en
        ? 'Keys share the account’s daily and monthly plan quotas. When either runs out, only authorized keys can spend shared calls, then exchange wallet funds.'
        : '同账号密钥共用套餐日、月额度。任一用尽后，获授权的密钥先用共享次数，用完再按授权自动兑换。'}</p>
      {toggle(en ? 'Use shared API calls' : '允许使用账号 API 次数余额', draft.wallet,
        wallet => update({ wallet, auto: wallet && draft.auto }))}
      {toggle(en ? 'Auto-exchange wallet funds' : '允许用余额自动兑换次数', draft.auto,
        auto => update({ auto }), !draft.wallet)}
      {draft.auto && (
        <>
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            {(['daily', 'monthly'] as const).map(period => {
              const used = period === 'daily' ? item?.exchange_used_today_cents : item?.exchange_used_month_cents;
              const label = period === 'daily' ? (en ? 'Daily budget (CNY)' : '日兑换预算（元）') : (en ? 'Monthly budget (CNY)' : '月兑换预算（元）');
              return (
                <label className="api-key-field min-w-0" key={period}>
                  <span>{label}</span>
                  <Input inputMode="decimal" aria-label={label} value={draft[period]} required
                    aria-invalid={!(parseCents(draft[period]) ?? 0)} onChange={e => update({ [period]: e.target.value })} />
                  {used != null && <small>{en ? 'Spent ' : '已用 '}{money(used)}</small>}
                </label>
              );
            })}
          </div>
          {!policy && <p role="alert" className="field-error">{en ? 'Both budgets must be positive, with at most two decimal places.' : '日、月预算都须大于零，最多两位小数。'}</p>}
          <div className="grid gap-1 text-xs leading-5 text-[var(--muted)]" role="status">
            {wallet.isError ? <ButtonRetry retry={() => void wallet.refetch()} en={en} /> : !pack ? (en ? 'Loading rate…' : '正在读取兑换比例…')
              : pack.api_pack_cents === 0 ? (en ? 'Exchange is currently off. This permission will apply if enabled.' : '本站暂未开放兑换，开放后此授权生效。')
              : <>
                <span>{en ? 'Per exchange ' : '每次按站点现价兑换 '}{money(pack.api_pack_cents)} → {pack.api_pack_calls} {en ? 'calls' : '次'}</span>
                {low && <span className="text-[var(--bad)]">{en ? 'Remaining budget cannot cover one pack.' : '剩余预算不足以兑换一包。'}</span>}
              </>}
            <span>{en ? 'Budgets limit exchanges by this key only. Other authorized keys can also use the credited calls.' : '预算只限制本密钥触发的兑换。其他获授权密钥也能使用兑换所得次数。'}</span>
          </div>
        </>
      )}
      {item?.batch_task_id != null ? (
        <p className="text-xs text-[var(--muted)]">{en ? `Read-only access to task #${item.batch_task_id}. No mailbox purchases.` : `仅可查询任务 #${item.batch_task_id} 的结果，不能购箱。`}</p>
      ) : (
        <>
          {toggle(en ? 'Spend wallet funds on mailboxes' : '允许余额购箱', draft.mailbox, mailbox => update({ mailbox }))}
          <p className="text-xs leading-5 text-[var(--muted)]">{en ? 'Mailbox spending is separate from exchange budgets and requires prior consent to the purchase terms.' : '购箱扣款须单独确认购买协议，不受兑换预算限制。'}</p>
        </>
      )}
    </div>
  );
}

function ButtonRetry({ retry, en }: { retry: () => void; en: boolean }) {
  return <button type="button" className="btn-ghost" onClick={retry}>{en ? 'Could not load rate. Retry' : '未能读取兑换比例，点击重试'}</button>;
}
