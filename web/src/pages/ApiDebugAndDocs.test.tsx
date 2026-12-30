import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenAPIDocument } from '../lib/apiDocs';
import { useAppStore } from '../store';
import { APIDocsPage } from './APIDocsPage';
import { PublicDocsPage } from './PublicDocsPage';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('../lib/feedback', () => ({
  notifySuccess: vi.fn(),
  runDeleteEffect: vi.fn().mockResolvedValue(undefined),
  runDeleteContainerEffect: vi.fn().mockResolvedValue(undefined),
}));

const MOCK_OPENAPI: OpenAPIDocument = {
  'x-jovemail-frontend': [
    {
      method: 'GET',
      path: '/api/domains/available',
      auth: 'apiKey',
      requestPath: '/api/domains/available',
      title: '可用域名',
      description: '列出可用域名',
    },
    {
      method: 'GET',
      path: '/api/health',
      auth: 'public',
      requestPath: '/api/health',
      title: '健康状态',
      description: '检查服务健康',
    },
    {
      method: 'GET',
      path: '/api/admin/users',
      auth: 'apiKey',
      requestPath: '/api/admin/users',
      title: '管理员用户',
      description: '管理端点不得暴露',
    },
    {
      method: 'GET',
      path: '/api/app/donations',
      auth: 'public',
      requestPath: '/api/app/donations',
      title: '应用内部捐域',
      description: '内部端点不得暴露',
    },
    {
      method: 'POST',
      path: '/api/remote-connections',
      auth: 'session',
      requestPath: '/api/remote-connections',
      title: '远程连接管理',
      description: '仅会话',
    },
  ],
  paths: {
    '/api/domains/available': {
      get: { summary: '可用域名', 'x-jovemail-auth': 'X-API-Key' },
    },
    '/api/health': {
      get: { summary: '健康状态', 'x-jovemail-auth': 'public' },
    },
    '/api/admin/orders': {
      get: { summary: '管理订单', 'x-jovemail-auth': 'cookie/session' },
    },
    '/api/app/external-accounts': {
      get: { summary: '外部账号投影', 'x-jovemail-auth': 'cookie/session' },
    },
    '/api/webhooks': {
      get: { summary: 'Webhook 会话管理', 'x-jovemail-auth': 'cookie/session' },
    },
  },
};

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('W14 APIDocsPage (API Debug) & P03 PublicDocsPage security boundaries (T14.2)', () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/app/api-debug');
    useAppStore.setState({ language: 'zh-CN' });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('W14 omits long tutorials, links directly to /docs, filters admin/app/session endpoints, keeps history memory-only, and never auto-sends on restore', async () => {
    const liveRequests: Array<{ url: string; credentials?: RequestCredentials; apiKey?: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/install/status') {
          return new Response(JSON.stringify({ success: true, data: { installed: true, config: {} } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === '/api/openapi.json') {
          return new Response(JSON.stringify(MOCK_OPENAPI), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === '/api/api-keys') {
          return new Response(JSON.stringify({ success: true, data: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const headers = new Headers(init?.headers);
        liveRequests.push({
          url,
          credentials: init?.credentials,
          apiKey: headers.get('X-API-Key'),
        });
        return new Response(JSON.stringify({ success: true, data: { domains: ['example.com'] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <APIDocsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // W14 不渲染长篇教程与全量参考表，保留直达 /docs 及章节链接
    expect(container.querySelector('.api-docs-hero')).toBeNull();
    expect(container.querySelector('.api-docs-toc')).toBeNull();
    expect(container.querySelector('.api-docs-article')).toBeNull();
    const docsLink = container.querySelector<HTMLAnchorElement>('[data-api-debug-docs-link="true"]');
    expect(docsLink?.getAttribute('href')).toBe('/docs');
    const chapterLink = container.querySelector<HTMLAnchorElement>('[data-api-debug-chapter-link="true"]');
    expect(chapterLink?.getAttribute('href')).toMatch(/^\/docs#/);

    // 打开下拉框：不含 session、/api/admin*、/api/app/*
    const trigger = container.querySelector<HTMLButtonElement>('.api-docs-endpoint-trigger')!;
    await act(async () => {
      trigger.click();
    });
    const optionPaths = Array.from(container.querySelectorAll('.api-docs-endpoint-option-path')).map(
      (node) => node.textContent?.trim()
    );
    expect(optionPaths).toContain('/api/domains/available');
    expect(optionPaths).toContain('/api/health');
    expect(optionPaths.some((path) => path?.startsWith('/api/admin'))).toBe(false);
    expect(optionPaths.some((path) => path?.startsWith('/api/app/'))).toBe(false);
    expect(optionPaths).not.toContain('/api/remote-connections');

    // 切换端点不自动发请求
    expect(liveRequests).toHaveLength(0);

    // 选中 /api/domains/available，输入一次性内存 API Key 并点击发送
    const domainsOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.api-docs-endpoint-option')
    ).find((btn) => btn.textContent?.includes('/api/domains/available'))!;
    await act(async () => {
      domainsOption.click();
    });
    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(keyInput).not.toBeNull();
    await act(async () => {
      setInputValue(keyInput, 'key-jovemail-ephemeral-secret-999');
    });
    const sendBtn = container.querySelector<HTMLButtonElement>('.api-docs-send-btn')!;
    await act(async () => {
      sendBtn.click();
    });
    await flush();

    expect(liveRequests).toHaveLength(1);
    expect(liveRequests[0]).toMatchObject({
      credentials: 'omit',
      apiKey: 'key-jovemail-ephemeral-secret-999',
    });

    // 零落盘验证：localStorage、sessionStorage 与 URL 均不得包含任何历史或明文密钥
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain('key-jovemail');
    expect(window.location.search).toBe('');

    // 打开内存历史并点击恢复：仅回填表单，绝不自动发起新请求
    const historyToggle = container.querySelector<HTMLButtonElement>('.api-docs-history-toggle')!;
    await act(async () => {
      historyToggle.click();
    });
    const restoreBtn = container.querySelector<HTMLButtonElement>('.api-docs-history-restore')!;
    expect(restoreBtn).not.toBeNull();
    await act(async () => {
      restoreBtn.click();
    });
    await flush();
    expect(liveRequests).toHaveLength(1);
  });

  it('P03 PublicDocsPage renders tutorial chapters without try-it explorer and excludes admin/app/session endpoints', async () => {
    window.history.replaceState(null, '', '/docs');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/openapi.json') {
          return new Response(JSON.stringify(MOCK_OPENAPI), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === '/api/docs.md') {
          return new Response('# JoveMail API\n\nPublic docs', {
            status: 200,
            headers: { 'Content-Type': 'text/markdown' },
          });
        }
        return new Response(JSON.stringify({ success: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PublicDocsPage />
        </QueryClientProvider>
      );
    });
    await flush();

    // P03 完整保留教程章节与锚点，绝不挂载试调器
    expect(container.querySelector('#quickstart')).not.toBeNull();
    expect(container.querySelector('#concepts')).not.toBeNull();
    expect(container.querySelector('#try-it')).toBeNull();
    expect(container.querySelector('.api-docs-send-btn')).toBeNull();
    expect(container.querySelector('.api-docs-workspace')).toBeNull();

    // 公开参考表包含公开和 API Key 接口，绝对不含管理端点或 session-only 接口
    const textContent = container.textContent || '';
    expect(textContent).toContain('/api/domains/available');
    expect(textContent).toContain('/api/health');
    expect(textContent).not.toContain('/api/admin/users');
    expect(textContent).not.toContain('/api/admin/orders');
    expect(textContent).not.toContain('/api/app/donations');
    expect(textContent).not.toContain('/api/app/external-accounts');
    expect(textContent).not.toContain('/api/remote-connections');
    expect(textContent).not.toContain('/api/webhooks');

    // 当公开参考表中 session 端点数为 0 时，不渲染无意义的「仅网页会话 (0)」筛选芯片
    expect(container.querySelector('.api-docs-filter-chip[data-auth-filter="session"]')).toBeNull();
    const filterChipTexts = Array.from(container.querySelectorAll('.api-docs-filter-chip')).map(
      (chip) => chip.textContent?.trim() || ''
    );
    expect(filterChipTexts.some((label) => /仅网页会话|Session only/i.test(label))).toBe(false);
  });
});
