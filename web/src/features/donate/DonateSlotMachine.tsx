import { useState } from 'react';
import type { DonateDrawResult, DonateStage } from './types';

const THEME_CLASS: Record<string, string> = {
  bronze: 'donate-slot-bronze',
  silver: 'donate-slot-silver',
  gold: 'donate-slot-gold'
};

export function DonateSlotMachine({
  stage,
  theme,
  label,
  draws,
  onDraw,
  pending,
  last
}: {
  stage: DonateStage;
  theme?: string;
  label?: string;
  draws: number;
  onDraw: () => void;
  pending?: boolean;
  last?: DonateDrawResult | null;
}) {
  const [spinning, setSpinning] = useState(false);
  const skin = THEME_CLASS[theme || ''] || THEME_CLASS.bronze;
  return (
    <div className={`donate-slot ${skin}`}>
      <div className="donate-slot-head">
        <strong>{label || stage}</strong>
        <span>{draws}</span>
      </div>
      <button
        type="button"
        className="btn-primary"
        disabled={pending || spinning || draws < 1}
        onClick={() => {
          setSpinning(true);
          onDraw();
          window.setTimeout(() => setSpinning(false), 700);
        }}
      >
        {spinning ? '...' : label || stage}
      </button>
      {last ? <p className="donate-slot-result">{last.label || last.prize_kind}</p> : null}
    </div>
  );
}
