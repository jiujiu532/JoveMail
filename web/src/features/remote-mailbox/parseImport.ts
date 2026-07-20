import { defaultScopesFor, isProviderAllowed, secretKindFor } from './familyConfig';
import type { CreateConnectionInput, ProviderKind, RemoteFamily } from './types';

export const REMOTE_BATCH_MAX = 50;

export type ParsedImportLine = {
  raw: string;
  input?: CreateConnectionInput;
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
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((raw) => {
      const parts = raw.split('----').map((part) => part.trim());
      if (parts.length < 2) {
        return { raw, error: '格式错误：至少需要 邮箱----凭据' };
      }
      const address = parts[0].toLowerCase();
      if (!address.includes('@')) {
        return { raw, error: '邮箱地址无效' };
      }

      if (family === 'gmail') {
        const secret = parts[1];
        if (!secret) return { raw, error: '缺少 App Password' };
        return {
          raw,
          input: {
            provider_kind: defaultProvider,
            address,
            secret,
            secret_kind: secretKindFor(defaultProvider)
          }
        };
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
        return { raw, error: 'Outlook 需要 邮箱----client_id----refresh_token' };
      }
      if (!clientId || !refreshToken) {
        return { raw, error: 'Outlook 需要 client_id 与 refresh_token' };
      }
      const provider: ProviderKind = 'microsoft_graph';
      if (!isProviderAllowed(family, provider)) {
        return { raw, error: 'Provider 不属于当前模块' };
      }
      return {
        raw,
        input: {
          provider_kind: provider,
          address,
          secret: refreshToken,
          secret_kind: 'oauth_refresh',
          client_id: clientId,
          scopes: defaultScopesFor(provider)
        }
      };
    });
}
