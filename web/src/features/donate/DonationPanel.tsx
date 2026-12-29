import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, ChevronDown, Copy, Gift, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { InfoTip, PaginationControls } from '../../components/shared';
import { Button } from '../../components/ui';
import { copy } from '../../lib/clipboard';
import { queryKeys } from '../../lib/queryKeys';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { requestId } from '../billing/contracts';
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

function ledgerStatusBadge(l: DonateLedger, zh: boolean) {
  if (l.paused_at) {
    return (
      <span className="status-pill status-warn">{zh ? '暂停修复' : 'Paused'}</span>
    );
  }
  if (l.suspended_at) {
    return (
      <span className="status-pill status-warn">{zh ? '暂停新建' : 'New paused'}</span>
    );
  }
  if (l.qualified_at) {
    if (l.granted_at || !l.reward_eligible) {
      return <span className="status-pill status-ok">{zh ? '已满期' : 'Qualified'}</span>;
    }
    return <span className="status-pill status-ok">{zh ? '待发放' : 'Pending grant'}</span>;
  }
  return <span className="status-pill">{zh ? '累计中' : 'Accruing'}</span>;
}

function ledgerDetailText(l: DonateLedger, zh: boolean) {
  if (l.paused_at) {
    return (
      (zh ? '已暂停计时，修复截止 ' : 'Paused, repair by ') +
      new Date(l.repair_until ?? '').toLocaleString()
    );
  }
  if (l.suspended_at) {
    return zh ? '暂停新建，等待复核' : 'New mailboxes paused pending recheck';
  }
  if (l.qualified_at) {
    return l.granted_at || !l.reward_eligible
      ? zh
        ? '已达标并计入成长'
        : 'Qualified and contributing growth'
      : zh
        ? '已满期，等待自动发放奖励'
        : 'Qualified, awaiting reward grant';
  }
  return (
    (zh ? '预计满期 ' : 'Expected qualification ') + new Date(l.eligible_from).toLocaleString()
  );
}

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
  const [copiedMx, setCopiedMx] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyBodyId = useId();
  const machine = parseMachineJSON(me.machine_json);
  const account = me.account;
  const prizes = prizeOdds(machine?.prizes ?? [], zh);
  const pendingDrawRequestIdRef = useRef<string | null>(null);
  const pendingDrawLastIdRef = useRef<number>(me.last_draw?.draw_id ?? 0);

  const draw = useMutation({
    mutationFn: (reqId: string) => drawDonateReward(reqId),
    retry: false,
    onSuccess: (data) => {
      pendingDrawRequestIdRef.current = null;
      pendingDrawLastIdRef.current = Math.max(pendingDrawLastIdRef.current, data.draw_id ?? 0);
    },
    onError: () =>
      toast.error(
        zh
          ? '抽奖结果待核对，请刷新查看剩余次数和最近结果。'
          : 'Refresh to check your remaining draws and latest result.'
      ),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.donate.me }),
  });

  // 仅在非请求飞行态且服务端确认更新的 draw_id 严格推进时重置暂存 request_id，避免迟到的 donate.me 刷新误清下一轮幂等键。
  useEffect(() => {
    const latestDrawId = me.last_draw?.draw_id ?? 0;
    if (!draw.isPending && latestDrawId > pendingDrawLastIdRef.current) {
      pendingDrawRequestIdRef.current = null;
      pendingDrawLastIdRef.current = latestDrawId;
    }
  }, [draw.isPending, me.last_draw?.draw_id]);

  const handleDraw = () => {
    if (draw.isPending) return;
    const reqId = pendingDrawRequestIdRef.current ?? requestId();
    pendingDrawRequestIdRef.current = reqId;
    pendingDrawLastIdRef.current = Math.max(pendingDrawLastIdRef.current, me.last_draw?.draw_id ?? 0);
    draw.mutate(reqId);
  };
  const pages = Math.max(1, Math.ceil(me.ledgers.length / size));
  const current = Math.min(page, pages);
  const next = machine?.levels.find((l) => l.days > account.growth_days);
  const daysToNext = next ? Math.max(0, next.days - account.growth_days) : null;

  let lastPrize = '';
  if (me.last_draw) {
    try {
      const p: Prize = JSON.parse(me.last_draw.payload_json);
      lastPrize = prizeName(p, zh);
    } catch {
      lastPrize = '';
    }
  }

  const rulesTip = zh
    ? '仅可捐赠直接注册在顶级域下的两段式域名；请先核对原邮件服务并配置 @ 与 * 两条 MX 记录。每满 24 小时合格供给累计 1 天（多域重叠只计一次）。抽奖次数永久有效，退出后仍可使用。'
    : 'Donate a two-label registrable domain after verifying @ and * MX records. One growth day is earned per 24h of eligible supply (overlapping domains count once). Draws never expire, even after withdrawal.';

  const handleCopyMx = async () => {
    const ok = await copy(me.dns.mx.value);
    if (!ok) return;
    setCopiedMx(true);
    window.setTimeout(() => setCopiedMx(false), 1600);
  };

  return (
    <section className="panel admin-table-panel donate-growth-panel">
      {/* 顶栏：标题 + 规则 InfoTip | 统一奖池说明按钮 */}
      <div className="donate-growth-header">
        <div className="donate-growth-header-main">
          <h2>{zh ? '账号捐赠成长' : 'Account donation growth'}</h2>
          <InfoTip wide text={rulesTip} label={zh ? '捐域成长规则说明' : 'Donation growth rules'} />
        </div>
        <div className="donate-growth-header-right">
          <button type="button" className="donate-guide-trigger" onClick={() => setGuide(true)}>
            <Gift size={14} aria-hidden="true" />
            {text.donate.prizeGuide}
          </button>
        </div>
      </div>

      {/* 4 格紧凑成长与违规摘要带 */}
      <div className="donate-summary-grid">
        <div className="donate-stat-card">
          <span className="donate-stat-label">{zh ? '当前等级与系数' : 'Level & multiplier'}</span>
          <div className="donate-stat-value-row">
            <strong className="donate-stat-value">{account.stage}</strong>
            <span className="donate-stat-factor">×{account.factor_bps / 10000}</span>
          </div>
          <span className="donate-stat-sub">
            {daysToNext != null
              ? zh
                ? `距 ${next?.name} 还差 ${daysToNext} 天`
                : `${daysToNext}d to ${next?.name}`
              : zh
                ? '已达最高系数档位'
                : 'Max multiplier tier'}
          </span>
        </div>

        <div className="donate-stat-card">
          <span className="donate-stat-label">{zh ? '累计合格天数' : 'Eligible days'}</span>
          <div className="donate-stat-value-row">
            <strong className="donate-stat-value">
              {account.growth_days}
              <span className="donate-stat-unit">{zh ? ' 天' : ' d'}</span>
            </strong>
            <span className={`status-pill ${account.growing ? 'status-ok' : ''}`}>
              {account.growing ? (zh ? '累计中' : 'Accruing') : zh ? '未累计' : 'Idle'}
            </span>
          </div>
          <span className="donate-stat-sub">
            {account.bonus_days > 0
              ? zh
                ? `含抽奖加成 +${account.bonus_days} 天`
                : `Includes +${account.bonus_days}d bonus`
              : zh
                ? '每满 24h 合格供给计 1 天'
                : '1 day per 24h eligible supply'}
          </span>
        </div>

        <div className="donate-stat-card">
          <span className="donate-stat-label">{zh ? '有效违规' : 'Active violations'}</span>
          <div className="donate-stat-value-row">
            <strong className="donate-stat-value">
              {me.donate_exit_count}/{me.exit_limit}
            </strong>
            <span
              className={`status-pill ${
                me.donate_blocked
                  ? 'status-bad'
                  : me.donate_exit_count > 0
                    ? 'status-warn'
                    : 'status-ok'
              }`}
            >
              {me.donate_blocked
                ? zh
                  ? '暂停新增'
                  : 'Paused'
                : me.donate_exit_count > 0
                  ? zh
                    ? '有记录'
                    : 'Active'
                  : zh
                    ? '正常'
                    : 'Clear'}
            </span>
          </div>
          <span className="donate-stat-sub">
            {me.donate_blocked
              ? zh
                ? '达到阈值，暂停新增捐赠'
                : 'Limit reached; new donations paused'
              : zh
                ? `上限 ${me.exit_limit} 次内可正常捐赠`
                : `Up to ${me.exit_limit} active allowed`}
          </span>
        </div>

        <div className={`donate-stat-card ${account.draws_available > 0 ? 'is-highlight' : ''}`}>
          <span className="donate-stat-label">{zh ? '可用永久抽数' : 'Permanent draws'}</span>
          <div className="donate-stat-value-row">
            <strong className="donate-stat-value">{account.draws_available}</strong>
            <span className="donate-stat-unit">{zh ? '次' : 'left'}</span>
          </div>
          <span className="donate-stat-sub">
            {zh ? '永久有效，退出后仍可使用' : 'Never expire, even after exit'}
          </span>
        </div>
      </div>

      {/* 单层暖石凹槽 MX 记录指引条（保留 MX priority value 连续文本） */}
      <div className="donate-mx-strip">
        <div className="donate-mx-info">
          <span className="donate-mx-badge">{zh ? '双 MX 要求' : 'MX Records'}</span>
          <span className="donate-mx-record">
            <code>@</code> / <code>*</code> · MX {me.dns.mx.priority}{' '}
            <code>{me.dns.mx.value}</code>
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="donate-mx-copy-btn"
          leadingIcon={copiedMx ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          onClick={() => void handleCopyMx()}
        >
          {copiedMx ? (zh ? '已复制' : 'Copied') : zh ? '复制目标' : 'Copy target'}
        </Button>
      </div>

      {/* 违规明细柔和警告条（仅当存在有效违规时展示） */}
      {me.violations.length > 0 ? (
        <div className="donate-violations-box" role="status">
          <div className="donate-violations-head">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{zh ? '当前生效的违规记录' : 'Active violation records'}</span>
          </div>
          <ul className="donate-violations-list">
            {me.violations.map((v) => (
              <li key={v.id} className="donate-violation-item">
                <span className="donate-violation-id">#{v.ledger_id}</span>
                <span className="donate-violation-reason">
                  {v.reason === 'exited_mx'
                    ? zh
                      ? 'MX 逾期退池'
                      : 'MX grace period expired'
                    : zh
                      ? '提前撤回'
                      : 'Early withdrawal'}
                </span>
                <span className="donate-violation-exp">
                  {zh ? '到期' : 'Expires'} {new Date(v.expires_at).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* 抽奖机舞台与最近开奖胶囊 */}
      {!prizes.length ? (
        <div className="donate-empty-notice">
          {zh ? '站长尚未配置有效奖励和奖池。' : 'Rewards and prizes have not been configured.'}
        </div>
      ) : (
        <div className="donate-stage-area">
          <div className="donate-stage-slot-wrap">
            <DonateSlotMachine
              stage={account.stage}
              label={`${account.stage} · ×${account.factor_bps / 10000}`}
              growthDays={account.growth_days}
              promoteAfterDays={next?.days}
              prizes={prizes}
              draws={account.draws_available}
              pending={draw.isPending}
              last={draw.data ? { ...draw.data, label: prizeName(draw.data.prize, zh) } : null}
              onDraw={handleDraw}
              showPrizePool={false}
            />
          </div>
          {lastPrize && me.last_draw ? (
            <div className="donate-last-draw-pill">
              <Sparkles size={13} aria-hidden="true" />
              <span className="donate-last-draw-label">
                {zh ? '最近抽奖' : 'Latest draw'} #{me.last_draw.draw_id}
              </span>
              <strong className="donate-last-draw-prize">{lastPrize}</strong>
              <span className="donate-last-draw-time">
                {new Date(me.last_draw.created_at).toLocaleString()}
              </span>
            </div>
          ) : null}
        </div>
      )}

      {/* 活跃捐赠台账列表（严格保留 data-donation-ledger 与单一退池操作按钮） */}
      {me.ledgers.length > 0 ? (
        <div className="donate-ledgers-section">
          <div className="donate-ledgers-head">
            <h3 className="donate-ledgers-title">{zh ? '在池捐赠域名' : 'Active donated domains'}</h3>
            <span className="donate-ledgers-count">{me.ledgers.length}</span>
          </div>
          <div className="donate-ledgers-list">
            {me.ledgers.slice((current - 1) * size, current * size).map((l) => (
              <div key={l.id} className="donate-ledger-row" data-donation-ledger={l.id}>
                <div className="donate-ledger-main">
                  <div className="donate-ledger-top">
                    <strong className="donate-ledger-domain">{l.domain}</strong>
                    <span className="donate-ledger-id">#{l.id}</span>
                    {ledgerStatusBadge(l, zh)}
                    {!l.reward_eligible ? (
                      <span className="donate-ledger-tag">
                        {zh ? '仅计成长' : 'Growth only'}
                      </span>
                    ) : null}
                  </div>
                  <div className="donate-ledger-meta">
                    <span className="donate-ledger-award">
                      {l.reward_eligible
                        ? awardText(l, zh)
                        : zh
                          ? '再次捐赠，仅计成长'
                          : 'Growth only'}
                    </span>
                    <span className="donate-meta-sep" aria-hidden="true" />
                    <span className="donate-ledger-detail">{ledgerDetailText(l, zh)}</span>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="donate-ledger-leave-btn"
                  onClick={() => onLeave(l)}
                >
                  {text.donate.leavePool}
                </Button>
              </div>
            ))}
          </div>
          {pages > 1 ? (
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
          ) : null}
        </div>
      ) : null}

      {/* 平滑折叠退池历史面板（替换原裸 <details>） */}
      {me.history.length > 0 ? (
        <div className="donate-history-accordion">
          <button
            type="button"
            className="donate-history-trigger"
            aria-expanded={historyOpen}
            aria-controls={historyBodyId}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            <span className="donate-history-trigger-left">
              <span>{zh ? '最近退池记录' : 'Recent withdrawals'}</span>
              <span className="donate-ledgers-count">{me.history.length}</span>
            </span>
            <ChevronDown
              size={15}
              aria-hidden="true"
              className="donate-history-chevron"
              data-open={historyOpen ? 'true' : undefined}
            />
          </button>
          <div
            id={historyBodyId}
            className="donate-history-body"
            data-open={historyOpen ? 'true' : 'false'}
            aria-hidden={!historyOpen}
          >
            <div className="donate-history-body-inner">
              <div className="donate-history-list">
                {me.history.map((l) => (
                  <div key={l.id} className="donate-history-row">
                    <div className="donate-history-main">
                      <span className="donate-ledger-id">#{l.id}</span>
                      <span className="donate-history-domain">{l.domain}</span>
                    </div>
                    {l.reward_eligible && l.qualified_at ? (
                      l.granted_at ? (
                        <span className="status-pill status-ok">{zh ? '已发放' : 'Granted'}</span>
                      ) : (
                        <span className="status-pill status-warn">
                          {zh ? '待发放' : 'Pending grant'}
                        </span>
                      )
                    ) : (
                      <span className="status-pill">{zh ? '无待发奖励' : 'No award due'}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <DonatePrizeGuideDialog open={guide} machine={machine} onClose={() => setGuide(false)} />
    </section>
  );
}
