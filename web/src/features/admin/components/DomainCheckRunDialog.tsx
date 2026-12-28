import { useQuery } from '@tanstack/react-query';
import { RefreshCw, X } from 'lucide-react';
import { useId, useState } from 'react';
import { api } from '../../../api';
import { DialogShell, IconButton, PaginationControls } from '../../../components/shared';
import { Button } from '../../../components/ui';
import { useVisibleRefetchInterval } from '../../../hooks/useVisibleRefetchInterval';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import type { DomainCheckRunDetail } from '../../../types';
import { domainCheckStatusLabel } from '../utils/adminFormatting';
import { SeverityPill } from './SeverityPill';
import '../../../styles/automation.css';

const pageSize = 20;

function mxRecords(raw: string) {
  try {
    const values: unknown = JSON.parse(raw);
    if (Array.isArray(values) && values.every((value) => typeof value === 'string')) {
      return values.join(', ');
    }
  } catch {
    // 无法解析的记录不应被解释成 MX 不存在。
  }
  return '—';
}

export function DomainCheckRunDialog({ runId, onClose }: { runId: number; onClose: () => void }) {
  const titleId = useId();
  const text = useText();
  const zh = useAppStore((state) => state.language) === 'zh-CN';
  const interval = useVisibleRefetchInterval(5000);
  const [page, setPage] = useState(1);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const detail = useQuery({
    queryKey: [...queryKeys.admin.domainCheckRunsRoot, 'detail', runId],
    queryFn: async ({ signal }) => {
      const result = await api<DomainCheckRunDetail>(`/api/admin/domain-check-runs/${runId}`, { signal });
      if (result?.run?.id !== runId || !Array.isArray(result.records) || result.records.some((row) => row.run_id !== runId)) {
        throw new Error('Invalid domain check detail');
      }
      return result;
    },
    retry: false,
    refetchInterval: ({ state }) => state.status === 'success' && state.data?.run.status === 'running' ? interval : false
  });
  const run = detail.data?.run;
  const records = detail.data?.records ?? [];
  const rows = failuresOnly ? records.filter((row) => row.status !== 'healthy') : records;
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(totalPages, page);
  const interrupted = run?.error_message === 'domain check interrupted by service restart';

  return (
    <DialogShell open titleId={titleId} onClose={onClose} style={{ width: 'min(100%, 44rem)' }}>
      <div className="modal-header">
        <div>
          <h2 id={titleId}>{zh ? '巡检详情' : 'Check details'} <span className="font-mono text-sm font-normal text-[var(--muted)]">#{runId}</span></h2>
        </div>
        <div className="flex items-center gap-1.5">
          <IconButton className="modal-close-btn" title={text.admin.refresh} disabled={detail.isFetching} onClick={() => detail.refetch()}>
            <RefreshCw size={15} className={detail.isFetching ? 'animate-spin' : ''} />
          </IconButton>
          <IconButton className="modal-close-btn" title={text.common.close} onClick={onClose}><X size={16} /></IconButton>
        </div>
      </div>
      <div className="modal-body grid min-w-0 gap-3.5 text-sm" aria-busy={detail.isFetching}>
        {detail.isLoading && <p role="status" className="m-0 text-xs text-[var(--muted)]">{text.common.loading}</p>}
        {detail.isError && (
          <div role="alert" className="batch-alert-banner">
            <span>{zh ? '无法读取巡检详情。' : 'Could not load check details.'}</span>
            <Button type="button" variant="secondary" size="sm" disabled={detail.isFetching} onClick={() => detail.refetch()}>
              {text.common.retry}
            </Button>
          </div>
        )}
        {run && !detail.isError && (
          <>
            <div className="admin-check-summary-bar">
              <div className="batch-stat-pills">
                <span className="batch-stat-pill">
                  <span>{domainCheckStatusLabel(run.status)}</span>
                  <span className="batch-stat-pill-value">{run.checked}/{run.total}</span>
                </span>
                <span className="batch-stat-pill is-good">
                  <span>{text.admin.dnsCheck.colPassed}</span>
                  <span className="batch-stat-pill-value">{run.passed}</span>
                </span>
                <span className="batch-stat-pill is-bad">
                  <span>{text.admin.dnsCheck.colFailed}</span>
                  <span className="batch-stat-pill-value">{run.failed}</span>
                </span>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--foreground)]">
                <input type="checkbox" checked={failuresOnly} onChange={(event) => {
                  setFailuresOnly(event.target.checked);
                  setPage(1);
                }} />
                {zh ? '只看异常' : 'Issues only'}
              </label>
            </div>
            {(run.status === 'failed' || run.status === 'canceled') && (
              <p role="status" className="batch-notice-inset m-0">
                {interrupted
                  ? (zh ? '服务重启中断了巡检，仅显示已保存的结果。' : 'The service restarted during this check. Only saved results are shown.')
                  : (zh ? '巡检未正常完成，仅显示已保存的结果。' : 'The check did not finish normally. Only saved results are shown.')}
              </p>
            )}
            {rows.length === 0 && <p className="m-0 py-4 text-center text-xs text-[var(--muted)]">{zh ? '暂无符合条件的巡检结果' : 'No matching check results yet'}</p>}
            <ul className="divide-y divide-[var(--border)]">
              {rows.slice((current - 1) * pageSize, current * pageSize).map((row) => {
                const passed = row.status === 'healthy';
                const failed = row.status === 'unhealthy';
                return (
                  <li key={row.id} className="admin-check-record-row">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="font-mono text-xs font-semibold text-[var(--foreground)]">{row.domain}</strong>
                        <SeverityPill severity={passed ? 'ok' : failed ? 'critical' : 'warning'}>
                          {passed ? (zh ? '通过' : 'Passed') : failed ? (zh ? '异常' : 'Failed') : (zh ? '无法核实' : 'Inconclusive')}
                        </SeverityPill>
                      </div>
                      <span className="font-mono text-xs tabular-nums text-[var(--muted)]">{row.duration_ms} ms</span>
                    </div>
                    <div className="admin-check-record-meta">
                      <span>{zh ? '预期 MX' : 'Expected MX'} · <span className="font-mono text-[var(--foreground)]">{row.expected_mx || '—'}</span></span>
                      <span>{zh ? '查询到的 MX' : 'Observed MX'} · <span className="font-mono text-[var(--foreground)]">{mxRecords(row.mx_records_json) || '—'}</span></span>
                      {failed && !row.wildcard_ok && <span className="text-[var(--bad)]">{zh ? '泛域名 MX 未通过' : 'Wildcard MX failed'}</span>}
                      {row.error_message && <span>{row.error_message}</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
            {totalPages > 1 && (
              <PaginationControls page={current} totalPages={totalPages} totalItems={rows.length} onPageChange={setPage} />
            )}
          </>
        )}
      </div>
    </DialogShell>
  );
}
