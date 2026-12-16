import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import zhCN from '../../../locales/zh-CN';
import enUS from '../../../locales/en-US';
import { queryKeys } from '../../../lib/queryKeys';
import { AdminQuotaAlertsPage, quotaAlertKindLabel } from './AdminQuotaAlertsPage';

describe('quotaAlertKindLabel', () => {
  it('labels users in the current language', () => {
    expect(quotaAlertKindLabel('user', undefined, zhCN)).toBe(zhCN.admin.quotaAlerts.kindUser);
    expect(quotaAlertKindLabel('user', 'ignored', enUS)).toBe(enUS.admin.quotaAlerts.kindUser);
  });

  it('labels API keys and includes the owner when present', () => {
    expect(quotaAlertKindLabel('api_key', undefined, zhCN)).toBe(zhCN.admin.quotaAlerts.kindAPIKey);
    expect(quotaAlertKindLabel('api_key', 'ops@example.com', enUS)).toBe(
      enUS.admin.quotaAlerts.kindAPIKeyWithOwner.replace('{owner}', 'ops@example.com')
    );
  });
});

describe('AdminQuotaAlertsPage', () => {
  it('omits redundant go-to-users button already provided by the hub tab', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.admin.quotaAlerts(1, 8), {
      items: [],
      page: 1,
      page_size: 8,
      total: 0,
      total_pages: 1
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <AdminQuotaAlertsPage />
          </QueryClientProvider>
        );
      });
      const buttons = Array.from(container.querySelectorAll('button')).map((b) => b.textContent || '');
      expect(buttons.some((label) => label.includes(zhCN.admin.quotaAlerts.goToUsers))).toBe(false);
    } finally {
      act(() => root.unmount());
      container.remove();
      client.clear();
      vi.unstubAllGlobals();
    }
  });
});
