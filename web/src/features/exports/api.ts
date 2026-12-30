import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  api,
  createContractMismatchError,
  isConsoleContractMismatched,
  markConsoleContractMismatch,
  type ApiEnvelope,
} from '../../api';
import type {
  ConsoleExportAccepted,
  ConsoleExportCreateRequest,
  ConsoleExportDownloadResult,
  ConsoleExportFileStatus,
  ConsoleExportPage,
  ConsoleExportRecord,
  ConsoleExportResource,
  ConsoleExportSide,
  ConsoleExportSubmitResult,
} from './types';

const DEFAULT_EXPORT_SUBMIT_TIMEOUT_MS = 60_000;
const DEFAULT_EXPORT_DOWNLOAD_TIMEOUT_MS = 60_000;
const REVOKE_OBJECT_URL_DELAY_MS = 1_000;
const MAX_FILENAME_LENGTH = 160;

const VALID_FILE_STATUSES = new Set<ConsoleExportFileStatus>([
  'ready',
  'expired',
  'revoked',
  'unavailable',
  'none',
]);

/** 生成单次导出提交的唯一幂等 request_id（优先使用 crypto.randomUUID）。 */
export function generateExportRequestId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `exp-${hex}`;
  }
  return `exp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** 清洗下载文件名，移除路径分隔符、控制字符与非法字符，避免路径穿越或畸形名称。 */
export function sanitizeDownloadFilename(rawName: string | null | undefined, fallback: string): string {
  const safeFallback = fallback.trim() || 'export.bin';
  if (!rawName) return safeFallback;

  // 仅保留路径末段
  const base = rawName.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  let cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"|?*]/g, '_').trim();
  cleaned = cleaned.replace(/^\.+/, '').replace(/\.+$/, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return safeFallback;
  }

  if (cleaned.length > MAX_FILENAME_LENGTH) {
    const dotIndex = cleaned.lastIndexOf('.');
    if (dotIndex > 0 && cleaned.length - dotIndex <= 12) {
      const ext = cleaned.slice(dotIndex);
      cleaned = `${cleaned.slice(0, MAX_FILENAME_LENGTH - ext.length)}${ext}`;
    } else {
      cleaned = cleaned.slice(0, MAX_FILENAME_LENGTH);
    }
  }
  return cleaned;
}

/**
 * 解析 `Content-Disposition` 响应头中的附件文件名：
 * 优先解析 RFC 5987 `filename*=UTF-8''...`，其次解析 `filename="..."` 或未加引号的 `filename=...`。
 */
export function parseContentDispositionFilename(
  headerValue: string | null | undefined,
  fallback: string
): string {
  if (!headerValue) {
    return sanitizeDownloadFilename(null, fallback);
  }

  // 1. 优先支持 RFC 5987 filename*=UTF-8''...
  const extMatch = headerValue.match(/filename\*\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  if (extMatch) {
    const rawExt = (extMatch[1] ?? extMatch[2] ?? '').trim();
    const parts = rawExt.split("''");
    const encodedValue = parts.length >= 2 ? parts.slice(1).join("''") : rawExt;
    try {
      const decoded = decodeURIComponent(encodedValue);
      return sanitizeDownloadFilename(decoded, fallback);
    } catch {
      return sanitizeDownloadFilename(encodedValue, fallback);
    }
  }

  // 2. 回退支持标准 quoted filename="..."（处理转义双引号）
  const quotedMatch = headerValue.match(/filename\s*=\s*"((?:\\.|[^"\\])*)"/i);
  if (quotedMatch) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, '$1');
    return sanitizeDownloadFilename(unescaped, fallback);
  }

  // 3. 回退支持未加引号的 filename=...
  const bareMatch = headerValue.match(/filename\s*=\s*([^;\s]+)/i);
  if (bareMatch) {
    return sanitizeDownloadFilename(bareMatch[1], fallback);
  }

  return sanitizeDownloadFilename(null, fallback);
}

/**
 * 通过 Blob ObjectURL + 临时 `<a download>` 触发浏览器受控附件下载，并异步释放 URL。
 * 严禁使用 `window.open` 或暴露可绕过鉴权的长期直链。
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const safeName = sanitizeDownloadFilename(filename, 'export.bin');
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = safeName;
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, REVOKE_OBJECT_URL_DELAY_MS);
  }
}

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  return /(?:^|;)\s*application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(contentType);
}

function exportsEndpointBase(side: ConsoleExportSide): string {
  return side === 'admin' ? '/api/admin/exports' : '/api/app/exports';
}

function abortWithReason(controller: AbortController, reason: unknown): void {
  try {
    controller.abort(reason);
  } catch {
    controller.abort();
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  callerSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId =
    timeoutMs > 0
      ? window.setTimeout(() => {
          timedOut = true;
          abortWithReason(controller, new DOMException('Request timed out', 'TimeoutError'));
        }, timeoutMs)
      : undefined;

  const onCallerAbort = () => {
    abortWithReason(
      controller,
      callerSignal?.reason || new DOMException('Request aborted', 'AbortError')
    );
  };

  if (callerSignal?.aborted) {
    onCallerAbort();
  } else {
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      credentials: 'same-origin',
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError('Request timed out', 408, {
        httpStatus: 408,
        kind: 'timeout',
        error: err,
      });
    }
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new ApiError('Request aborted', 0, {
        httpStatus: 0,
        kind: 'abort',
        error: err,
      });
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    if (timeoutId !== undefined) {
      window.clearTimeout(timeoutId);
    }
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

async function throwResponseApiError(response: Response): Promise<never> {
  let raw: string;
  try {
    raw = await response.text();
  } catch {
    raw = '';
  }

  let envelope: Partial<ApiEnvelope<unknown>> | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') {
        envelope = parsed as Partial<ApiEnvelope<unknown>>;
      }
    } catch {
      envelope = null;
    }
  }

  if (response.status === 409 && envelope?.code === CLIENT_VERSION_MISMATCH_CODE) {
    markConsoleContractMismatch({
      clientVersion: CONSOLE_CONTRACT_VERSION,
      source: 'response',
    });
  }

  const fallbackText = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const message =
    envelope && envelope.error != null && String(envelope.error).trim()
      ? String(envelope.error)
      : fallbackText
        ? `Request failed (HTTP ${response.status}): ${fallbackText.slice(0, 140)}`
        : response.statusText || `HTTP ${response.status}`;

  throw new ApiError(message, response.status, {
    httpStatus: response.status,
    kind: 'http',
    code: typeof envelope?.code === 'string' ? envelope.code : undefined,
    error: envelope?.error,
    data: envelope?.data,
  });
}

function parseEnvelopePayload<T>(raw: string, status: number, path: string): ApiEnvelope<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(`API ${path} returned invalid JSON content`, status, {
      httpStatus: status,
      kind: 'parse',
    });
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('success' in parsed) ||
    typeof (parsed as { success?: unknown }).success !== 'boolean'
  ) {
    throw new ApiError(`API ${path} returned unexpected response envelope`, status, {
      httpStatus: status,
      kind: 'parse',
    });
  }
  return parsed as ApiEnvelope<T>;
}

export type SubmitConsoleExportInput = Omit<ConsoleExportCreateRequest, 'request_id'> & {
  request_id?: string;
};

export type SubmitConsoleExportOptions = {
  signal?: AbortSignal;
  timeout?: number;
};

/**
 * 提交统一快照导出请求并按服务端响应自动分流：
 * - HTTP `200` 且 `Content-Type` 非 JSON：视为二进制附件直下，触发 Blob 下载，返回 `{ mode: 'sync', ... }`；
 * - HTTP `202` JSON 信封：视为异步快照导出已受理，返回 `{ mode: 'async', accepted }`；
 * - HTTP `409 CLIENT_VERSION_MISMATCH`：触发全局 `markConsoleContractMismatch` 并抛出 `ApiError`。
 * - `scope_mode === 'matching'` 时绝不发送 `selected_ids`。
 */
export async function submitConsoleExport(
  side: ConsoleExportSide,
  input: SubmitConsoleExportInput,
  options: SubmitConsoleExportOptions = {}
): Promise<ConsoleExportSubmitResult> {
  if (isConsoleContractMismatched()) {
    throw createContractMismatchError();
  }

  const columns = input.columns.map((col) => col.trim()).filter(Boolean);
  if (columns.length === 0) {
    throw new ApiError('At least one visible exportable column is required', 400, {
      httpStatus: 400,
      kind: 'business',
    });
  }

  const requestId = input.request_id?.trim() || generateExportRequestId();
  const payload: ConsoleExportCreateRequest = {
    resource: input.resource,
    scope_mode: input.scope_mode,
    columns,
    format: input.format,
    request_id: requestId,
  };

  if (input.filters && Object.keys(input.filters).length > 0) {
    payload.filters = input.filters;
  }
  if (typeof input.page === 'number' && Number.isFinite(input.page)) {
    payload.page = input.page;
  }
  if (typeof input.per_page === 'number' && Number.isFinite(input.per_page)) {
    payload.per_page = input.per_page;
  }
  if (input.sort && input.sort.trim()) {
    payload.sort = input.sort.trim();
  }
  if (input.direction === 'asc' || input.direction === 'desc') {
    payload.direction = input.direction;
  }
  // matching 范围绝不携带 selected_ids，防止前后端范围语义混淆
  if (input.scope_mode === 'selected' && Array.isArray(input.selected_ids)) {
    payload.selected_ids = Array.from(
      new Set(input.selected_ids.map((id) => String(id).trim()).filter(Boolean))
    );
  }

  const endpoint = exportsEndpointBase(side);
  const response = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CONSOLE_CONTRACT_HEADER]: CONSOLE_CONTRACT_VERSION,
      },
      body: JSON.stringify(payload),
    },
    options.timeout ?? DEFAULT_EXPORT_SUBMIT_TIMEOUT_MS,
    options.signal
  );

  if (!response.ok) {
    await throwResponseApiError(response);
  }

  const contentType = response.headers.get('Content-Type');
  if (response.status === 200 && !isJsonContentType(contentType)) {
    const blob = await response.blob();
    const fallbackFilename = `${input.resource}.${input.format}`;
    const filename = parseContentDispositionFilename(
      response.headers.get('Content-Disposition'),
      fallbackFilename
    );
    triggerBlobDownload(blob, filename);
    return {
      mode: 'sync',
      filename,
      contentType: contentType || 'application/octet-stream',
      sizeBytes: blob.size,
    };
  }

  const raw = await response.text();
  const envelope = parseEnvelopePayload<ConsoleExportAccepted>(raw, response.status, endpoint);
  if (!envelope.success) {
    if (response.status === 409 && envelope.code === CLIENT_VERSION_MISMATCH_CODE) {
      markConsoleContractMismatch({
        clientVersion: CONSOLE_CONTRACT_VERSION,
        source: 'response',
      });
    }
    throw new ApiError(String(envelope.error || 'Export request rejected'), 422, {
      httpStatus: response.status,
      kind: 'business',
      code: envelope.code,
      error: envelope.error,
      data: envelope.data,
    });
  }

  if (
    !envelope.data ||
    typeof envelope.data !== 'object' ||
    typeof envelope.data.export_id !== 'string' ||
    typeof envelope.data.task_ref !== 'string'
  ) {
    throw new ApiError(`API ${endpoint} returned malformed export acceptance payload`, response.status, {
      httpStatus: response.status,
      kind: 'parse',
    });
  }

  return {
    mode: 'async',
    accepted: envelope.data,
  };
}

export type ListConsoleExportsParams = {
  resource?: ConsoleExportResource;
  page?: number;
  perPage?: number;
};

function normalizeExportRecord(record: ConsoleExportRecord): ConsoleExportRecord {
  const fileStatus: ConsoleExportFileStatus = VALID_FILE_STATUSES.has(record.file_status)
    ? record.file_status
    : 'none';
  const sizeBytes =
    typeof record.artifact_size_bytes === 'number'
      ? record.artifact_size_bytes
      : typeof record.file_size_bytes === 'number'
        ? record.file_size_bytes
        : undefined;

  return {
    ...record,
    file_status: fileStatus,
    artifact_size_bytes: sizeBytes,
    completed_at: record.completed_at ?? record.finished_at ?? null,
    downloadable: Boolean(record.downloadable),
  };
}

/** 分页查询本人已发起的快照导出记录（支持按规范 resource 筛选）。 */
export async function listConsoleExports(
  side: ConsoleExportSide,
  params: ListConsoleExportsParams = {},
  signal?: AbortSignal
): Promise<ConsoleExportPage> {
  const search = new URLSearchParams();
  if (params.resource) {
    search.set('resource', params.resource);
  }
  search.set('page', String(Math.max(1, Math.floor(params.page || 1))));
  search.set('per_page', String(Math.max(1, Math.floor(params.perPage || 20))));

  const data = await api<ConsoleExportPage>(`${exportsEndpointBase(side)}?${search.toString()}`, {
    signal,
  });

  return {
    ...data,
    items: Array.isArray(data.items) ? data.items.map(normalizeExportRecord) : [],
  };
}

export type DownloadConsoleExportOptions = {
  fallbackFilename?: string;
  signal?: AbortSignal;
  timeout?: number;
};

/**
 * 通过同源会话受控下载已发布的导出成品文件：
 * - HTTP `200` 二进制流：解析 `Content-Disposition` 并以 Blob ObjectURL 触发下载；
 * - HTTP `410` 已过期 / `403` / `404` 无权或已撤权：抛出保留精确 `status` 与 `code` 的 `ApiError`。
 */
export async function downloadConsoleExport(
  side: ConsoleExportSide,
  exportId: string,
  options: DownloadConsoleExportOptions = {}
): Promise<ConsoleExportDownloadResult> {
  const endpoint = `${exportsEndpointBase(side)}/${encodeURIComponent(exportId)}/download`;
  const response = await fetchWithTimeout(
    endpoint,
    {
      method: 'GET',
      headers: {
        [CONSOLE_CONTRACT_HEADER]: CONSOLE_CONTRACT_VERSION,
      },
    },
    options.timeout ?? DEFAULT_EXPORT_DOWNLOAD_TIMEOUT_MS,
    options.signal
  );

  if (!response.ok) {
    await throwResponseApiError(response);
  }

  const contentType = response.headers.get('Content-Type');
  if (isJsonContentType(contentType)) {
    const raw = await response.text();
    const envelope = parseEnvelopePayload<unknown>(raw, response.status, endpoint);
    throw new ApiError(
      String(envelope.error || 'Unexpected JSON response when downloading export file'),
      response.status === 200 ? 422 : response.status,
      {
        httpStatus: response.status,
        kind: 'business',
        code: envelope.code,
        error: envelope.error,
      }
    );
  }

  const blob = await response.blob();
  const filename = parseContentDispositionFilename(
    response.headers.get('Content-Disposition'),
    options.fallbackFilename || `export-${exportId}`
  );
  triggerBlobDownload(blob, filename);

  return {
    filename,
    contentType: contentType || 'application/octet-stream',
    sizeBytes: blob.size,
  };
}
