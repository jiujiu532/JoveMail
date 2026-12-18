import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { currentText } from '../../../locales';
import { DashboardOverview } from './DashboardOverview';

vi.mock('../../../hooks/useCountUp', () => ({ useCountUp: (value: number) => value }));

it('counts domain and remote messages separately and keeps both domain mailbox sources', () => {
  const labels = currentText().admin.dashboard;
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(
    <DashboardOverview
      stats={{
        messages: 7, first_party_messages: 7, remote_messages: 4,
        mailboxes: 5, public_mailboxes: 3, private_mailboxes: 2,
        active_domains: 2, failed_domains: 0, api_usage_today: 0
      }}
      risks={[]}
      statsLoading={false}
      statsError={false}
      onRetryStats={vi.fn()}
      timeseriesLoading={false}
      timeseriesError={false}
      onRetryTimeseries={vi.fn()}
      dateRange={{ start: '2026-01-01', end: '2026-01-01' }}
      quotaAlertsTotal={0}
      hasRunningCheck={false}
      onOpenPage={vi.fn()}
    />
  );

  const metrics = Array.from(container.querySelectorAll('.admin-summary-label'), (item) => item.textContent);
  expect(metrics).toEqual([
    labels.metricMailboxes, labels.metricMessages, labels.metricRemoteMessages, labels.metricDomains, labels.metricUsers
  ]);
  function breakdown(title: string) {
    const panel = Array.from(container.querySelectorAll('.admin-breakdown-panel'))
      .find((node) => node.querySelector('h2')?.textContent === title);
    if (!panel) throw new Error(`Missing breakdown: ${title}`);
    return {
      total: panel.querySelector('.admin-breakdown-header span')?.textContent,
      rows: Array.from(panel.querySelectorAll('.admin-breakdown-row'), (row) => [
        row.querySelector('span')?.textContent, row.querySelector('b')?.textContent
      ])
    };
  }
  expect(breakdown(labels.messageBreakdownTitle)).toEqual({
    total: '11',
    rows: [[labels.breakdownFirstPartyMessages, '7'], [labels.breakdownRemoteMessages, '4']]
  });
  expect(breakdown(labels.mailboxBreakdownTitle)).toEqual({
    total: '5',
    rows: [[labels.breakdownPublicMailboxes, '3'], [labels.breakdownPrivateMailboxes, '2']]
  });
});
