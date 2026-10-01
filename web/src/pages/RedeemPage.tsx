import { EmptyState } from '../components/shared';
import { Input, PageHeader, Panel } from '../components/ui';
import { useText } from '../locales';
import '../styles/automation.css';

export function RedeemPage() {
  const text = useText();
  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader title={text.page.redeem} description={text.placeholders.redeemDesc} />
        <label className="grid gap-1 text-sm">
          <span>{text.page.redeem}</span>
          <Input disabled placeholder={text.placeholders.redeemDesc} />
        </label>
        <EmptyState label={text.placeholders.empty} />
      </Panel>
    </div>
  );
}
