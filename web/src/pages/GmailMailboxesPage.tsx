import { gmailFamilyConfig, ProviderMailboxManager } from '../features/remote-mailbox';

export function GmailMailboxesPage() {
  return <ProviderMailboxManager config={gmailFamilyConfig} />;
}
