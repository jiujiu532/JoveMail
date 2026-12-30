import type { useText } from '../locales';

type Text = ReturnType<typeof useText>;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message.trim() : '';
}

export function dnsErrorMessage(error: unknown, text: Text) {
  const message = errorMessage(error);
  switch (message) {
    case 'provider must be cloudflare or spaceship':
      return text.dns.errors.providerInvalid;
    case 'display_name and secret are required':
      return text.dns.errors.displayNameSecretRequired;
    case 'email is required for cloudflare api_key auth':
      return text.dns.errors.emailRequired;
    case 'api_secret is required for spaceship':
      return text.dns.errors.apiSecretRequired;
    case 'secret encryption is unavailable':
      return text.dns.errors.secretUnavailable;
    case 'zone_id or zone_name is required':
      return text.dns.errors.zoneRequired;
    case 'zone_name is required':
      return text.dns.errors.zoneNameRequired;
    case 'zone_id is required for cloudflare':
      return text.dns.errors.zoneIdRequired;
    case 'cannot preview deletes: failed to list current DNS records':
      return text.dns.errors.cannotPreviewDeletes;
    case 'invalid id':
      return text.dns.errors.invalidID;
    case 'change set not found':
      return text.dns.errors.changeSetNotFound;
    case 'provider not found':
      return text.dns.errors.providerNotFound;
    case 'change set contains unsupported operation':
      return text.dns.errors.unsupportedOperation;
    case 'delete operation missing before record':
      return text.dns.errors.deleteMissingBefore;
    case 'change set contains deletes without allow_deletes/replace_mx authorization':
      return text.dns.errors.deletesUnauthorized;
    case 'replace_mx change set cannot delete non-MX records':
      return text.dns.errors.replaceMxNonMx;
    case 'missing zone_id/zone_name for apply':
      return text.dns.errors.missingZoneForApply;
    case 'provider request failed':
      return text.dns.errors.providerRequestFailed;
    case 'change set can no longer be applied; please preview again':
    case 'change set is already being applied or superseded; please preview again':
      return text.dns.errors.previewSuperseded;
    case 'confirm_token is required; please preview again':
    case 'invalid confirm_token; please preview again':
    case 'preview expired; please preview again':
      return text.dns.errors.previewExpired;
    case 'provider_account_id mismatch; please preview again':
    case 'zone_id mismatch; please preview again':
    case 'zone_name mismatch; please preview again':
      return text.dns.errors.previewContextMismatch;
    case 'delete confirmation is required for change sets with deletes':
      return text.dns.errors.deleteConfirmRequired;
    default:
      return message || text.dns.failed;
  }
}
