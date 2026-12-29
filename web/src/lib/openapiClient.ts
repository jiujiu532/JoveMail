import createClient, { type Middleware } from 'openapi-fetch';

import {
  ApiError,
  CLIENT_VERSION_MISMATCH_CODE,
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  checkServerConsoleContract,
  createContractMismatchError,
  isConsoleContractMismatched,
  isContractMismatchExemptWritePath,
  markConsoleContractMismatch
} from '../api';
import type { components, paths } from '../types/generated';
import type {
  components as InternalComponents,
  paths as InternalPaths
} from '../types/internal.generated';

export type ApiPath = keyof paths;
export type ApiSchema<Name extends keyof components['schemas']> = components['schemas'][Name];
export type InternalApiPath = keyof InternalPaths;
export type InternalApiSchema<Name extends keyof InternalComponents['schemas']> =
  InternalComponents['schemas'][Name];

export const VERSION_CONFLICT_CODE = 'VERSION_CONFLICT';

export type SettingsVersionConflictData<TLatest = Record<string, unknown>> = {
  current_version: number;
  latest: TLatest;
};

type EnvelopeShape<TData> = {
  success: boolean;
  data: TData;
  error: string | null;
  code?: string;
};

export type EnvelopeData<TEnvelope> = TEnvelope extends EnvelopeShape<infer TData> ? TData : never;

export const openapiClient = createClient<paths>({
  baseUrl: ''
});

function isUnsafeMethod(method: string | undefined): boolean {
  const normalized = (method || 'GET').toUpperCase();
  return normalized === 'POST' || normalized === 'PUT' || normalized === 'PATCH' || normalized === 'DELETE';
}

const internalContractMiddleware: Middleware = {
  onRequest({ request }) {
    const pathname = new URL(request.url, resolveInternalBaseUrl()).pathname;
    // 客户端已进入同版失配态时，阻止所有受保护内部写提交以保护本地草稿，但保留登出/登录等免阻断路径。
    if (
      isConsoleContractMismatched() &&
      isUnsafeMethod(request.method) &&
      !isContractMismatchExemptWritePath(pathname)
    ) {
      throw createContractMismatchError();
    }
    if (!request.headers.has(CONSOLE_CONTRACT_HEADER)) {
      request.headers.set(CONSOLE_CONTRACT_HEADER, CONSOLE_CONTRACT_VERSION);
    }
    return request;
  }
};

function resolveInternalBaseUrl(): string {
  if (
    typeof window !== 'undefined' &&
    window.location?.origin &&
    window.location.origin !== 'null'
  ) {
    return window.location.origin;
  }
  return 'http://localhost';
}

export type CreateInternalOpenapiClientOptions = {
  baseUrl?: string;
  fetch?: (input: Request) => Promise<Response>;
};

/** 构造带相同控制台契约中间件的内部客户端实例（默认单例与联调测试共用同一套生成类型与拦截规则）。 */
export function createInternalOpenapiClient(options: CreateInternalOpenapiClientOptions = {}) {
  const client = createClient<InternalPaths>({
    baseUrl: options.baseUrl ?? resolveInternalBaseUrl(),
    credentials: 'same-origin',
    fetch: options.fetch ?? ((input) => globalThis.fetch(input))
  });
  client.use(internalContractMiddleware);
  return client;
}

/**
 * 面向控制台内部契约（web/src/types/internal.generated.ts）的强类型客户端：
 * - 自动附带 X-Console-Contract 版本头；
 * - 复用 api.ts 的同版失配阻断（409 CLIENT_VERSION_MISMATCH 绝不误判为配置版本冲突）；
 * - 完整透传后端 error.code 与 error.data（例如 409 VERSION_CONFLICT 附带的 current_version 与 latest）。
 */
export const internalOpenapiClient = createInternalOpenapiClient();

type OpenApiResult<TEnvelope extends EnvelopeShape<unknown>> = {
  data?: TEnvelope;
  error?: unknown;
  response: Response;
};

function buildOpenApiHeaders(apiKey?: string): HeadersInit | undefined {
  if (!apiKey) return undefined;
  return { 'X-API-Key': apiKey };
}

function unwrapOpenApiResult<TEnvelope extends EnvelopeShape<unknown>>(
  result: OpenApiResult<TEnvelope>
): EnvelopeData<TEnvelope> {
  if (result.error || !result.data) {
    throwOpenApiError(result.error, result.response);
  }
  return unwrapApiEnvelope(result.data);
}

/** 判断异常是否为受保护设置保存触发的 409 VERSION_CONFLICT（严格区分 409 CLIENT_VERSION_MISMATCH）。 */
export function isVersionConflictError<TLatest = Record<string, unknown>>(
  error: unknown
): error is ApiError & { code: typeof VERSION_CONFLICT_CODE; data: SettingsVersionConflictData<TLatest> } {
  if (!(error instanceof ApiError)) return false;
  if (error.httpStatus !== 409 || error.code !== VERSION_CONFLICT_CODE) return false;
  if (!error.data || typeof error.data !== 'object') return false;
  const candidate = error.data as { current_version?: unknown; latest?: unknown };
  return (
    typeof candidate.current_version === 'number' &&
    Number.isFinite(candidate.current_version) &&
    candidate.latest != null &&
    typeof candidate.latest === 'object'
  );
}

/** 解析内部契约请求结果，保留机器可读 code（含 VERSION_CONFLICT / CLIENT_VERSION_MISMATCH）与结构化 data。 */
export function unwrapInternalApiResult<TEnvelope extends EnvelopeShape<unknown>>(
  result: OpenApiResult<TEnvelope>
): EnvelopeData<TEnvelope> {
  if (!result.response.ok || result.error || !result.data) {
    throwInternalApiError(result.error, result.response);
  }
  if (!result.data.success) {
    const code = readEnvelopeCode(result.data);
    throw new ApiError(String(result.data.error || 'Request failed'), 422, {
      httpStatus: result.response.status,
      kind: 'business',
      code,
      error: result.data.error,
      data: result.data.data
    });
  }
  return result.data.data as EnvelopeData<TEnvelope>;
}

function throwInternalApiError(error: unknown, response?: Response): never {
  const status = response?.status ?? 0;
  const code = readEnvelopeCode(error);
  const data = readEnvelopeData(error);
  const message = readOpenApiErrorMessage(error, response);

  if (status === 409 && code === CLIENT_VERSION_MISMATCH_CODE) {
    markConsoleContractMismatch({
      clientVersion: CONSOLE_CONTRACT_VERSION,
      source: 'response'
    });
  }

  throw new ApiError(message, status, {
    httpStatus: status,
    kind: response ? 'http' : 'parse',
    code,
    error,
    data
  });
}

function readEnvelopeCode(payload: unknown): string | undefined {
  if (payload && typeof payload === 'object' && 'code' in payload) {
    const value = (payload as { code?: unknown }).code;
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function readEnvelopeData(payload: unknown): unknown {
  if (payload && typeof payload === 'object' && 'data' in payload) {
    return (payload as { data?: unknown }).data;
  }
  return undefined;
}

export async function getAvailableDomains(options: { apiKey?: string } = {}) {
  return unwrapOpenApiResult<ApiSchema<'EnvelopeAvailableDomains'>>(
    await openapiClient.GET('/api/domains/available', {
      headers: buildOpenApiHeaders(options.apiKey)
    })
  );
}

export async function getStats(signal?: AbortSignal) {
  return unwrapOpenApiResult<ApiSchema<'EnvelopeStats'>>(
    await openapiClient.GET('/api/stats', { signal })
  );
}

export async function getVersionInfo() {
  const data = unwrapOpenApiResult<ApiSchema<'EnvelopeVersion'>>(
    await openapiClient.GET('/api/version')
  );
  checkServerConsoleContract(data);
  return data;
}

export function unwrapApiEnvelope<TEnvelope extends EnvelopeShape<unknown>>(
  envelope: TEnvelope
): EnvelopeData<TEnvelope> {
  if (!envelope.success) {
    throw new ApiError(String(envelope.error || 'Request failed'), 422, {
      httpStatus: 200,
      kind: 'business',
      error: envelope.error
    });
  }
  return envelope.data as EnvelopeData<TEnvelope>;
}

export function throwOpenApiError(error: unknown, response?: Response): never {
  const message = readOpenApiErrorMessage(error, response);
  throw new ApiError(message, response?.status ?? 0, {
    httpStatus: response?.status ?? 0,
    kind: response ? 'http' : 'parse',
    error
  });
}

function readOpenApiErrorMessage(error: unknown, response?: Response): string {
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object' && 'error' in error) {
    const value = (error as { error?: unknown }).error;
    if (typeof value === 'string' && value.trim()) return value;
  }
  return response?.statusText || `HTTP ${response?.status ?? 0}`;
}
