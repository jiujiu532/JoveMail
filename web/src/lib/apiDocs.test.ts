import { describe, expect, it } from 'vitest';
import {
  API_DOC_ENDPOINTS_FALLBACK,
  allDocEndpointsFromOpenAPI,
  apiDocMarkdown,
  apiSkillPrompt,
  docEndpointsFromOpenAPI,
  endpointTitle,
  publicDocEndpointsFromOpenAPI,
  resourceGroup,
  type OpenAPIDocument
} from './apiDocs';

const CJK = /[一-鿿]/;

const sampleSpec: OpenAPIDocument = {
  'x-jovemail-frontend': [
    {
      method: 'GET',
      path: '/api/domains/available',
      auth: 'apiKey',
      requestPath: '/api/domains/available',
      title: '可用域名',
      description: '列出域名'
    },
    {
      method: 'POST',
      path: '/api/remote-connections',
      auth: 'session',
      requestPath: '/api/remote-connections',
      queryTemplate: 'family=gmail',
      title: '创建远程连接',
      description: '仅会话'
    }
  ],
  paths: {
    '/api/domains/available': {
      get: {
        summary: '可用域名',
        'x-jovemail-auth': 'X-API-Key'
      }
    },
    '/api/remote-connections': {
      post: {
        summary: '创建远程连接',
        'x-jovemail-auth': 'cookie/session'
      }
    },
    '/api/share-links': {
      get: {
        summary: '分享链接列表',
        'x-jovemail-auth': 'cookie/session'
      }
    },
    '/api/health': {
      get: {
        summary: '健康检查',
        'x-jovemail-auth': 'public'
      }
    }
  }
};

describe('docEndpointsFromOpenAPI', () => {
  it('filters session endpoints and excludes /api/admin* and /api/app/* for try-it workspace', () => {
    const specWithInternal: OpenAPIDocument = {
      ...sampleSpec,
      'x-jovemail-frontend': [
        ...(sampleSpec['x-jovemail-frontend'] || []),
        { method: 'GET', path: '/api/admin/users', auth: 'apiKey', title: 'Admin Users' },
        { method: 'GET', path: '/api/app/donations', auth: 'public', title: 'App Donations' }
      ],
      paths: {
        ...sampleSpec.paths,
        '/api/admin/orders': { get: { summary: 'Admin Orders', 'x-jovemail-auth': 'public' } },
        '/api/app/external-accounts': { get: { summary: 'External', 'x-jovemail-auth': 'X-API-Key' } }
      }
    };
    const endpoints = docEndpointsFromOpenAPI(specWithInternal);
    expect(endpoints.some((item) => item.auth === 'session')).toBe(false);
    expect(endpoints.some((item) => item.path.startsWith('/api/admin'))).toBe(false);
    expect(endpoints.some((item) => item.path.startsWith('/api/app/'))).toBe(false);
    expect(endpoints.some((item) => item.path === '/api/domains/available')).toBe(true);

    const publicEndpoints = publicDocEndpointsFromOpenAPI(specWithInternal);
    expect(publicEndpoints.some((item) => item.auth === 'session')).toBe(false);
    expect(publicEndpoints.some((item) => item.path.startsWith('/api/admin'))).toBe(false);
    expect(publicEndpoints.some((item) => item.path.startsWith('/api/app/'))).toBe(false);
    expect(publicEndpoints.some((item) => item.path === '/api/health')).toBe(true);
    expect(publicEndpoints.some((item) => item.path === '/api/domains/available')).toBe(true);
  });

  it('keeps Chinese titles for zh-CN and English overlay for en-US', () => {
    const endpoints = docEndpointsFromOpenAPI(sampleSpec);
    const available = endpoints.find((item) => item.path === '/api/domains/available');
    expect(available?.zhTitle).toBe('可用域名');
    expect(endpointTitle(available!, 'zh-CN')).toBe('可用域名');
    expect(endpointTitle(available!, 'en-US')).toBe('Available domains');
    expect(endpointTitle(available!, 'en-US')).not.toMatch(CJK);
  });
});

describe('allDocEndpointsFromOpenAPI', () => {
  it('includes session endpoints for reference table', () => {
    const endpoints = allDocEndpointsFromOpenAPI(sampleSpec);
    expect(endpoints.some((item) => item.auth === 'session')).toBe(true);
    expect(endpoints.some((item) => item.path === '/api/remote-connections')).toBe(true);
    expect(endpoints.some((item) => item.path === '/api/share-links')).toBe(true);
    expect(endpoints.some((item) => item.path === '/api/health')).toBe(true);
  });

  it('does not freeze Chinese onto enTitle when OpenAPI copy is Chinese', () => {
    const endpoints = allDocEndpointsFromOpenAPI(sampleSpec);
    for (const endpoint of endpoints) {
      expect(endpoint.enTitle).not.toMatch(CJK);
      expect(endpoint.enDesc).not.toMatch(CJK);
    }
    const health = endpoints.find((item) => item.path === '/api/health');
    expect(endpointTitle(health!, 'en-US')).toBe('Health');
  });
});

describe('API_DOC_ENDPOINTS_FALLBACK', () => {
  it('exposes English titles for the generated projection', () => {
    expect(API_DOC_ENDPOINTS_FALLBACK.length).toBeGreaterThan(0);
    for (const endpoint of API_DOC_ENDPOINTS_FALLBACK) {
      expect(endpoint.enTitle).not.toMatch(CJK);
      expect(endpoint.enDesc).not.toMatch(CJK);
    }
  });
});

describe('apiSkillPrompt and apiDocMarkdown', () => {
  it('renders English copy when language is en-US', () => {
    const prompt = apiSkillPrompt('https://example.com/skill.md', 'https://example.com/docs.md', 'en-US');
    expect(prompt).toContain('Use this JoveMail Skill');
    expect(prompt).not.toMatch(CJK);

    const markdown = apiDocMarkdown('https://example.com', undefined, API_DOC_ENDPOINTS_FALLBACK, 'en-US');
    expect(markdown).toContain('JoveMail API assistant guide');
    expect(markdown).not.toMatch(CJK);
  });

  it('keeps Chinese copy when language is zh-CN', () => {
    const prompt = apiSkillPrompt('https://example.com/skill.md', 'https://example.com/docs.md', 'zh-CN');
    expect(prompt).toContain('请使用这个 JoveMail Skill');
    const markdown = apiDocMarkdown('https://example.com', undefined, API_DOC_ENDPOINTS_FALLBACK.slice(0, 1), 'zh-CN');
    expect(markdown).toContain('JoveMail API 助手指南');
  });
});

describe('resourceGroup', () => {
  it('groups paths by first meaningful segment', () => {
    expect(resourceGroup('/api/emails/next')).toBe('emails');
    expect(resourceGroup('/api/email/:id')).toBe('emails');
    expect(resourceGroup('/api/generate-email')).toBe('mailboxes');
    expect(resourceGroup('/api/mailboxes')).toBe('mailboxes');
    expect(resourceGroup('/api/domains/available')).toBe('domains');
    expect(resourceGroup('/api/remote-mail/next')).toBe('remote-mail');
    expect(resourceGroup('/api/remote-connections/:id/messages')).toBe('remote-connections');
    expect(resourceGroup('/api/remote-connection-tags')).toBe('remote-connections');
    expect(resourceGroup('/api/share-links')).toBe('share');
    expect(resourceGroup('/api/shared/:token')).toBe('share');
    expect(resourceGroup('/api/webhooks')).toBe('webhooks');
    expect(resourceGroup('/api/api-keys')).toBe('api-keys');
    expect(resourceGroup('/api/extractor-rules')).toBe('extractor');
    expect(resourceGroup('/api/dns-providers')).toBe('dns');
    expect(resourceGroup('/api/auth/login')).toBe('auth');
    expect(resourceGroup('/api/admin/users')).toBe('admin');
    expect(resourceGroup('/api/health')).toBe('meta');
    expect(resourceGroup('/api/unknown-thing')).toBe('other');
  });
});
