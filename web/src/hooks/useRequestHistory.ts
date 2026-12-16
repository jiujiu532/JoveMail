import { useCallback, useEffect, useState } from "react";

export type HistoryEntry = {
  id: string;
  timestamp: number;
  endpointKey: string;
  apiBase: string;
  requestPath: string;
  queryString: string;
  requestBody: string;
  status?: number;
  statusText?: string;
  responsePreview?: string;
  duration?: number;
};

const STORAGE_KEY = "jovemail.apiExplorerHistory";
const LEGACY_STORAGE_KEY = "jovemail_api_explorer_history";
const MAX_ENTRIES = 30;
const REDACTED = "[REDACTED]";

const EXACT_SENSITIVE_KEYS = new Set([
  "plain_key",
  "plainkey",
  "access_key",
  "accesskey",
  "api_key",
  "apikey",
  "x_api_key",
  "password",
  "passwd",
  "secret",
  "refresh_token",
  "refreshtoken",
  "client_secret",
  "clientsecret",
  "access_token",
  "accesstoken",
  "id_token",
  "idtoken",
  "token",
  "authorization",
  "private_key",
  "privatekey",
  "key",
  "access_url",
  "share_url",
]);

function isSensitiveKey(rawKey: string): boolean {
  const normalized = rawKey
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!normalized) return false;
  if (
    normalized.startsWith("has_") ||
    normalized.startsWith("is_") ||
    normalized.endsWith("_count") ||
    normalized.endsWith("_at") ||
    normalized.endsWith("_length") ||
    normalized === "key_prefix" ||
    normalized === "token_prefix" ||
    normalized === "token_type"
  ) {
    return false;
  }
  if (EXACT_SENSITIVE_KEYS.has(normalized)) return true;
  return (
    normalized.endsWith("_password") ||
    normalized.endsWith("_secret") ||
    normalized.endsWith("_token") ||
    normalized.endsWith("_plain_key") ||
    normalized.endsWith("_access_key") ||
    normalized.endsWith("_api_key")
  );
}

// 脱敏自由文本中的明文密钥、分享密钥与认证头（如 X-API-Key / Bearer / key-jovemail-* / sharekey-jovemail-* / ?key=...）。
function redactInlineSecrets(input: string): string {
  return input
    .replace(/(?:share)?key-jovemail-[A-Za-z0-9_-]+/gi, REDACTED)
    .replace(/([?&#](?:key|access_key|api_key|token)=)([^&#\s"',}]+)/gi, `$1${REDACTED}`)
    .replace(/(x-api-key\s*:\s*)([^\r\n,;]+)/gi, `$1${REDACTED}`)
    .replace(/(authorization\s*:\s*(?:bearer\s+)?)([^\r\n,;]+)/gi, `$1${REDACTED}`)
    .replace(/(\bbearer\s+)([A-Za-z0-9._~+/-]+=*)/gi, `$1${REDACTED}`);
}

function redactJsonValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactInlineSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactJsonValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const lowered = key.trim().toLowerCase();
      if (lowered === "key_prefix" || lowered === "token_prefix") {
        // 密钥/分享前缀仅用于标识，不含完整明文，予以保留。
        out[key] = item;
      } else if (isSensitiveKey(key) && item !== null && item !== undefined && item !== "") {
        out[key] = typeof item === "object" ? redactJsonValue(item) : REDACTED;
      } else {
        out[key] = redactJsonValue(item);
      }
    }
    return out;
  }
  return value;
}

// 持久化前脱敏请求体或响应预览：优先按 JSON 结构递归脱敏，截断或非 JSON 文本回退正则兜底。
export function redactHistoryText(raw: string): string {
  if (!raw) return raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      const redacted = redactJsonValue(parsed);
      return raw.includes("\n") ? JSON.stringify(redacted, null, 2) : JSON.stringify(redacted);
    } catch {
      // 响应预览可能因截断导致 JSON 不完整，继续走下方文本脱敏兜底。
    }
  }
  // 截断或非 JSON 文本：先保护 key_prefix / token_prefix，再脱敏其余敏感字段与内联明文。
  const preservedPrefixes: string[] = [];
  let text = raw.replace(
    /"(key_prefix|token_prefix)"\s*:\s*"((?:[^"\\]|\\.)*)"/gi,
    (match) => {
      const idx = preservedPrefixes.push(match) - 1;
      return `__JOVEMAIL_PREFIX_PLACEHOLDER_${idx}__`;
    }
  );
  text = text.replace(
    /"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g,
    (match, key: string, val: string) => {
      if (isSensitiveKey(key) && val.length > 0) {
        return `"${key}": "${REDACTED}"`;
      }
      return match;
    }
  );
  // 处理响应预览在敏感字段值中间被 slice 截断的尾部未闭合字符串。
  text = text.replace(
    /"((?:[^"\\]|\\.)*)"\s*:\s*"([^"]*)$/,
    (match, key: string, val: string) => {
      if (isSensitiveKey(key) && val.length > 0) {
        return `"${key}": "${REDACTED}"`;
      }
      return match;
    }
  );
  text = redactInlineSecrets(text);
  return text.replace(/__JOVEMAIL_PREFIX_PLACEHOLDER_(\d+)__/g, (_, index) => preservedPrefixes[Number(index)] ?? "");
}

export function redactQueryString(query: string): string {
  if (!query.trim()) return query;
  const hasLeadingQuestion = query.startsWith("?");
  const body = hasLeadingQuestion ? query.slice(1) : query;
  const redacted = body
    .split("&")
    .map((part) => {
      if (!part) return part;
      const eq = part.indexOf("=");
      if (eq === -1) return redactInlineSecrets(part);
      const rawKey = part.slice(0, eq);
      const rawVal = part.slice(eq + 1);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // 保留原键名继续判断
      }
      if (isSensitiveKey(decodedKey) && rawVal.length > 0) {
        return `${rawKey}=${REDACTED}`;
      }
      let decodedVal = rawVal;
      try {
        decodedVal = decodeURIComponent(rawVal);
      } catch {
        // 保留原值继续判断
      }
      const cleanedVal = redactInlineSecrets(decodedVal);
      if (cleanedVal !== decodedVal) {
        return `${rawKey}=${encodeURIComponent(cleanedVal)}`;
      }
      return part;
    })
    .join("&");
  return hasLeadingQuestion ? `?${redacted}` : redacted;
}

function redactRequestPath(path: string): string {
  if (!path) return path;
  const qIndex = path.indexOf("?");
  if (qIndex === -1) return redactInlineSecrets(path);
  return `${redactInlineSecrets(path.slice(0, qIndex))}?${redactQueryString(path.slice(qIndex + 1))}`;
}

export function clearStoredRequestHistory(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private or constrained browser contexts.
  }
}

function generateId(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitizeHistoryEntry(value: unknown): HistoryEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  const id = optionalString(entry.id);
  const endpointKey = optionalString(entry.endpointKey);
  const apiBase = optionalString(entry.apiBase);
  const requestPath = optionalString(entry.requestPath);
  const queryString = optionalString(entry.queryString);
  const requestBody = optionalString(entry.requestBody);
  if (!id || !endpointKey || apiBase === undefined || requestPath === undefined || queryString === undefined || requestBody === undefined) {
    return null;
  }
  const responsePreview = optionalString(entry.responsePreview);
  return {
    id,
    timestamp: optionalNumber(entry.timestamp) ?? Date.now(),
    endpointKey,
    apiBase: redactInlineSecrets(apiBase),
    requestPath: redactRequestPath(requestPath),
    queryString: redactQueryString(queryString),
    requestBody: redactHistoryText(requestBody),
    status: optionalNumber(entry.status),
    statusText: optionalString(entry.statusText),
    responsePreview: responsePreview !== undefined ? redactHistoryText(responsePreview) : undefined,
    duration: optionalNumber(entry.duration),
  };
}

function sanitizeHistory(entries: unknown[]): HistoryEntry[] {
  return entries
    .map(sanitizeHistoryEntry)
    .filter((entry): entry is HistoryEntry => Boolean(entry));
}

function migrateFromLegacy(): void {
  try {
    const legacyData = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!legacyData) return;
    if (localStorage.getItem(STORAGE_KEY)) {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      return;
    }
    localStorage.setItem(STORAGE_KEY, legacyData);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // 迁移失败静默忽略，旧数据保留
  }
}

function loadHistory(): HistoryEntry[] {
  migrateFromLegacy();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      localStorage.removeItem(STORAGE_KEY);
      return [];
    }
    return sanitizeHistory(parsed);
  } catch {
    localStorage.removeItem(STORAGE_KEY);
    return [];
  }
}

function saveHistory(entries: HistoryEntry[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitizeHistory(entries)));
    return true;
  } catch {
    return false;
  }
}

export function useRequestHistory() {
  const [history, setHistory] = useState<HistoryEntry[]>(loadHistory);
  const [storageError, setStorageError] = useState(false);

  useEffect(() => {
    setHistory(loadHistory());
  }, []);

  useEffect(() => {
    const ok = saveHistory(history);
    if (!ok) {
      setStorageError(true);
    } else {
      setStorageError(false);
    }
  }, [history]);

  const addEntry = useCallback(
    (entry: Omit<HistoryEntry, "id" | "timestamp">) => {
      const sanitized = sanitizeHistoryEntry({
        ...entry,
        id: generateId(),
        timestamp: Date.now(),
      });
      if (!sanitized) return;
      setHistory((prev) => {
        const updated = [sanitized, ...prev];
        if (updated.length > MAX_ENTRIES) {
          return updated.slice(0, MAX_ENTRIES);
        }
        return updated;
      });
    },
    []
  );

  const removeEntry = useCallback((id: string) => {
    setHistory((prev) => prev.filter((e) => e.id !== id));
  }, []);

  const clearHistory = useCallback(() => {
    setHistory([]);
  }, []);

  const restoreEntry = useCallback(
    (id: string): HistoryEntry | undefined => {
      return history.find((e) => e.id === id);
    },
    [history]
  );

  return {
    history,
    addEntry,
    removeEntry,
    clearHistory,
    restoreEntry,
    storageError,
  };
}
