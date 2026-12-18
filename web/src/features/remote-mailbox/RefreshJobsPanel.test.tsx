import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RefreshJobsPanel } from './RefreshJobsPanel';
import { remoteMailboxKeys } from './remoteMailboxApi';
import { storageStopCount } from './syncOutcome';

it('distinguishes capacity stops from a completed healthy sync', () => {
  expect(storageStopCount({ status: 'healthy', complete: true, imported: 0 })).toBeNull();
  for (const imported of [0, 3]) {
    expect(
      storageStopCount({
        status: 'healthy',
        complete: false,
        stopped_reason: 'storage_exhausted',
        imported,
      })
    ).toBe(imported);
  }
});

it('pages through 250 terminal logs without retaining inactive pages', async () => {
  const job = {
    id: 5,
    family: 'gmail',
    status: 'completed',
    total: 250,
    succeeded: 249,
    failed: 1,
    concurrency: 1,
  };
  const rows = Array.from({ length: 250 }, (_, index) => ({
    id: 250 - index,
    job_id: 5,
    connection_id: 250 - index,
    address: `row-${250 - index}@example.test`,
    status: index === 249 ? 'storage_exhausted' : 'success',
    imported: 1,
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const ok = (data: unknown) =>
    new Response(JSON.stringify({ success: true, data }), {
      headers: { 'Content-Type': 'application/json' },
    });
  vi.stubGlobal('fetch', async (path: string) => {
    const url = new URL(path, 'http://localhost');
    if (url.pathname.endsWith('/refresh-jobs')) return ok([job]);
    if (url.pathname.endsWith('/refresh-jobs/5')) return ok(job);
    if (
      url.pathname.endsWith('/refresh-logs') &&
      url.searchParams.get('family') === 'gmail' &&
      url.searchParams.get('job_id') === '5'
    ) {
      const before = Number(url.searchParams.get('before_id') || Infinity);
      return ok(
        rows.filter((row) => row.id < before).slice(0, Number(url.searchParams.get('limit')))
      );
    }
    throw new Error('unexpected request');
  });
  const wait = async (check: () => void) => {
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      check();
    });
  };
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector);
    expect(button).toBeTruthy();
    await act(async () => button?.click());
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <RefreshJobsPanel family="gmail" />
        </QueryClientProvider>
      )
    );
    await click('.remote-refresh-bar-toggle');
    for (const offset of [0, 100, 200]) {
      if (offset) await click('.remote-refresh-log-header button:last-child');
      await wait(() => {
        const addresses = Array.from(
          host.querySelectorAll('.remote-refresh-log-address'),
          (node) => node.textContent
        );
        expect(addresses).toEqual(rows.slice(offset, offset + 100).map((row) => row.address));
        expect(
          client.getQueriesData({ queryKey: remoteMailboxKeys.refreshLogs('gmail', 5) })
        ).toHaveLength(1);
      });
    }
    expect(host.textContent).toMatch(/存储空间不足|storage full/);
    await click('.remote-refresh-log-header button');
    await wait(() =>
      expect(host.querySelector('.remote-refresh-log-address')?.textContent).toBe(rows[0].address)
    );
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
