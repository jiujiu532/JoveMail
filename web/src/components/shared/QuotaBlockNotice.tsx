import { CircleAlert, X } from 'lucide-react';
import { useText } from '../../locales';

export type QuotaBlockNoticeAction = {
  label: string;
  onClick: () => void;
};

export function QuotaBlockNotice({
  message,
  actions = [],
  onDismiss
}: {
  message: string;
  actions?: QuotaBlockNoticeAction[];
  onDismiss?: () => void;
}) {
  const text = useText();
  return (
    <div className="quota-block-notice" role="alert">
      <CircleAlert size={15} className="quota-block-notice-icon" aria-hidden="true" />
      <span className="quota-block-notice-message">{message}</span>
      {actions.length > 0 && (
        <span className="quota-block-notice-actions">
          {actions.map((action) => (
            <button key={action.label} className="quota-block-notice-action" type="button" onClick={action.onClick}>
              {action.label}
            </button>
          ))}
        </span>
      )}
      {onDismiss && (
        <button className="quota-block-notice-dismiss" type="button" aria-label={text.common.dismiss} onClick={onDismiss}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}
