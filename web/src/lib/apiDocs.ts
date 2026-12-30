import type { InstallStatus } from '../api';
import { currentText } from '../locales';
import type { Language } from '../store';
import { localizeEndpointTitles } from './apiDocsTitles';

export const API_DOCS_MD_PATH = '/api/docs.md';
export const API_SKILL_MD_PATH = '/api/skill.md';
export const API_OPENAPI_JSON_PATH = '/api/openapi.json';
export const API_OPENAPI_YAML_PATH = '/api/openapi.yaml';

export type DocAuth = 'public' | 'apiKey' | 'session';
export type DocMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type DocEndpoint = {
  method: DocMethod;
  path: string;
  auth: DocAuth;
  requestPath: string;
  queryTemplate?: string;
  bodyTemplate?: string;
  dangerous?: boolean;
  zhTitle?: string;
  zhDesc?: string;
  enTitle: string;
  enDesc: string;
};

/** 接口速查展示分组（纯 UI，不改后端契约） */
export type DocResourceGroup =
  | 'domains'
  | 'mailboxes'
  | 'emails'
  | 'remote-mail'
  | 'remote-connections'
  | 'share'
  | 'webhooks'
  | 'api-keys'
  | 'extractor'
  | 'dns'
  | 'auth'
  | 'admin'
  | 'meta'
  | 'other';

export const DOC_RESOURCE_GROUP_ORDER: DocResourceGroup[] = [
  'emails',
  'mailboxes',
  'domains',
  'remote-mail',
  'remote-connections',
  'share',
  'webhooks',
  'api-keys',
  'extractor',
  'dns',
  'auth',
  'admin',
  'meta',
  'other'
];

type OpenAPIFrontendOperation = {
  method?: string;
  path?: string;
  auth?: string;
  requestPath?: string;
  queryTemplate?: string;
  bodyTemplate?: string;
  dangerous?: boolean;
  title?: string;
  description?: string;
};

type OpenAPIOperation = {
  summary?: string;
  description?: string;
  parameters?: Array<{
    name?: string;
    in?: string;
    required?: boolean;
    example?: unknown;
  }>;
  'x-jovemail-auth'?: string;
};

export type OpenAPIPathItem = Partial<Record<string, OpenAPIOperation>>;

export type OpenAPIDocument = {
  paths?: Record<string, OpenAPIPathItem>;
  'x-jovemail-frontend'?: OpenAPIFrontendOperation[];
};

// Generated fallback snapshot from internal/apispec.FrontendProjection.
// The live /api/openapi.json projection is used when available.
const GENERATED_FRONTEND_PROJECTION: OpenAPIFrontendOperation[] = [
  { method: 'GET', path: '/api/docs.md', auth: 'public', requestPath: '/api/docs.md', title: 'Markdown 文档', description: '读取适合 AI 阅读的 Markdown API 参考。' },
  { method: 'GET', path: '/api/domains/available', auth: 'apiKey', requestPath: '/api/domains/available', title: '可用域名', description: '列出公共域名和当前 API Key 可访问的私有域名。' },
  { method: 'DELETE', path: '/api/email/:id', auth: 'apiKey', requestPath: '/api/email/msg-uuid', dangerous: true, title: '删除邮件', description: '删除当前 API Key 可访问的一封邮件。' },
  { method: 'GET', path: '/api/email/:id', auth: 'apiKey', requestPath: '/api/email/msg-uuid', title: '读取邮件', description: '读取一封邮件的正文、邮件头、已读状态和附件元数据。' },
  { method: 'PATCH', path: '/api/email/:id/read', auth: 'apiKey', requestPath: '/api/email/msg-uuid/read', title: '标记已读', description: '将一封邮件标记为已读。' },
  { method: 'GET', path: '/api/emails', auth: 'apiKey', requestPath: '/api/emails', queryTemplate: 'email=verify@example.com&page=1&per_page=20', title: '邮件列表', description: '列出邮箱邮件，不会自动标记已读。' },
  { method: 'DELETE', path: '/api/emails/clear', auth: 'apiKey', requestPath: '/api/emails/clear', queryTemplate: 'email=verify@example.com&mailbox_id=45', dangerous: true, title: '清空收件箱', description: '只删邮件，保留邮箱。请填入确认时的邮箱 ID，私域泛收填 0。ID 不符时返回 409。API Key 省略 ID 时按当前地址清空。' },
  { method: 'GET', path: '/api/emails/next', auth: 'apiKey', requestPath: '/api/emails/next', queryTemplate: 'email=verify@example.com', title: '下一封未读邮件', description: '轮询最新未读邮件，并自动标记为已读。' },
  { method: 'POST', path: '/api/generate-email', auth: 'apiKey', requestPath: '/api/generate-email', bodyTemplate: '{\n  "prefix": "verify",\n  "domain": "",\n  "address_type": "root",\n  "subdomain": "",\n  "share": false\n}', title: '生成邮箱', description: '创建普通邮箱或泛子域邮箱，可同时生成带访问 key 的一次性分享 URL。' },
  { method: 'GET', path: '/api/health', auth: 'public', requestPath: '/api/health', title: '健康状态', description: '检查 API 服务是否可访问。' },
  { method: 'DELETE', path: '/api/mailboxes/:id', auth: 'apiKey', requestPath: '/api/mailboxes/45', dangerous: true, title: '删除邮箱', description: '删除一个邮箱记录及其已存储邮件。' },
  { method: 'GET', path: '/api/mailboxes', auth: 'apiKey', requestPath: '/api/mailboxes', queryTemplate: 'page=1&per_page=20', title: '邮箱列表', description: '列出 API Key 拥有者创建的邮箱。' },
  { method: 'GET', path: '/api/openapi.json', auth: 'public', requestPath: '/api/openapi.json', title: 'OpenAPI JSON', description: '读取机器可读的 OpenAPI 文档。' },
  { method: 'GET', path: '/api/openapi.yaml', auth: 'public', requestPath: '/api/openapi.yaml', title: 'OpenAPI YAML', description: '读取 YAML 格式的机器可读 OpenAPI 文档。' },
  { method: 'GET', path: '/api/shared/:token', auth: 'public', requestPath: '/api/shared/share-jovemail_xxx', queryTemplate: 'key=sharekey-jovemail_xxx', title: '读取分享邮箱', description: '打开分享 token；邮箱分享使用 share key 访问。' },
  { method: 'GET', path: '/api/shared/:token/messages', auth: 'public', requestPath: '/api/shared/share-jovemail_xxx/messages', queryTemplate: 'key=sharekey-jovemail_xxx&page=1&per_page=20', title: '分享邮箱邮件列表', description: '列出带 share key 的邮箱分享中的邮件。' },
  { method: 'GET', path: '/api/shared/:token/messages/:message_id', auth: 'public', requestPath: '/api/shared/share-jovemail_xxx/messages/msg-uuid', queryTemplate: 'key=sharekey-jovemail_xxx', title: '读取分享邮箱邮件', description: '从带 share key 的邮箱分享中读取一封邮件。' },
  { method: 'GET', path: '/api/skill.md', auth: 'public', requestPath: '/api/skill.md', title: 'Skill 指南', description: '读取 AI 助手 Skill 使用说明。' },
  { method: 'GET', path: '/api/stats', auth: 'apiKey', requestPath: '/api/stats', title: '统计信息', description: '获取 API Key 拥有者可见的统计数据。' },
  { method: 'GET', path: '/api/version', auth: 'public', requestPath: '/api/version', title: '版本信息', description: '读取服务版本元数据。' }
];

export const API_DOC_ENDPOINTS_FALLBACK = endpointsFromProjection(GENERATED_FRONTEND_PROJECTION, {
  includeSession: false
});

export async function fetchOpenAPIDocument(signal?: AbortSignal): Promise<OpenAPIDocument> {
  const response = await fetch(API_OPENAPI_JSON_PATH, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal
  });
  if (!response.ok) throw new Error(response.statusText);
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error('openapi endpoint did not return json');
  }
  return response.json();
}

function isRestrictedInternalDocPath(path: string): boolean {
  const normalized = normalizePathTemplate(path).toLowerCase();
  return (
    normalized === '/api/admin' ||
    normalized.startsWith('/api/admin/') ||
    normalized === '/api/app' ||
    normalized.startsWith('/api/app/')
  );
}

/**
 * 试调工作台专用端点列表：双重防御——过滤 session 且显式排除 /api/admin* 与 /api/app/*。
 * 防止「仅网页会话」与后台内部管理接口出现在可发起真实 X-API-Key 请求的下拉框里。
 */
export function docEndpointsFromOpenAPI(spec?: OpenAPIDocument | null): DocEndpoint[] {
  const projection = endpointsFromProjection(spec?.['x-jovemail-frontend'] || [], {
    includeSession: false,
    excludeInternalPaths: true
  });
  if (projection.length > 0) return projection;
  const derived = deriveEndpointsFromPaths(spec, {
    includeSession: false,
    excludeInternalPaths: true
  });
  if (derived.length > 0) return derived;
  return API_DOC_ENDPOINTS_FALLBACK;
}

/**
 * 官网公开文档（P03 `/docs`）参考表专用端点列表：
 * 仅保留公开元数据、公开分享与允许的 API Key 自动化接口，严格排除 /api/admin*、/api/app/* 及 session-only 管理接口。
 */
export function publicDocEndpointsFromOpenAPI(spec?: OpenAPIDocument | null): DocEndpoint[] {
  const projection = endpointsFromProjection(spec?.['x-jovemail-frontend'] || [], {
    includeSession: false,
    excludeInternalPaths: true
  });
  const derived = deriveEndpointsFromPaths(spec, {
    includeSession: false,
    excludeInternalPaths: true
  });
  const merged = mergeDocEndpoints(projection, derived);
  if (merged.length > 0) return merged;
  return API_DOC_ENDPOINTS_FALLBACK;
}

/**
 * 全量端点投影（兼容旧调用方）：包含公开 / API Key / session 端点。
 * 与 `docEndpointsFromOpenAPI` 和 `publicDocEndpointsFromOpenAPI` 刻意分离。
 */
export function allDocEndpointsFromOpenAPI(spec?: OpenAPIDocument | null): DocEndpoint[] {
  const projection = endpointsFromProjection(spec?.['x-jovemail-frontend'] || [], {
    includeSession: true,
    excludeInternalPaths: false
  });
  const derived = deriveEndpointsFromPaths(spec, {
    includeSession: true,
    excludeInternalPaths: false
  });
  const merged = mergeDocEndpoints(projection, derived);
  if (merged.length > 0) return merged;
  return endpointsFromProjection(GENERATED_FRONTEND_PROJECTION, {
    includeSession: true,
    excludeInternalPaths: false
  });
}

export function resourceGroup(path: string): DocResourceGroup {
  const normalized = normalizePathTemplate(path);
  if (
    normalized.startsWith('/api/docs') ||
    normalized.startsWith('/api/skill') ||
    normalized.startsWith('/api/openapi') ||
    normalized === '/api/health' ||
    normalized === '/api/version' ||
    normalized === '/api/stats'
  ) {
    return 'meta';
  }
  if (normalized.startsWith('/api/admin')) return 'admin';
  if (
    normalized.startsWith('/api/auth') ||
    normalized.startsWith('/api/passkeys') ||
    normalized.startsWith('/api/oauth') ||
    normalized.startsWith('/api/user/') ||
    normalized === '/api/me'
  ) {
    return 'auth';
  }
  if (normalized.startsWith('/api/dns')) return 'dns';
  if (normalized.startsWith('/api/api-keys') || normalized.startsWith('/api/api_keys')) return 'api-keys';
  if (normalized.startsWith('/api/webhooks')) return 'webhooks';
  if (normalized.startsWith('/api/extractor-rules') || normalized.startsWith('/api/messages/')) return 'extractor';
  if (normalized.startsWith('/api/share-links') || normalized.startsWith('/api/shared/')) return 'share';
  if (normalized.startsWith('/api/remote-mail')) return 'remote-mail';
  if (
    normalized.startsWith('/api/remote-connections') ||
    normalized.startsWith('/api/remote-connection-groups') ||
    normalized.startsWith('/api/remote-connection-tags')
  ) {
    return 'remote-connections';
  }
  if (normalized.startsWith('/api/domains') || normalized.startsWith('/api/domain')) return 'domains';
  if (normalized.startsWith('/api/mailboxes') || normalized === '/api/generate-email') return 'mailboxes';
  if (
    normalized.startsWith('/api/emails') ||
    normalized.startsWith('/api/email/') ||
    normalized === '/api/email'
  ) {
    return 'emails';
  }
  return 'other';
}

export function resourceGroupLabel(group: DocResourceGroup, language: Language = 'zh-CN') {
  const zh: Record<DocResourceGroup, string> = {
    emails: '邮件',
    mailboxes: '邮箱',
    domains: '域名',
    'remote-mail': '远程邮件自动化',
    'remote-connections': '远程连接管理',
    share: '分享',
    webhooks: 'Webhook',
    'api-keys': 'API Key',
    extractor: '提取规则',
    dns: 'DNS',
    auth: '登录与会话',
    admin: '管理员',
    meta: '公开元数据',
    other: '其他'
  };
  const en: Record<DocResourceGroup, string> = {
    emails: 'Emails',
    mailboxes: 'Mailboxes',
    domains: 'Domains',
    'remote-mail': 'Remote mail automation',
    'remote-connections': 'Remote connection management',
    share: 'Sharing',
    webhooks: 'Webhooks',
    'api-keys': 'API keys',
    extractor: 'Extractor rules',
    dns: 'DNS',
    auth: 'Auth & session',
    admin: 'Admin',
    meta: 'Public metadata',
    other: 'Other'
  };
  return language === 'zh-CN' ? zh[group] : en[group];
}

export function findDocEndpoint(
  endpoints: DocEndpoint[],
  method: string,
  path: string
): DocEndpoint | undefined {
  const targetMethod = method.toUpperCase();
  const targetPath = normalizePathTemplate(path);
  return endpoints.find(
    (endpoint) => endpoint.method === targetMethod && normalizePathTemplate(endpoint.path) === targetPath
  );
}

function endpointsFromProjection(
  items: OpenAPIFrontendOperation[],
  options: { includeSession: boolean; excludeInternalPaths?: boolean }
): DocEndpoint[] {
  const endpoints: DocEndpoint[] = [];
  for (const item of items) {
    const method = normalizeMethod(item.method);
    const path = normalizePathTemplate(item.path || item.requestPath || '');
    const auth = normalizeAuth(item.auth);
    if (!method || !path || !path.startsWith('/api/')) continue;
    if (!options.includeSession && auth === 'session') continue;
    if (options.excludeInternalPaths && isRestrictedInternalDocPath(path)) continue;
    const title = item.title || fallbackTitle(method, path);
    const description = item.description || title;
    const localized = localizeEndpointTitles(method, path, title, description);
    endpoints.push({
      method,
      path,
      auth,
      requestPath: item.requestPath || requestPathFromTemplate(path),
      queryTemplate: item.queryTemplate || undefined,
      bodyTemplate: item.bodyTemplate || undefined,
      dangerous: Boolean(item.dangerous),
      enTitle: localized.enTitle,
      enDesc: localized.enDesc,
      zhTitle: localized.zhTitle,
      zhDesc: localized.zhDesc
    });
  }
  return endpoints;
}

function deriveEndpointsFromPaths(
  spec: OpenAPIDocument | null | undefined,
  options: { includeSession: boolean; excludeInternalPaths?: boolean }
): DocEndpoint[] {
  if (!spec?.paths) return [];
  const endpoints: DocEndpoint[] = [];
  for (const [rawPath, item] of Object.entries(spec.paths)) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      const operation = item?.[method];
      if (!operation) continue;
      const auth = normalizeAuth(operation['x-jovemail-auth']);
      if (!options.includeSession && auth === 'session') continue;
      const typedMethod = method.toUpperCase() as DocMethod;
      const path = normalizePathTemplate(rawPath);
      if (!path.startsWith('/api/')) continue;
      if (options.excludeInternalPaths && isRestrictedInternalDocPath(path)) continue;
      const title = operation.summary || fallbackTitle(typedMethod, path);
      const description = operation.description || operation.summary || title;
      const localized = localizeEndpointTitles(typedMethod, path, title, description);
      endpoints.push({
        method: typedMethod,
        path,
        auth,
        requestPath: requestPathFromTemplate(path, operation),
        queryTemplate: queryTemplateFromParameters(operation.parameters),
        enTitle: localized.enTitle,
        enDesc: localized.enDesc,
        zhTitle: localized.zhTitle,
        zhDesc: localized.zhDesc
      });
    }
  }
  return endpoints.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

function mergeDocEndpoints(primary: DocEndpoint[], secondary: DocEndpoint[]): DocEndpoint[] {
  const map = new Map<string, DocEndpoint>();
  for (const endpoint of secondary) {
    map.set(endpointKey(endpoint), endpoint);
  }
  // projection 优先：通常带有更友好的 title / 模板
  for (const endpoint of primary) {
    map.set(endpointKey(endpoint), endpoint);
  }
  return Array.from(map.values()).sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

function endpointKey(endpoint: DocEndpoint) {
  return `${endpoint.method} ${normalizePathTemplate(endpoint.path)}`;
}

function normalizeMethod(value?: string): DocMethod | null {
  const method = (value || '').toUpperCase();
  return method === 'GET' ||
    method === 'POST' ||
    method === 'PUT' ||
    method === 'PATCH' ||
    method === 'DELETE'
    ? method
    : null;
}

function normalizeAuth(value?: string): DocAuth {
  if (value === 'apiKey' || value === 'X-API-Key') return 'apiKey';
  if (value === 'session' || value === 'cookie/session') return 'session';
  return 'public';
}

function normalizePathTemplate(path: string) {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return normalized.replace(/\{([^}]+)\}/g, ':$1');
}

function requestPathFromTemplate(path: string, operation?: OpenAPIOperation) {
  return path.replace(/:([A-Za-z0-9_]+)/g, (_match, name) => {
    const param = operation?.parameters?.find((item) => item.in === 'path' && item.name === name);
    if (typeof param?.example === 'string' || typeof param?.example === 'number') return String(param.example);
    return name === 'id' && path.includes('/email/') ? 'msg-uuid' : '1';
  });
}

function queryTemplateFromParameters(parameters?: OpenAPIOperation['parameters']) {
  const query = (parameters || [])
    .filter((item) => item.in === 'query' && (item.required || item.example !== undefined))
    .map((item) => `${encodeURIComponent(item.name || '')}=${encodeURIComponent(String(item.example ?? ''))}`)
    .filter((item) => !item.startsWith('='));
  return query.join('&') || undefined;
}

function fallbackTitle(method: DocMethod, path: string) {
  return `${method} ${path}`;
}

function markdownAuthLabel(auth: DocAuth, language: Language) {
  const text = currentText(language);
  return {
    public: text.apiDocs.publicAuth,
    apiKey: 'API Key',
    session: text.apiDocs.sessionAuth
  }[auth];
}

function endpointMarkdownRow(endpoint: DocEndpoint, language: Language) {
  return `| \`${endpoint.method}\` | \`${endpoint.path}\` | ${markdownAuthLabel(endpoint.auth, language)} | ${endpointDesc(endpoint, language)} |`;
}

export function endpointTitle(endpoint: DocEndpoint, language: Language) {
  return language === 'zh-CN' ? endpoint.zhTitle || endpoint.enTitle : endpoint.enTitle;
}

export function endpointDesc(endpoint: DocEndpoint, language: Language) {
  return language === 'zh-CN' ? endpoint.zhDesc || endpoint.enDesc : endpoint.enDesc;
}

export function authLabel(auth: DocAuth, text = currentText()) {
  return {
    public: text.apiDocs.publicAuth,
    apiKey: text.apiDocs.apiKeyAuth,
    session: text.apiDocs.sessionAuth
  }[auth];
}

export function explorerDefaults(endpoint: DocEndpoint) {
  return {
    path: endpoint.requestPath,
    query: endpoint.queryTemplate || '',
    body: endpoint.bodyTemplate || ''
  };
}

export function apiSkillPrompt(skillURL: string, docsURL: string, language?: Language) {
  return currentText(language)
    .apiDocs.skillPrompt.replaceAll('{skillURL}', skillURL)
    .replaceAll('{docsURL}', docsURL);
}

export function apiDocMarkdown(
  baseURL: string,
  config?: InstallStatus['config'],
  endpoints: DocEndpoint[] = API_DOC_ENDPOINTS_FALLBACK,
  language?: Language
) {
  const text = currentText(language);
  const languageValue: Language = language ?? (text === currentText('en-US') ? 'en-US' : 'zh-CN');
  const base = (config?.public_base_url || baseURL).replace(/\/$/, '');
  const expectedMX = (config?.expected_mx || config?.mail_hostname || 'mail.example.com').replace(/\.$/, '');
  return [
    `# ${text.apiDocs.mdTitle}`,
    '',
    text.apiDocs.mdFallbackLead,
    '',
    text.apiDocs.mdBaseUrl.replace('{base}', base),
    text.apiDocs.mdMarkdownLink.replace('{url}', `${base}${API_DOCS_MD_PATH}`),
    text.apiDocs.mdOpenapiLink.replace('{url}', `${base}${API_OPENAPI_JSON_PATH}`),
    '',
    `## ${text.apiDocs.authTitle}`,
    '',
    text.apiDocs.mdAuthBody,
    '',
    '```http',
    'X-API-Key: YOUR_KEY',
    '```',
    '',
    text.apiDocs.mdConsoleNote,
    '',
    `## ${text.apiDocs.mdPrivateDomainTitle}`,
    '',
    text.apiDocs.mdPrivateDomainBody,
    '',
    '```dns',
    `example.com.    MX  10 ${expectedMX}.`,
    `*.example.com.  MX  10 ${expectedMX}.`,
    '```',
    '',
    `## ${text.apiDocs.mdReadMailTitle}`,
    '',
    text.apiDocs.mdReadMailBody,
    '',
    `## ${text.apiDocs.endpointsTitle}`,
    '',
    `| ${text.apiDocs.mdTableMethod} | ${text.apiDocs.mdTablePath} | ${text.apiDocs.mdTableAuth} | ${text.apiDocs.mdTablePurpose} |`,
    '| --- | --- | --- | --- |',
    ...endpoints.map((endpoint) => endpointMarkdownRow(endpoint, languageValue)),
    '',
    `## ${text.apiDocs.mdEnvelopeTitle}`,
    '',
    '```json',
    '{',
    '  "success": true,',
    '  "data": {},',
    '  "error": null',
    '}',
    '```',
    ''
  ].join('\n');
}
