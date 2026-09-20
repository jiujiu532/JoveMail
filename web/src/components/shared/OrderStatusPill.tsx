import { useText } from '../../locales';

function orderStatusSeverity(status: string): 'ok' | 'warning' | 'critical' {
  switch (status) {
    case 'paid':
      return 'ok';
    case 'pending':
    case 'manual_review':
      return 'warning';
    default:
      return 'critical';
  }
}

export function OrderStatusPill({ status }: { status: string }) {
  const text = useText();
  const label = text.billing.statusLabels[status] || status;
  return <span className={`severity-pill severity-${orderStatusSeverity(status)}`}>{label}</span>;
}
