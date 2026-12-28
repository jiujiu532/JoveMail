import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../api';
import { clearPendingGetRequests } from '../../api';
import { openapiClient } from '../../lib/openapiClient';
import { useAppStore } from '../../store';
import { HeaderVersionCheck } from './HeaderVersionCheck';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 1,
    email: 'admin@example.test',
    nickname: 'Admin',
    role: 'admin',
    is_root: false,
    enabled: true,
    daily_limit: 100,
    total_limit: 1000,
    used_today: 0,
    total_used: 0,
    public_mailbox_created: 0,
    public_mailbox_today: 0,
    private_mailbox_created: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides
  };
}

describe('HeaderVersionCheck', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    clearPendingGetRequests();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    clearPendingGetRequests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('hides version check and issues zero requests for regular users, non-root admins, and disabled root', async () => {
    const fetchMock = vi.fn<Window['fetch']>();
    const openApiGetSpy = vi.spyOn(openapiClient, 'GET');
    vi.stubGlobal('fetch', fetchMock);

    const forbiddenActors: Array<User | undefined> = [
      undefined,
      makeUser({ role: 'user', is_root: false }),
      makeUser({ role: 'admin', is_root: false, admin_permissions: ['users', 'overview'] }),
      makeUser({ role: 'admin', is_root: true, enabled: false })
    ];

    for (const actor of forbiddenActors) {
      await act(async () => {
        root.render(<HeaderVersionCheck user={actor} />);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(container.querySelector('.header-account-version')).toBeNull();
    }

    expect(openApiGetSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders for enabled root and queries /api/version/check on click', async () => {
    const openApiGetSpy = vi.spyOn(openapiClient, 'GET').mockResolvedValueOnce({
      data: {
        success: true,
        error: null,
        data: {
          version: '1.2.0',
          commit: 'abc',
          buildTime: '2026-12-28T00:00:00Z',
          console_contract: '2026.1'
        }
      },
      response: new Response(null, { status: 200 })
    } as never);
    const fetchMock = vi.fn<Window['fetch']>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/version/check')) {
        return Response.json({
          success: true,
          data: {
            currentVersion: '1.2.0',
            latestVersion: '1.3.0',
            updateAvailable: true,
            releaseURL: 'https://github.com/jovemail/JoveMail/releases/tag/v1.3.0'
          }
        });
      }
      return Response.json({ success: true, data: {} });
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<HeaderVersionCheck user={makeUser({ role: 'admin', is_root: true, enabled: true })} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    expect(openApiGetSpy).toHaveBeenCalledWith('/api/version');
    const versionEl = container.querySelector('.settings-version-value');
    expect(versionEl?.textContent).toBe('v1.2.0');

    const checkBtn = container.querySelector<HTMLButtonElement>('.settings-version-refresh')!;
    await act(async () => {
      checkBtn.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/version/check'))).toBe(true);
    const releaseLink = container.querySelector<HTMLAnchorElement>('.settings-version-card-action');
    expect(releaseLink?.href).toBe('https://github.com/jovemail/JoveMail/releases/tag/v1.3.0');
  });
});
