import { useEffect, useMemo, useRef, useState } from 'react';
import { Award, Gift, Sparkles } from 'lucide-react';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import type { DonateDrawResult, DonateStage } from './types';

const THEME_CLASS: Record<string, string> = {
  bronze: 'donate-slot-bronze',
  silver: 'donate-slot-silver',
  gold: 'donate-slot-gold'
};

export type DonatePrizeOption = {
  id: string;
  kind: string;
  weight: number;
  label?: string;
};

type Props = {
  stage: DonateStage;
  theme?: string;
  label?: string;
  domain?: string;
  growthDays?: number;
  promoteAfterDays?: number;
  drawEveryDays?: number;
  eligibleFrom?: string;
  prizes?: DonatePrizeOption[];
  draws: number;
  onDraw: () => void;
  pending?: boolean;
  last?: DonateDrawResult | null;
};

function defaultThemeForStage(stage: DonateStage) {
  if (stage === 'senior') return 'gold';
  if (stage === 'middle') return 'silver';
  return 'bronze';
}

export function DonateSlotMachine({
  stage,
  theme,
  label,
  domain,
  growthDays,
  promoteAfterDays,
  drawEveryDays,
  eligibleFrom,
  prizes,
  draws,
  onDraw,
  pending,
  last
}: Props) {
  const text = useText();
  const [spinning, setSpinning] = useState(false);
  const [reelTick, setReelTick] = useState(0);
  const [mountNow] = useState(() => Date.now());
  const timerRef = useRef<number | null>(null);
  const intervalRef = useRef<number | null>(null);

  const resolvedTheme = theme && THEME_CLASS[theme] ? theme : defaultThemeForStage(stage);
  const skin = THEME_CLASS[resolvedTheme] || THEME_CLASS.bronze;

  const tierName =
    resolvedTheme === 'gold'
      ? text.donate.tierGold
      : resolvedTheme === 'silver'
        ? text.donate.tierSilver
        : text.donate.tierBronze;

  const stageName =
    stage === 'senior'
      ? text.donate.stageSenior
      : stage === 'middle'
        ? text.donate.stageMiddle
        : text.donate.stageJunior;

  const prizeItems = useMemo(() => {
    const valid = (prizes ?? []).filter((item) => item && item.weight > 0);
    const totalWeight = valid.reduce((sum, item) => sum + item.weight, 0);
    return valid.map((item) => ({
      ...item,
      display: item.label || item.kind,
      percent: totalWeight > 0 ? Math.round((item.weight / totalWeight) * 1000) / 10 : 0
    }));
  }, [prizes]);

  const reelLabels = useMemo(() => {
    const pool = prizeItems.length > 0
      ? prizeItems.map((item) => item.display)
      : [text.donate.tierBronze, text.donate.tierSilver, text.donate.tierGold];
    if (!spinning && last) {
      const resultText = last.label || (last.granted ? last.prize_kind : text.donate.drawMiss);
      return [resultText, resultText, resultText];
    }
    return [0, 1, 2].map((offset) => pool[(reelTick + offset) % pool.length]);
  }, [last, prizeItems, reelTick, spinning, text.donate.drawMiss, text.donate.tierBronze, text.donate.tierGold, text.donate.tierSilver]);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      if (intervalRef.current != null) window.clearInterval(intervalRef.current);
    };
  }, []);

  const handleDraw = () => {
    if (pending || spinning || draws < 1) return;
    setSpinning(true);
    setReelTick((tick) => tick + 1);
    onDraw();
    if (intervalRef.current != null) window.clearInterval(intervalRef.current);
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    intervalRef.current = window.setInterval(() => {
      setReelTick((tick) => tick + 1);
    }, 110);
    timerRef.current = window.setTimeout(() => {
      if (intervalRef.current != null) {
        window.clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      setSpinning(false);
    }, 720);
  };

  const days = typeof growthDays === 'number' ? growthDays : null;
  const targetDays = typeof promoteAfterDays === 'number' && promoteAfterDays > 0 ? promoteAfterDays : null;
  const remainingPromote = days != null && targetDays != null ? Math.max(0, targetDays - days) : null;
  const progressPct =
    stage === 'senior'
      ? 100
      : days != null && targetDays != null
        ? Math.min(100, Math.round((days / targetDays) * 100))
        : 0;

  const eligibleFuture = useMemo(() => {
    if (!eligibleFrom) return null;
    const date = new Date(eligibleFrom);
    if (Number.isNaN(date.getTime()) || date.getTime() <= mountNow) return null;
    return date.toLocaleDateString();
  }, [eligibleFrom, mountNow]);

  const drawDisabled = Boolean(pending) || spinning || draws < 1;

  return (
    <article className={`donate-slot ${skin}`}>
      <div className="donate-slot-head">
        <div className="min-w-0 grid gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <strong className="truncate text-sm font-semibold text-[var(--foreground)]">
              {domain || label || stageName}
            </strong>
            <span className="donate-slot-tier-badge">
              <Award size={12} aria-hidden="true" />
              {label && domain ? label : `${stageName} · ${tierName}`}
            </span>
          </div>
          {eligibleFuture ? (
            <span className="text-xs text-[var(--muted)]">
              {text.donate.eligibleAfter.replace('{date}', eligibleFuture)}
            </span>
          ) : null}
        </div>
        <span className="donate-slot-draws-pill">
          <Gift size={12} aria-hidden="true" />
          {text.donate.drawsLeft.replace('{count}', String(draws))}
        </span>
      </div>

      {days != null ? (
        <div className="donate-slot-progress">
          <div className="donate-slot-progress-meta">
            <span>
              {text.donate.growthDays.replace('{days}', String(days))}
              {drawEveryDays ? ` · ${text.donate.drawCadence.replace('{days}', String(drawEveryDays))}` : ''}
            </span>
            <span>
              {stage === 'senior'
                ? text.donate.maxTier
                : remainingPromote != null
                  ? text.donate.nextPromote.replace('{days}', String(remainingPromote))
                  : null}
            </span>
          </div>
          <div className="donate-slot-progress-track" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100}>
            <div className="donate-slot-progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      ) : null}

      <div className="donate-slot-reels" aria-live="polite">
        {reelLabels.map((cell, index) => (
          <div
            key={index}
            className={`donate-slot-reel ${spinning ? 'is-spinning' : ''} ${!spinning && last?.granted ? 'is-won' : ''}`}
          >
            <span className="truncate">{cell}</span>
          </div>
        ))}
      </div>

      <Button
        variant="primary"
        size="sm"
        className="w-full"
        leadingIcon={<Sparkles size={14} />}
        disabled={drawDisabled}
        loading={Boolean(pending) || spinning}
        onClick={handleDraw}
      >
        {spinning || pending
          ? text.donate.drawing
          : draws < 1
            ? text.donate.noDraws
            : text.donate.pullLever}
      </Button>

      {last ? (
        <p className={`donate-slot-result ${last.granted ? 'is-granted' : ''}`} role="status">
          <span className="text-xs text-[var(--muted)]">{text.donate.lastWin}</span>
          <strong className="truncate font-semibold">
            {last.granted
              ? text.donate.drawOk.replace('{label}', last.label || last.prize_kind)
              : last.label || text.donate.drawMiss}
          </strong>
        </p>
      ) : null}

      {prizeItems.length > 0 ? (
        <details className="donate-slot-prizes">
          <summary>{text.donate.prizePool} ({prizeItems.length})</summary>
          <div className="donate-slot-prize-list">
            {prizeItems.map((item) => (
              <div key={item.id} className="donate-slot-prize-item">
                <span className="truncate">{item.display}</span>
                <span className="shrink-0 tabular-nums">{item.percent}%</span>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </article>
  );
}
