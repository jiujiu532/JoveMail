import type { LucideIcon } from 'lucide-react';
import { ArrowUpRight } from 'lucide-react';
import { useCountUp } from '../../hooks/useCountUp';

export type MetricTone = 'default' | 'primary' | 'good' | 'warn' | 'accent';

/** KPI 指标卡：采用等宽数字与表格对齐排印，搭配语义微色调图标徽章与可选快捷跳转 */
export function Metric({ icon: Icon, label, value, loading, hint, tone = 'default', onClick }: {
  icon: LucideIcon;
  label: string;
  value: number | string;
  loading?: boolean;
  hint?: string;
  tone?: MetricTone;
  onClick?: () => void;
}) {
  const animated = useCountUp(typeof value === 'number' ? value : 0);
  const className = [
    'metric',
    tone !== 'default' ? `metric-${tone}` : '',
    onClick ? 'metric-clickable' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={className}
      role="region"
      aria-label={label}
      data-tone={tone}
      onClick={onClick}
    >
      <div className="metric-head">
        <div className="metric-label">{label}</div>
        <div className="metric-head-right">
          <div className="metric-icon" aria-hidden="true">
            <Icon size={16} strokeWidth={1.8} />
          </div>
          {onClick ? (
            <button
              type="button"
              className="metric-action"
              aria-label={label}
              onClick={(event) => {
                event.stopPropagation();
                onClick();
              }}
            >
              <ArrowUpRight size={14} strokeWidth={1.85} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="metric-body">
        <div className="metric-value">
          {loading ? <span className="metric-loading" aria-busy="true" />
            : typeof value === 'string' ? <span className="metric-value-text">{value}</span>
            : animated.toLocaleString()}
        </div>
        {hint ? <div className="metric-hint">{hint}</div> : null}
      </div>
    </div>
  );
}
