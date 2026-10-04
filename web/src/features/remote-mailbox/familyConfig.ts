import type { HelpBlock } from '../../lib/automationHelp';
import type zhCN from '../../locales/zh-CN';
import type { FamilyConfig, LocalizedFamily, ProviderKind, RemoteFamily } from './types';

type Text = typeof zhCN;

const gmailProviders = [
  { value: 'gmail_imap' as const },
  { value: 'generic_imap' as const, advanced: true }
] satisfies FamilyConfig['providers'];

const outlookProviders = [
  { value: 'microsoft_graph' as const },
  { value: 'microsoft_imap' as const }
] satisfies FamilyConfig['providers'];

export function defaultScopesFor(providerKind: string): string {
  switch (providerKind) {
    case 'microsoft_graph':
      return 'https://graph.microsoft.com/Mail.ReadWrite offline_access';
    case 'microsoft_imap':
      return 'IMAP.AccessAsUser.All offline_access';
    default:
      return '';
  }
}

export function secretKindFor(providerKind: string): string {
  return providerKind.startsWith('microsoft') ? 'oauth_refresh' : 'app_password';
}

export function isProviderAllowed(family: FamilyConfig['family'], providerKind: string): boolean {
  if (family === 'gmail') return providerKind === 'gmail_imap' || providerKind === 'generic_imap';
  return providerKind === 'microsoft_graph' || providerKind === 'microsoft_imap';
}

export function providerLabel(providerKind: string, text: Text): string {
  const copy = text.remoteMailbox;
  switch (providerKind) {
    case 'gmail_imap':
      return copy.providerGmailImap;
    case 'generic_imap':
      return copy.providerGenericImap;
    case 'microsoft_graph':
      return copy.providerGraph;
    case 'microsoft_imap':
      return copy.providerMsImap;
    default:
      return providerKind;
  }
}

function gmailHelpFrom(copy: Text['remoteMailbox']): HelpBlock {
  return {
    title: copy.gmailTitle,
    summary: copy.gmailHelpSummary,
    steps: [copy.gmailHelpStep1, copy.gmailHelpStep2, copy.gmailHelpStep3, copy.gmailHelpStep4],
    tips: [copy.gmailHelpTip1, copy.gmailHelpTip2, copy.gmailHelpTip3]
  };
}

function outlookHelpFrom(copy: Text['remoteMailbox']): HelpBlock {
  return {
    title: copy.outlookTitle,
    summary: copy.outlookHelpSummary,
    steps: [copy.outlookHelpStep1, copy.outlookHelpStep2],
    tips: [copy.outlookHelpTip1, copy.outlookHelpTip2]
  };
}

export function localizeFamily(config: FamilyConfig, text: Text): LocalizedFamily {
  const copy = text.remoteMailbox;
  if (config.family === 'gmail') {
    return {
      ...config,
      pageTitle: copy.gmailTitle,
      pageDescription: copy.gmailDesc,
      emptyLabel: copy.gmailEmpty,
      secretLabel: () => copy.secretAppPassword,
      help: gmailHelpFrom(copy),
      providers: [
        { value: 'gmail_imap', label: copy.providerGmailImap, hint: copy.providerGmailImapHint },
        {
          value: 'generic_imap',
          label: copy.providerGenericImap,
          hint: copy.providerGenericImapHint,
          advanced: true
        }
      ]
    };
  }
  return {
    ...config,
    pageTitle: copy.outlookTitle,
    pageDescription: copy.outlookDesc,
    emptyLabel: copy.outlookEmpty,
    secretLabel: () => copy.secretRefreshToken,
    help: outlookHelpFrom(copy),
    providers: [
      { value: 'microsoft_graph', label: copy.providerGraph, hint: copy.providerGraphHint },
      { value: 'microsoft_imap', label: copy.providerMsImap, hint: copy.providerMsImapHint }
    ]
  };
}

export const gmailFamilyConfig: FamilyConfig = {
  family: 'gmail',
  providers: gmailProviders,
  defaultProvider: 'gmail_imap' satisfies ProviderKind,
  addressPlaceholder: 'you@gmail.com',
  supportsCredentialsUpdate: false
};

export const outlookFamilyConfig: FamilyConfig = {
  family: 'outlook',
  providers: outlookProviders,
  defaultProvider: 'microsoft_graph' satisfies ProviderKind,
  addressPlaceholder: 'you@outlook.com',
  supportsCredentialsUpdate: true
};

export function familyConfigOf(family: RemoteFamily): FamilyConfig {
  return family === 'gmail' ? gmailFamilyConfig : outlookFamilyConfig;
}
