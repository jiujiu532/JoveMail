import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Gift } from 'lucide-react';
import { toast } from 'sonner';
import { PaginationControls } from '../../components/shared';
import { queryKeys } from '../../lib/queryKeys';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { drawDonateReward } from './api';
import { DonatePrizeGuideDialog } from './DonatePrizeGuideDialog';
import { DonateSlotMachine } from './DonateSlotMachine';
import {
  awardText,
  parseMachineJSON,
  prizeName,
  prizeOdds,
  type DonateLedger,
  type DonateMe,
  type Prize,
} from './types';

export function DonationPanel({
  me,
  onLeave,
}: {
  me: DonateMe;
  onLeave: (l: DonateLedger) => void;
}) {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const text = useText();
  const client = useQueryClient();
  const [guide, setGuide] = useState(false);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(8);
  const machine = parseMachineJSON(me.machine_json);
  const account = me.account;
  const prizes = prizeOdds(machine?.prizes ?? [], zh);
  const draw = useMutation({
    mutationFn: () => drawDonateReward(),
    retry: false,
    onError: () =>
      toast.error(
        zh
          ? '抽奖结果待核对，请刷新查看剩余次数和最近结果。'
          : 'Refresh to check your remaining draws and latest result.'
      ),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.donate.me }),
  });
  const pages = Math.max(1, Math.ceil(me.ledgers.length / size));
  const current = Math.min(page, pages);
  const next = machine?.levels.find((l) => l.days > account.growth_days);
  let lastPrize = '';
  if (me.last_draw) {
    try {
      const p: Prize = JSON.parse(me.last_draw.payload_json);
      lastPrize = prizeName(p, zh);
    } catch {
      lastPrize = '';
    }
  }
  return (
    <section className="panel admin-table-panel donate-growth-panel">
      <div className="donate-growth-header">
        <h2>{zh ? '账号捐赠成长' : 'Account donation growth'}</h2>
        <button type="button" className="donate-guide-trigger" onClick={() => setGuide(true)}>
          <Gift size={14} />
          {text.donate.prizeGuide}
        </button>
      </div>
      <p>
        {zh
          ? '仅可捐赠直接注册在顶级域下的两段式域名。请先核对原邮件服务，设置并验证两条 MX。'
          : 'Donate a two-label registrable domain. Check existing mail delivery before setting and verifying both MX records.'}
      </p>
      <p>
        <code>@</code> / <code>*</code> · MX {me.dns.mx.priority} <code>{me.dns.mx.value}</code>
      </p>
      <p>
        {zh
          ? `有效违规 ${me.donate_exit_count}/${me.exit_limit} 次。${me.donate_blocked ? '已暂停新增捐赠。' : ''}抽奖次数永久有效，退出后仍可使用。`
          : `Active violations ${me.donate_exit_count}/${me.exit_limit}. ${me.donate_blocked ? 'New donations paused. ' : ''}Draws never expire, even after withdrawal.`}
      </p>
      {me.violations.map((v) => (
        <p key={v.id}>
          #{v.ledger_id} ·{' '}
          {v.reason === 'exited_mx'
            ? zh
              ? 'MX 逾期退池'
              : 'MX grace period expired'
            : zh
              ? '提前撤回'
              : 'Early withdrawal'}{' '}
          · {zh ? '到期' : 'Expires'} {new Date(v.expires_at).toLocaleString()}
        </p>
      ))}
      {!prizes.length ? (
        <p>
          {zh ? '站长尚未配置有效奖励和奖池。' : 'Rewards and prizes have not been configured.'}
        </p>
      ) : (
        <>
          <p>
            {zh
              ? `每满 24 小时合格供给累计 1 天，多域重叠只计一次。抽奖已加 ${account.bonus_days} 天。${account.growing ? '当前累计中。' : '当前未累计。'}`
              : `One day per 24 hours of eligible supply. Overlap counts once. Bonus ${account.bonus_days} days. ${account.growing ? 'Accruing.' : 'Not accruing.'}`}
          </p>
          <DonateSlotMachine
            stage={account.stage}
            label={`${account.stage} · ×${account.factor_bps / 10000}`}
            growthDays={account.growth_days}
            promoteAfterDays={next?.days}
            prizes={prizes}
            draws={account.draws_available}
            pending={draw.isPending}
            last={draw.data ? { ...draw.data, label: prizeName(draw.data.prize, zh) } : null}
            onDraw={() => draw.mutate()}
            showPrizePool={false}
          />
          {lastPrize && me.last_draw && (
            <p>
              {zh ? '最近抽奖' : 'Latest draw'} #{me.last_draw.draw_id} · {lastPrize} ·{' '}
              {new Date(me.last_draw.created_at).toLocaleString()}
            </p>
          )}
        </>
      )}
      <div className="grid gap-2">
        {me.ledgers.slice((current - 1) * size, current * size).map((l) => (
          <div
            key={l.id}
            className="flex flex-wrap items-center justify-between gap-2 border-t py-2"
            data-donation-ledger={l.id}
          >
            <div>
              <strong>{l.domain}</strong> · #{l.id} ·{' '}
              {l.reward_eligible ? awardText(l, zh) : zh ? '再次捐赠，仅计成长' : 'Growth only'}
              <p>
                {l.paused_at
                  ? (zh ? '已暂停计时，修复截止 ' : 'Paused, repair by ') +
                    new Date(l.repair_until ?? '').toLocaleString()
                  : l.suspended_at
                    ? zh
                      ? '暂停新建，等待复核'
                      : 'New mailboxes paused pending recheck'
                    : l.qualified_at
                      ? l.granted_at || !l.reward_eligible
                        ? zh
                          ? '已满期'
                          : 'Qualified'
                        : zh
                          ? '已满期，待发放'
                          : 'Qualified, pending grant'
                      : (zh ? '预计满期 ' : 'Expected qualification ') +
                        new Date(l.eligible_from).toLocaleString()}
              </p>
            </div>
            <button type="button" className="btn-ghost" onClick={() => onLeave(l)}>
              {text.donate.leavePool}
            </button>
          </div>
        ))}
      </div>
      {pages > 1 && (
        <PaginationControls
          className="donate-growth-pagination"
          page={current}
          totalPages={pages}
          totalItems={me.ledgers.length}
          rowsPerPage={size}
          rowsPerPageOptions={[8, 16, 24]}
          onRowsPerPageChange={(n) => {
            setSize(n);
            setPage(1);
          }}
          onPageChange={setPage}
        />
      )}
      {me.history.length > 0 && (
        <details>
          <summary>{zh ? '最近退池记录' : 'Recent withdrawals'}</summary>
          {me.history.map((l) => (
            <p key={l.id}>
              #{l.id} · {l.domain} ·{' '}
              {l.reward_eligible && l.qualified_at
                ? l.granted_at
                  ? zh
                    ? '已发放'
                    : 'Granted'
                  : zh
                    ? '待发放'
                    : 'Pending grant'
                : zh
                  ? '无待发奖励'
                  : 'No award due'}
            </p>
          ))}
        </details>
      )}
      <DonatePrizeGuideDialog open={guide} machine={machine} onClose={() => setGuide(false)} />
    </section>
  );
}
