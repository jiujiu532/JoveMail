/**
 * Convert uploaded .txt / .json content into the line-based import text
 * consumed by parseImportLines (email----credentials…).
 */
export function fileContentToImportText(raw: string, fileName: string): string {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return '';

  const lower = fileName.toLowerCase();
  const looksJson =
    lower.endsWith('.json') ||
    ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !trimmed.includes('----'));

  if (!looksJson) {
    return trimmed;
  }

  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    // JSON parse failed — treat as plain text (maybe misnamed .json with line format)
    return trimmed;
  }

  const lines = collectImportLines(data);
  if (lines.length > 0) return lines.join('\n');

  // Fallback: pretty-print string values only
  if (typeof data === 'string') return data.trim();
  return trimmed;
}

function collectImportLines(data: unknown): string[] {
  if (data == null) return [];

  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return [];
    // Multi-line string blob already in import format
    if (text.includes('\n') || text.includes('----')) {
      return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    return [text];
  }

  if (Array.isArray(data)) {
    return data.flatMap((item) => collectImportLines(item));
  }

  if (typeof data === 'object') {
    const record = data as Record<string, unknown>;

    // Common wrappers: { accounts: [...] }, { items: [...] }, { data: [...] }
    for (const key of ['accounts', 'items', 'data', 'list', 'rows', 'connections']) {
      if (Array.isArray(record[key])) {
        return collectImportLines(record[key]);
      }
    }

    const line = objectToImportLine(record);
    if (line) return [line];

    // Nested object bag — walk values
    return Object.values(record).flatMap((value) => collectImportLines(value));
  }

  return [];
}

function pickString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

/** Map a loose JSON object to one import line when possible. */
function objectToImportLine(record: Record<string, unknown>): string | null {
  const email = pickString(record, [
    'email',
    'address',
    'mail',
    'mailbox',
    'account',
    'user',
    'username'
  ]).toLowerCase();
  if (!email || !email.includes('@')) return null;

  const appPassword = pickString(record, [
    'app_password',
    'appPassword',
    'password',
    'secret',
    'pass',
    'imap_password'
  ]);
  const clientId = pickString(record, ['client_id', 'clientId', 'clientID', 'cid']);
  const refreshToken = pickString(record, [
    'refresh_token',
    'refreshToken',
    'token',
    'oauth_refresh',
    'rt'
  ]);

  // Prefer Outlook-shaped objects when client_id + refresh_token present
  if (clientId && refreshToken) {
    if (appPassword && appPassword !== refreshToken) {
      return `${email}----${appPassword}----${clientId}----${refreshToken}`;
    }
    return `${email}----${clientId}----${refreshToken}`;
  }

  // Gmail / generic secret line
  if (appPassword) {
    return `${email}----${appPassword}`;
  }

  // Already formatted line field
  const rawLine = pickString(record, ['line', 'raw', 'text', 'value']);
  if (rawLine.includes('----')) return rawLine;

  return null;
}

export function isSupportedImportFile(file: File): boolean {
  const name = file.name.toLowerCase();
  if (name.endsWith('.txt') || name.endsWith('.json') || name.endsWith('.csv')) return true;
  const type = (file.type || '').toLowerCase();
  return (
    type === 'text/plain' ||
    type === 'application/json' ||
    type === 'text/json' ||
    type === 'application/csv' ||
    type === 'text/csv' ||
    type === ''
  );
}
