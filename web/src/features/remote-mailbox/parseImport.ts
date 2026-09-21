import { defaultScopesFor, isProviderAllowed, secretKindFor } from './familyConfig';
import type { CreateConnectionInput, ProviderKind, RemoteFamily } from './types';

export const REMOTE_BATCH_MAX = 50;

export type ImportErrorKey =
  | 'tooFewSegments'
  | 'invalidAddress'
  | 'gmailMissingSecret'
  | 'outlookNeedThreeParts'
  | 'outlookMissingSecrets'
  | 'providerNotAllowed';

export type ParsedImportLine = {
  /** 1-based line number in the pasted text (blank lines skipped). */
  line: number;
  raw: string;
  input?: CreateConnectionInput;
  errorKey?: ImportErrorKey;
  /** Fallback detail for tests/logs; UI renders from errorKey. */
  error?: string;
};

/**
 * Parse batch import lines.
 * Gmail: email----AppPassword
 * Outlook: email----client_id----refresh_token
 *          or email----password----client_id----refresh_token (password ignored; take last two)
 */
export function parseImportLines(
  text: string,
  family: RemoteFamily,
  defaultProvider: ProviderKind
): ParsedImportLine[] {
  const rows: ParsedImportLine[] = [];
  text.split(/\r?\n/).forEach((lineText, index) => {
    const raw = lineText.trim();
    if (!raw) return;
    const line: ParsedImportLine = { line: index + 1, raw };
    const parts = raw.split('----').map((part) => part.trim());
    if (parts.length < 2) {
      rows.push({ ...line, errorKey: 'tooFewSegments', error: '格式错误：至少需要 邮箱----凭据' });
      return;
    }
    const address = parts[0].toLowerCase();
    if (!address.includes('@')) {
      rows.push({ ...line, errorKey: 'invalidAddress', error: '邮箱地址无效' });
      return;
    }

    if (family === 'gmail') {
      const secret = parts[1];
      if (!secret) {
        rows.push({ ...line, errorKey: 'gmailMissingSecret', error: '缺少 App Password' });
        return;
      }
      rows.push({
        ...line,
        input: {
          provider_kind: defaultProvider,
          address,
          secret,
          secret_kind: secretKindFor(defaultProvider)
        }
      });
      return;
    }

    // Outlook fixed formats only — no length-based token guessing.
    let clientId: string;
    let refreshToken: string;
    if (parts.length >= 4) {
      clientId = parts[parts.length - 2];
      refreshToken = parts[parts.length - 1];
    } else if (parts.length === 3) {
      clientId = parts[1];
      refreshToken = parts[2];
    } else {
      rows.push({
        ...line,
        errorKey: 'outlookNeedThreeParts',
        error: 'Outlook 需要 邮箱----client_id----refresh_token'
      });
      return;
    }
    if (!clientId || !refreshToken) {
      rows.push({
        ...line,
        errorKey: 'outlookMissingSecrets',
        error: 'Outlook 需要 client_id 与 refresh_token'
      });
      return;
    }
    const provider: ProviderKind = 'microsoft_graph';
    if (!isProviderAllowed(family, provider)) {
      rows.push({ ...line, errorKey: 'providerNotAllowed', error: 'Provider 不属于当前模块' });
      return;
    }
    rows.push({
      ...line,
      input: {
        provider_kind: provider,
        address,
        secret: refreshToken,
        secret_kind: 'oauth_refresh',
        client_id: clientId,
        scopes: defaultScopesFor(provider)
      }
    });
  });
  return rows;
}
