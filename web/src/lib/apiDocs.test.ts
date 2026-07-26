import { describe, expect, it } from 'vitest';
import {
  allDocEndpointsFromOpenAPI,
  docEndpointsFromOpenAPI,
  resourceGroup,
  type OpenAPIDocument
} from './apiDocs';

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
  it('filters session endpoints for try-it workspace', () => {
    const endpoints = docEndpointsFromOpenAPI(sampleSpec);
    expect(endpoints.some((item) => item.auth === 'session')).toBe(false);
    expect(endpoints.some((item) => item.path === '/api/domains/available')).toBe(true);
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
