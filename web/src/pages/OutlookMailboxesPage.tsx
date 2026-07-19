import { outlookFamilyConfig, ProviderMailboxManager } from '../features/remote-mailbox';

export function OutlookMailboxesPage() {
  return <ProviderMailboxManager config={outlookFamilyConfig} />;
}
