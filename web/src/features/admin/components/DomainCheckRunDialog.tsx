import { useQuery } from '@tanstack/react-query';
import { RefreshCw, X } from 'lucide-react';
import { useId, useState } from 'react';
import { api } from '../../../api';
import { DialogShell, IconButton, PaginationControls } from '../../../components/shared';
import { useVisibleRefetchInterval } from '../../../hooks/useVisibleRefetchInterval';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import type { DomainCheckRunDetail } from '../../../types';
import { domainCheckStatusLabel } from '../utils/adminFormatting';
import { SeverityPill } from './SeverityPill';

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
    <DialogShell titleId={titleId} onClose={onClose} style={{ width: 'min(100%, 42rem)' }}>
      <div className="modal-header">
        <h2 id={titleId}>{zh ? '巡检详情' : 'Check details'} #{runId}</h2>
        <div className="flex gap-1">
          <IconButton title={text.admin.refresh} disabled={detail.isFetching} onClick={() => detail.refetch()}>
            <RefreshCw size={15} />
          </IconButton>
          <IconButton title={text.common.close} onClick={onClose}><X size={16} /></IconButton>
        </div>
      </div>
      <div className="grid min-w-0 gap-3 text-sm" aria-busy={detail.isFetching}>
        {detail.isLoading && <p role="status">{text.common.loading}</p>}
        {detail.isError && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2">
            {zh ? '无法读取巡检详情。' : 'Could not load check details.'}
            <button type="button" className="btn-ghost btn-sm" disabled={detail.isFetching} onClick={() => detail.refetch()}>
              {text.common.retry}
            </button>
          </div>
        )}
        {run && !detail.isError && (
          <>
            <div className="flex flex-wrap items-center gap-3 tabular-nums">
              <span>{domainCheckStatusLabel(run.status)} · {run.checked}/{run.total}</span>
              <span>{text.admin.dnsCheck.colPassed} {run.passed}</span>
              <span>{text.admin.dnsCheck.colFailed} {run.failed}</span>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={failuresOnly} onChange={(event) => {
                  setFailuresOnly(event.target.checked);
                  setPage(1);
                }} />
                {zh ? '只看异常' : 'Issues only'}
              </label>
            </div>
            {(run.status === 'failed' || run.status === 'canceled') && (
              <p role="status" className="text-[var(--muted)]">
                {interrupted
                  ? (zh ? '服务重启中断了巡检，仅显示已保存的结果。' : 'The service restarted during this check. Only saved results are shown.')
                  : (zh ? '巡检未正常完成，仅显示已保存的结果。' : 'The check did not finish normally. Only saved results are shown.')}
              </p>
            )}
            {rows.length === 0 && <p>{zh ? '暂无符合条件的巡检结果' : 'No matching check results yet'}</p>}
            <ul className="divide-y divide-[var(--border)]">
              {rows.slice((current - 1) * pageSize, current * pageSize).map((row) => {
                const passed = row.status === 'healthy';
                const failed = row.status === 'unhealthy';
                return (
                  <li key={row.id} className="grid min-w-0 gap-1 py-3 [overflow-wrap:anywhere]">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong>{row.domain}</strong>
                      <SeverityPill severity={passed ? 'ok' : failed ? 'critical' : 'warning'}>
                        {passed ? (zh ? '通过' : 'Passed') : failed ? (zh ? '异常' : 'Failed') : (zh ? '无法核实' : 'Inconclusive')}
                      </SeverityPill>
                      <span className="text-xs text-[var(--muted)]">{row.duration_ms} ms</span>
                    </div>
                    <span>{zh ? '预期 MX' : 'Expected MX'} · {row.expected_mx || '—'}</span>
                    <span>{zh ? '查询到的 MX' : 'Observed MX'} · {mxRecords(row.mx_records_json) || '—'}</span>
                    {failed && !row.wildcard_ok && <span>{zh ? '泛域名 MX 未通过' : 'Wildcard MX failed'}</span>}
                    {row.error_message && <span className="text-[var(--muted)]">{row.error_message}</span>}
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
