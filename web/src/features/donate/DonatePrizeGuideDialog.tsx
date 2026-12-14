import { Gift, X } from 'lucide-react';
import { DialogShell, IconButton } from '../../components/shared';
import { useText } from '../../locales';
import type { DonateStage } from './types';

type MachineStageConfig = {
  style?: { theme?: string; label?: string };
  promote_after_days?: number;
  draw_every_days?: number;
  prizes?: Array<{ id: string; kind: string; weight: number; label?: string }>;
};

const STAGES: DonateStage[] = ['junior', 'middle', 'senior'];

function defaultThemeForStage(stage: DonateStage) {
  if (stage === 'senior') return 'gold';
  if (stage === 'middle') return 'silver';
  return 'bronze';
}

export function DonatePrizeGuideDialog({
  open,
  machine,
  minStayDays,
  onClose
}: {
  open: boolean;
  machine: Record<string, MachineStageConfig>;
  minStayDays: number;
  onClose: () => void;
}) {
  const text = useText();

  const stageFallbackLabel = (stage: DonateStage) => {
    if (stage === 'senior') return text.donate.stageSenior;
    if (stage === 'middle') return text.donate.stageMiddle;
    return text.donate.stageJunior;
  };

  const tierFallbackLabel = (theme: string) => {
    if (theme === 'gold') return text.donate.tierGold;
    if (theme === 'silver') return text.donate.tierSilver;
    return text.donate.tierBronze;
  };

  const stageCards = STAGES.map((stage) => {
    const cfg = machine[stage];
    const theme = cfg?.style?.theme || defaultThemeForStage(stage);
    const validPrizes = (cfg?.prizes ?? []).filter((item) => item && item.weight > 0);
    const totalWeight = validPrizes.reduce((sum, item) => sum + item.weight, 0);
    const items = validPrizes.map((item) => ({
      id: item.id,
      display: item.label || item.kind,
      percent: totalWeight > 0 ? Math.round((item.weight / totalWeight) * 1000) / 10 : 0
    }));
    return {
      stage,
      theme,
      title: cfg?.style?.label || stageFallbackLabel(stage),
      tier: tierFallbackLabel(theme),
      drawEveryDays: cfg?.draw_every_days,
      promoteAfterDays: cfg?.promote_after_days,
      items
    };
  });

  return (
    <DialogShell
      open={open}
      className="modal-panel donate-guide-modal"
      titleId="donate-prize-guide-title"
      descriptionId="donate-prize-guide-desc"
      onClose={onClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="donate-prize-guide-title" className="donate-guide-title">
            <Gift size={16} aria-hidden="true" />
            <span>{text.donate.prizeGuideTitle}</span>
          </h2>
          <p id="donate-prize-guide-desc">
            {text.donate.prizeGuideDesc.replace('{days}', String(minStayDays))}
          </p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </IconButton>
      </div>

      <div className="donate-guide-body">
        <div className="donate-guide-grid">
          {stageCards.map((card) => (
            <section key={card.stage} className={`donate-guide-tier donate-slot-${card.theme}`}>
              <header className="donate-guide-tier-head">
                <div className="donate-guide-tier-title">
                  <span className="donate-slot-tier-dot" aria-hidden="true" />
                  <strong>{card.title}</strong>
                  <span className="donate-guide-tier-sub">{card.tier}</span>
                </div>
                <p className="donate-guide-tier-rule">
                  {card.drawEveryDays
                    ? text.donate.drawCadence.replace('{days}', String(card.drawEveryDays))
                    : null}
                  {card.drawEveryDays ? ' · ' : ''}
                  {card.stage === 'senior'
                    ? text.donate.maxTier
                    : card.promoteAfterDays
                      ? text.donate.prizeGuidePromote.replace('{days}', String(card.promoteAfterDays))
                      : text.donate.prizeGuideOngoing}
                </p>
              </header>

              {card.items.length === 0 ? (
                <p className="donate-guide-empty">{text.donate.prizeGuideEmpty}</p>
              ) : (
                <div className="donate-slot-prize-list donate-guide-prize-list">
                  {card.items.map((item) => (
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
              )}
            </section>
          ))}
        </div>
      </div>
    </DialogShell>
  );
}
