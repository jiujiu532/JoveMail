import { useText } from '../../locales';

export function QuotaBadge({ used, limit, label }: { used: number; limit: number; label?: string }) {
  const text = useText();
  if (limit <= 0) {
    return (
      <span className="quota-badge quota-badge-unlimited" title={label ? `${label}: ${text.apiKeys.unlimited}` : text.apiKeys.unlimited}>
        {label ? <span className="quota-badge-label">{label}</span> : null}
        <span className="quota-badge-value">{text.apiKeys.unlimitedShort}</span>
      </span>
    );
  }

  const exhausted = used >= limit;
  return (
    <span
      className={`quota-badge ${exhausted ? 'quota-badge-danger' : ''}`}
      title={label ? `${label}: ${used}/${limit}` : `${used}/${limit}`}
    >
      {label ? <span className="quota-badge-label">{label}</span> : null}
      <span className="quota-badge-value">{used}/{limit}</span>
    </span>
  );
}
