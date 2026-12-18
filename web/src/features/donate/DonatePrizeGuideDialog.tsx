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
          <p id="donate-prize-guide-desc">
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
        {prizes.length ? (
          <div className="donate-slot-prize-list donate-guide-prize-list">
            {prizes.map((p) => (
              <div className="donate-slot-prize-item" key={p.id}>
                <span>{p.label}</span>
                <span>{p.odds}</span>
              </div>
            ))}
          </div>
        ) : (
          <p>{zh ? '奖池尚未配置' : 'Prize pool not configured'}</p>
        )}
        <h3>{zh ? '新捐域名的奖励系数' : 'Multipliers for new donations'}</h3>
        {machine?.levels.map((l) => (
          <p key={l.name}>
            {l.name} · {l.days} {zh ? '天起' : 'days'} · ×{l.factor_bps / 10000}
          </p>
        ))}
      </div>
    </DialogShell>
  );
}
