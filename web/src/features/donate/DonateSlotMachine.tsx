import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Sparkles } from 'lucide-react';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import type { DonateDrawResult, DonateStage } from './types';
import './donate.css';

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
  const [settled, setSettled] = useState(false);
  const [reelTick, setReelTick] = useState(0);
  const [mountNow] = useState(() => Date.now());
  const timerRef = useRef<number | null>(null);
  const settleRef = useRef<number | null>(null);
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
      if (settleRef.current != null) window.clearTimeout(settleRef.current);
      if (intervalRef.current != null) window.clearInterval(intervalRef.current);
    };
  }, []);

  const handleDraw = () => {
    if (pending || spinning || draws < 1) return;
    setSettled(false);
    setSpinning(true);
    setReelTick((tick) => tick + 1);
    onDraw();
    if (intervalRef.current != null) window.clearInterval(intervalRef.current);
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    if (settleRef.current != null) window.clearTimeout(settleRef.current);
    intervalRef.current = window.setInterval(() => {
      setReelTick((tick) => tick + 1);
    }, 95);
    timerRef.current = window.setTimeout(() => {
      if (intervalRef.current != null) {
        window.clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      setSpinning(false);
      setSettled(true);
      settleRef.current = window.setTimeout(() => setSettled(false), 680);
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

  const hasDraws = draws >= 1;
  const drawDisabled = Boolean(pending) || spinning || !hasDraws;
  const won = !spinning && Boolean(last?.granted);

  return (
    <article className={`donate-slot ${skin} ${hasDraws ? 'has-draws' : 'is-idle'} ${won ? 'is-won' : ''}`}>
      <div className="donate-slot-body">
        <div className="donate-slot-identity">
          <div className="donate-slot-head">
            <div className="donate-slot-title-row">
              <strong className="donate-slot-domain" title={domain || label || stageName}>
                {domain || label || stageName}
              </strong>
              <span className="donate-slot-tier">
                <span className="donate-slot-tier-dot" aria-hidden="true" />
                {label && domain ? label : `${stageName} · ${tierName}`}
              </span>
              {eligibleFuture ? (
                <span className="donate-slot-eligible">
                  {text.donate.eligibleAfter.replace('{date}', eligibleFuture)}
                </span>
              ) : null}
            </div>
          </div>

          {days != null ? (
            <div className="donate-slot-progress">
              <div className="donate-slot-progress-meta">
                <span>
                  {text.donate.growthDays.replace('{days}', String(days))}
                  {drawEveryDays ? ` · ${text.donate.drawCadence.replace('{days}', String(drawEveryDays))}` : ''}
                </span>
                <span className="donate-slot-promote-hint">
                  {stage === 'senior'
                    ? text.donate.maxTier
                    : remainingPromote != null
                      ? text.donate.nextPromote.replace('{days}', String(remainingPromote))
                      : null}
                </span>
              </div>
              <div
                className="donate-slot-progress-track"
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="donate-slot-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>
          ) : null}
        </div>

        <div
          className={`donate-slot-drum ${spinning ? 'is-spinning' : ''} ${settled ? 'is-settled' : ''} ${won ? 'is-won' : ''}`}
          aria-live="polite"
        >
          <span className="donate-slot-reticle donate-slot-reticle-left" aria-hidden="true" />
          <div className="donate-slot-reels">
            {reelLabels.map((cell, index) => (
              <div
                key={index}
                className={`donate-slot-reel ${spinning ? 'is-spinning' : ''} ${won ? 'is-won' : ''}`}
                style={{ '--reel-index': index } as React.CSSProperties}
              >
                <span className="donate-slot-reel-value">{cell}</span>
              </div>
            ))}
          </div>
          <span className="donate-slot-reticle donate-slot-reticle-right" aria-hidden="true" />
        </div>

        <div className="donate-slot-action">
          <span className={`donate-slot-draws ${hasDraws ? 'is-ready' : ''}`}>
            <span className="donate-slot-draws-dot" aria-hidden="true" />
            {text.donate.drawsLeft.replace('{count}', String(draws))}
          </span>
          <Button
            variant={hasDraws ? 'primary' : 'outline'}
            size="sm"
            className={`donate-slot-lever ${hasDraws ? 'is-ready' : 'is-empty'}`}
            leadingIcon={<Sparkles size={14} />}
            disabled={drawDisabled}
            loading={Boolean(pending) || spinning}
            onClick={handleDraw}
          >
            {spinning || pending
              ? text.donate.drawing
              : !hasDraws
                ? text.donate.noDraws
                : text.donate.pullLever}
          </Button>
        </div>
      </div>

      {prizeItems.length > 0 || last ? (
        <div className="donate-slot-foot">
          {prizeItems.length > 0 ? (
            <details className="donate-slot-prizes">
              <summary>
                <ChevronRight size={13} className="donate-slot-prizes-chevron" aria-hidden="true" />
                <span>{text.donate.prizePool}</span>
                <span className="donate-slot-prizes-count">{prizeItems.length}</span>
              </summary>
              <div className="donate-slot-prize-list">
                {prizeItems.map((item) => (
                  <div
                    key={item.id}
                    className="donate-slot-prize-item"
                    style={{ '--prize-pct': `${Math.min(100, Math.max(4, item.percent))}%` } as React.CSSProperties}
                  >
                    <span className="donate-slot-prize-name">{item.display}</span>
                    <span className="donate-slot-prize-pct">{item.percent}%</span>
                  </div>
                ))}
              </div>
            </details>
          ) : <span />}

          {last ? (
            <p className={`donate-slot-result ${last.granted ? 'is-granted' : ''}`} role="status">
              <span className="donate-slot-result-label">{text.donate.lastWin}</span>
              <strong className="donate-slot-result-value">
                {last.granted
                  ? text.donate.drawOk.replace('{label}', last.label || last.prize_kind)
                  : last.label || text.donate.drawMiss}
              </strong>
            </p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
