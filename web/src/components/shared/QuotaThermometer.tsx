import { useText } from '../../locales';
import { useAppStore } from '../../store';

/** 全站统一精密配额进度条（无黑框套娃，双行数值+占比与低噪暖纸底轨）。 */
export function QuotaThermometer({ used, limit }: { used: number; limit: number }) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const unlimited = limit <= 0;
  if (unlimited) {
    return (
      <div className="quota-thermo quota-thermo-unlimited" title={text.apiKeys.unlimited}>
        <span className="quota-thermo-infinity">{text.apiKeys.unlimitedShort}</span>
      </div>
    );
  }

  const ratio = Math.min(1, Math.max(0, used / Math.max(limit, 1)));
  const rawPct = ratio * 100;
  const pctLabel =
    used <= 0
      ? '0%'
      : rawPct < 1
        ? '<1%'
        : `${Math.round(rawPct)}%`;
  const formatter = new Intl.NumberFormat(language);
  const usedText = formatter.format(used);
  const limitText = formatter.format(limit);
  const label = `${usedText} / ${limitText} (${pctLabel})`;
  const level = ratio >= 0.95 ? 'danger' : ratio >= 0.75 ? 'warning' : 'ok';

  return (
    <div className={`quota-thermo quota-thermo-${level}`} title={label}>
      <div className="quota-thermo-meta">
        <span className="quota-thermo-value">
          <strong className="quota-thermo-used">{usedText}</strong>
          <span className="quota-thermo-sep">/</span>
          <span className="quota-thermo-limit">{limitText}</span>
        </span>
        <span className="quota-thermo-pct">{pctLabel}</span>
      </div>
      <span className="quota-thermo-track" aria-hidden="true">
        <span
          className={`quota-thermo-fill ${used > 0 ? 'has-value' : ''}`}
          style={{ width: `${used > 0 ? Math.max(rawPct, 4) : 0}%` }}
        />
      </span>
    </div>
  );
}
