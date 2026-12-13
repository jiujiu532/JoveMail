import type { LucideIcon } from 'lucide-react';
import { useCountUp } from '../../hooks/useCountUp';

/** KPI 指标卡：采用等宽数字与表格对齐排印，搭配克制柔纸图标容器 */
export function Metric({ icon: Icon, label, value, loading, hint }: {
  icon: LucideIcon;
  label: string;
  value: number | string;
  loading?: boolean;
  hint?: string;
}) {
  const animated = useCountUp(typeof value === 'number' ? value : 0);
  return (
    <div className="metric" role="region" aria-label={label}>
      <div className="metric-icon" aria-hidden="true">
        <Icon size={16} strokeWidth={1.75} />
      </div>
      <div className="metric-body">
        <div className="metric-label">{label}</div>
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
