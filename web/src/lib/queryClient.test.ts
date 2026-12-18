import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, clearPendingGetRequests } from '../api';
import type { MeResponse } from '../types';
import {
  clearUserQueryCache,
  clearUserSession,
  createAppQueryClient,
  expireUserSession
} from './queryClient';

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn()
  }
}));

vi.mock('../hooks/useRequestHistory', () => ({
  clearStoredRequestHistory: vi.fn()
}));

function seedUserAndPublicCaches(queryClient: ReturnType<typeof createAppQueryClient>) {
  // 用户面（登出/过期后应消失）
  queryClient.setQueryData(['remote-connections', 'gmail'], [{ id: 1 }]);
  queryClient.setQueryData(['dns-providers'], [{ id: 9 }]);
  queryClient.setQueryData(['extractor-rules'], [{ id: 3 }]);
  queryClient.setQueryData(['emails'], [{ id: 7 }]);
  queryClient.setQueryData(['api-keys'], [{ id: 2 }]);
  // 非字符串 root 也应被清
  queryClient.setQueryData([42, 'odd'], { keep: false });

  // 公共/匿名面（应保留）
  queryClient.setQueryData(['me'], { installed: true, user: { id: 1, email: 'a@b.c' } });
  queryClient.setQueryData(['install-status'], { installed: true });
  queryClient.setQueryData(['login-settings'], { registration_enabled: true });
  queryClient.setQueryData(['register-captcha'], { captcha_id: 'x' });
  queryClient.setQueryData(['oauth-providers'], []);
  queryClient.setQueryData(['shared-resource', 'tok'], { kind: 'mailbox' });
  queryClient.setQueryData(['shared-mailbox-messages', 'tok'], []);
  queryClient.setQueryData(['shared-mailbox-message', 'tok', 1], { id: 1 });
  queryClient.setQueryData(['api-openapi-json'], { openapi: '3.0.0' });
  queryClient.setQueryData(['api-docs-md', 'http://localhost'], '# docs');
  queryClient.setQueryData(['public-stats'], { users: 1, domains: 0 });
}

function expectUserCachesCleared(queryClient: ReturnType<typeof createAppQueryClient>) {
  expect(queryClient.getQueryData(['remote-connections', 'gmail'])).toBeUndefined();
  expect(queryClient.getQueryData(['dns-providers'])).toBeUndefined();
  expect(queryClient.getQueryData(['extractor-rules'])).toBeUndefined();
  expect(queryClient.getQueryData(['emails'])).toBeUndefined();
  expect(queryClient.getQueryData(['api-keys'])).toBeUndefined();
  expect(queryClient.getQueryData([42, 'odd'])).toBeUndefined();
}

function expectPublicCachesKept(
  queryClient: ReturnType<typeof createAppQueryClient>,
  options: { expectMe?: boolean; me?: unknown } = { expectMe: true }
) {
  if (options.expectMe === false) {
    expect(queryClient.getQueryData(['me'])).toBeUndefined();
  } else if (options.me !== undefined) {
    expect(queryClient.getQueryData(['me'])).toEqual(options.me);
  } else {
    expect(queryClient.getQueryData(['me'])).toBeDefined();
  }
  expect(queryClient.getQueryData(['install-status'])).toEqual({ installed: true });
  expect(queryClient.getQueryData(['login-settings'])).toEqual({ registration_enabled: true });
  expect(queryClient.getQueryData(['register-captcha'])).toEqual({ captcha_id: 'x' });
  expect(queryClient.getQueryData(['oauth-providers'])).toEqual([]);
  expect(queryClient.getQueryData(['shared-resource', 'tok'])).toEqual({ kind: 'mailbox' });
  expect(queryClient.getQueryData(['shared-mailbox-messages', 'tok'])).toEqual([]);
  expect(queryClient.getQueryData(['shared-mailbox-message', 'tok', 1])).toEqual({ id: 1 });
  expect(queryClient.getQueryData(['api-openapi-json'])).toEqual({ openapi: '3.0.0' });
  expect(queryClient.getQueryData(['api-docs-md', 'http://localhost'])).toEqual('# docs');
  expect(queryClient.getQueryData(['public-stats'])).toEqual({ users: 1, domains: 0 });
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

describe('createAppQueryClient', () => {
  afterEach(() => {
    clearPendingGetRequests();
    vi.restoreAllMocks();
  });

  it.each(['shared-resource', 'shared-mailbox-messages', 'shared-mailbox-message'])(
    'keeps a rejected %s read local and allows a corrected request', async (root) => {
      const client = createAppQueryClient();
      seedUserAndPublicCaches(client);
      window.history.replaceState(null, '', '/share/sample');
      const queryKey = [root, 'sample'];
      try {
        await expect(client.fetchQuery({
          queryKey, queryFn: async () => { throw new ApiError('invalid share input', 401); }
        })).rejects.toMatchObject({ status: 401 });
        expect(window.location.pathname).toBe('/share/sample');
        expect(client.getQueryData(['api-keys'])).toEqual([{ id: 2 }]);
        expect(client.getQueryData(['me'])).toMatchObject({ user: { id: 1 } });
        await expect(client.fetchQuery({ queryKey, queryFn: async () => 'ok' })).resolves.toBe('ok');
      } finally {
        client.clear();
        window.history.replaceState(null, '', '/');
      }
    }
  );

  it('still expires a private 401 while a public page is displayed', async () => {
    const client = createAppQueryClient();
    seedUserAndPublicCaches(client);
    window.history.replaceState(null, '', '/faq');
    try {
      await expect(client.fetchQuery({
        queryKey: ['emails', 'first'], queryFn: async () => { throw new ApiError('login required', 401); }
      })).rejects.toMatchObject({ status: 401 });
      expectUserCachesCleared(client);
      expect(window.location.pathname).toBe('/login');
    } finally {
      client.clear();
      window.history.replaceState(null, '', '/');
    }
  });

  it('stabilizes anonymous auth probes after a 401 response', async () => {
    const queryClient = createAppQueryClient();
    let calls = 0;
    const options = () => ({
      queryKey: ['me'] as const,
      queryFn: async () => {
        calls += 1;
        throw new ApiError('login required', 401);
      },
      retry: false
    });
    const observer = new QueryObserver<MeResponse, Error, MeResponse, MeResponse, readonly ['me']>(queryClient, options());
    const unsubscribe = observer.subscribe(() => {});

    await observer.refetch();
    await Promise.resolve();

    expect(calls).toBe(1);
    expect(queryClient.getQueryData(['me'])).toEqual({ installed: true, user: null });

    for (let index = 0; index < 5; index += 1) {
      observer.setOptions(options());
      await Promise.resolve();
    }

    expect(calls).toBe(1);
    unsubscribe();
    queryClient.clear();
  });
});

describe('clearUserQueryCache', () => {
  afterEach(() => {
    clearPendingGetRequests();
    vi.restoreAllMocks();
  });

  it('clears user-scoped caches including remote/dns/extractor by default', () => {
    const queryClient = createAppQueryClient();
    seedUserAndPublicCaches(queryClient);

    clearUserQueryCache(queryClient);

    expectUserCachesCleared(queryClient);
    // 默认（会话过期路径）会清掉 me，其余公共面保留
    expectPublicCachesKept(queryClient, { expectMe: false });
    queryClient.clear();
  });

  it('keeps auth probe when keepAuthProbe is true', () => {
    const queryClient = createAppQueryClient();
    seedUserAndPublicCaches(queryClient);

    clearUserQueryCache(queryClient, { keepAuthProbe: true });

    expectUserCachesCleared(queryClient);
    expect(queryClient.getQueryData(['me'])).toEqual({ installed: true, user: { id: 1, email: 'a@b.c' } });
    expect(queryClient.getQueryData(['install-status'])).toEqual({ installed: true });
    queryClient.clear();
  });

  it('clearUserSession clears user caches and writes anonymous me probe', () => {
    const queryClient = createAppQueryClient();
    seedUserAndPublicCaches(queryClient);

    clearUserSession(queryClient);

    expectUserCachesCleared(queryClient);
    expect(queryClient.getQueryData(['me'])).toEqual({ installed: true, user: null });
    expect(queryClient.getQueryData(['login-settings'])).toEqual({ registration_enabled: true });
    expect(queryClient.getQueryData(['install-status'])).toEqual({ installed: true });
    queryClient.clear();
  });

  it('expireUserSession clears user caches including remote/dns/extractor and keeps public roots', () => {
    const queryClient = createAppQueryClient();
    seedUserAndPublicCaches(queryClient);
    window.history.replaceState(null, '', '/faq');

    expireUserSession(queryClient);

    expectUserCachesCleared(queryClient);
    // 会话过期清 me，避免下一屏短暂读到上一用户
    expectPublicCachesKept(queryClient, { expectMe: false });
    expect(window.location.pathname).toBe('/login');
    expect(window.location.hash).toBe('');

    window.history.replaceState(null, '', '/#/inbox');
    expireUserSession(queryClient);
    expect(window.location.pathname).toBe('/login');
    expect(window.location.hash).toBe('');

    window.history.replaceState(null, '', '/login#/pricing');
    expireUserSession(queryClient);
    expect(window.location.pathname).toBe('/login');
    expect(window.location.hash).toBe('#/pricing');

    window.history.replaceState(null, '', '/');
    queryClient.clear();
  });
});
