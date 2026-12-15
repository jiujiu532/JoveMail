import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { DataTable, IconButton, InfoTip, PaginationControls } from '../../../components/shared';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import { SeverityPill } from '../components/SeverityPill';
import {
  queryErrorMessage,
  quotaReasonLabel,
  quotaSummary
} from '../utils/adminFormatting';
import { useAdminQuotaAlertsQuery } from '../hooks/useAdminQueries';

const QUOTA_ALERT_PAGE_SIZE_OPTIONS = [8, 20, 50] as const;

export function AdminQuotaAlertsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const setPage = useAppStore((state) => state.setPage);
  const quotaAlertsUrlState = useTableUrlState({
    defaultPageSize: 8,
    pageParam: 'quotaPage',
    pageSizeParam: 'quotaPageSize',
    pageSizeOptions: QUOTA_ALERT_PAGE_SIZE_OPTIONS
  });
  const quotaAlerts = useAdminQuotaAlertsQuery(quotaAlertsUrlState.page, quotaAlertsUrlState.pageSize);
  const quotaPage = quotaAlerts.data;
  const refreshQuotaAlerts = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.quotaAlertsRoot });
  };

  const quotaTotal = quotaPage?.total ?? 0;

  return (
    <AdminPageFrame title={text.page['admin-quota-alerts']}>
      <div className="admin-ledger-stack" id="admin-quota-alerts">
        <div className="console-list-toolbar" role="toolbar" aria-label={text.admin.quotaAlerts.title}>
          <div className="console-list-toolbar-row">
            <div className="console-list-toolbar-left">
              <span className="admin-toolbar-stat-chip">
                <span
                  className={`admin-toolbar-stat-dot ${quotaTotal > 0 ? 'is-warn' : 'is-ok'}`}
                  aria-hidden="true"
                />
                <span>{isZh ? `当前 ${quotaTotal} 条预警` : `${quotaTotal} alerts`}</span>
              </span>
            </div>
            <div className="console-list-toolbar-right">
              <div className="console-list-toolbar-utils">
                <InfoTip
                  wide
                  text={
                    isZh
                      ? '监控接近或触发配额上限的用户与域名。'
                      : 'Monitor users and domains approaching or exceeding quota limits.'
                  }
                />
                <IconButton
                  title={text.admin.refresh}
                  onClick={refreshQuotaAlerts}
                  disabled={quotaAlerts.isFetching}
                  className={quotaAlerts.isFetching ? 'is-pending' : ''}
                >
                  <RefreshCw size={15} />
                </IconButton>
              </div>
              <div className="console-list-toolbar-actions">
                <button
                  className="btn-secondary"
                  type="button"
                  onClick={() => setPage('users')}
                  aria-label={text.admin.quotaAlerts.goToUsers || text.admin.domainHealth.goToUsers}
                >
                  {text.admin.quotaAlerts.goToUsers || text.admin.domainHealth.goToUsers}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="console-list-table-box">
          <DataTable
            ariaLabel={text.admin.quotaAlerts.title}
            density="compact"
            emptyLabel={text.admin.quotaAlerts.empty}
            emptyTone="ok"
            emptyIcon={<ShieldCheck size={18} strokeWidth={1.65} />}
            emptyDescription={
              isZh
                ? '当前所有用户与域名均在安全配额内。'
                : 'All users and domains are currently within safe quota limits.'
            }
            loading={quotaAlerts.isLoading}
            loadingLabel={text.common.loading}
            error={quotaAlerts.isError}
            errorLabel={queryErrorMessage(quotaAlerts.error, text.admin.quotaAlerts.empty)}
            retryLabel={text.common.retry}
            onRetry={() => quotaAlerts.refetch()}
            retryPending={quotaAlerts.isFetching}
            columns={[
              { key: 'target', header: text.admin.quotaAlerts.colTarget, minWidth: '12rem' },
              { key: 'severity', header: text.admin.quotaAlerts.colSeverity, align: 'center', width: '8rem' },
              { key: 'usage', header: text.admin.quotaAlerts.colUsage, align: 'right', minWidth: '10rem' },
              { key: 'last-used', header: text.admin.quotaAlerts.colLastUsed, width: '8rem' }
            ]}
            rows={(quotaPage?.items || []).map((alert) => ({
              key: `${alert.kind}-${alert.id}`,
              cells: [
                <div className="admin-domain-cell">
                  <b>{alert.label}</b>
                  <small>{quotaAlertKindLabel(alert.kind, alert.owner, text)}</small>
                </div>,
                <SeverityPill severity={alert.severity}>{quotaReasonLabel(alert)}</SeverityPill>,
                quotaSummary(alert),
                relativeTime(alert.last_used_at)
              ]
            }))}
          />
        </div>

        <div className="console-list-pager-bar">
          <PaginationControls
            page={quotaPage?.page || quotaAlertsUrlState.page}
            totalPages={quotaPage?.total_pages || 1}
            totalItems={quotaPage?.total}
            onPageChange={quotaAlertsUrlState.setPage}
            rowsPerPage={quotaAlertsUrlState.pageSize}
            rowsPerPageOptions={[...QUOTA_ALERT_PAGE_SIZE_OPTIONS]}
            onRowsPerPageChange={quotaAlertsUrlState.setPageSize}
            rowsPerPageLabel={text.common.rowsPerPage}
          />
        </div>
      </div>
    </AdminPageFrame>
  );
}

export function quotaAlertKindLabel(
  kind: string,
  owner: string | undefined,
  text: ReturnType<typeof useText>
) {
  if (kind === 'api_key') {
    return owner
      ? text.admin.quotaAlerts.kindAPIKeyWithOwner.replace('{owner}', owner)
      : text.admin.quotaAlerts.kindAPIKey;
  }
  return text.admin.quotaAlerts.kindUser;
}
