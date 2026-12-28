import type { CSSProperties } from 'react';
import { Gift, X } from 'lucide-react';
import { DialogShell, IconButton } from '../../components/shared';
import { useAppStore } from '../../store';
import { useText } from '../../locales';
import { prizeOdds, type Machine } from './types';

export function DonatePrizeGuideDialog({
  open,
  machine,
  onClose,
}: {
  open: boolean;
  machine: Machine | null;
  onClose: () => void;
}) {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  const text = useText();
  const prizes = prizeOdds(machine?.prizes ?? [], zh);
  const totalWeight = prizes.reduce((sum, p) => sum + p.weight, 0);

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
            {zh ? '全站统一奖池' : 'Site-wide prize pool'}
          </h2>
          <p id="donate-prize-guide-desc" className="donate-guide-desc">
            {zh
              ? '新旧次数均按抽奖时的规则使用。奖品按面值发放，满级后成长值仍累计，系数封顶。'
              : 'All draws use the current rules. Prizes pay their face value. Growth continues after the multiplier reaches its cap.'}
          </p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="donate-guide-body">
        <div className="donate-guide-section">
          <h3 className="donate-guide-section-title">
            {zh ? '当前有效奖项与概率' : 'Active prizes & odds'}
          </h3>
          {prizes.length ? (
            <div className="donate-slot-prize-list donate-guide-prize-list">
              {prizes.map((p) => {
                const pct = totalWeight > 0 ? Math.min(100, Math.max(4, (p.weight / totalWeight) * 100)) : 0;
                return (
                  <div
                    className="donate-slot-prize-item"
                    key={p.id}
                    style={{ '--prize-pct': `${pct}%` } as CSSProperties}
                  >
                    <span className="donate-slot-prize-name">{p.label}</span>
                    <span className="donate-slot-prize-pct">{p.odds}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="donate-guide-empty">{zh ? '奖池尚未配置' : 'Prize pool not configured'}</p>
          )}
        </div>

        {machine?.levels.length ? (
          <div className="donate-guide-section">
            <h3 className="donate-guide-section-title">
              {zh ? '新捐域名的奖励系数' : 'Multipliers for new donations'}
            </h3>
            <div className="donate-guide-levels">
              {machine.levels.map((l) => (
                <div className="donate-guide-level-card" key={l.name}>
                  <strong className="donate-guide-level-name">{l.name}</strong>
                  <span className="donate-guide-level-meta">
                    {l.days} {zh ? '天起' : 'days'} · ×{l.factor_bps / 10000}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </DialogShell>
  );
}
