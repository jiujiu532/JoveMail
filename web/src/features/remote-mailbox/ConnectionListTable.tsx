import { KeyRound, Mail, RefreshCw, Tags, Trash2 } from 'lucide-react';
import { EmptyState, StatusPill } from '../../components/shared';
import { Button } from '../../components/ui';
import { providerLabel } from './familyConfig';
import type { FamilyConfig, RemoteConnection } from './types';
import { HEALTHY_STATUSES, REAUTH_STATUSES } from './types';

type Props = {
  config: FamilyConfig;
  list: RemoteConnection[];
  loading: boolean;
  errorMessage?: string;
  loadingLabel: string;
  syncPending: boolean;
  deletePending: boolean;
  onOpenMessages: (connection: RemoteConnection) => void;
  onOpenAliases: (connection: RemoteConnection) => void;
  onOpenCredentials: (connection: RemoteConnection) => void;
  onSync: (id: number) => void;
  onDelete: (connection: RemoteConnection) => void;
};

export function ConnectionListTable({
  config,
  list,
  loading,
  errorMessage,
  loadingLabel,
  syncPending,
  deletePending,
  onOpenMessages,
  onOpenAliases,
  onOpenCredentials,
  onSync,
  onDelete
}: Props) {
  if (errorMessage) return <EmptyState label={errorMessage} />;
  if (loading) return <EmptyState label={loadingLabel} />;
  if (list.length === 0) return <EmptyState label={config.emptyLabel} />;

  return (
    <div className="data-table-wrap automation-table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>类型</th>
            <th>地址</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {list.map((row) => {
            const needsReauth = REAUTH_STATUSES.has(row.status);
            const healthy = HEALTHY_STATUSES.has(row.status) && !needsReauth;
            return (
              <tr key={row.id}>
                <td>
                  <span className="automation-primary-cell">{providerLabel(row.provider_kind)}</span>
                  {row.display_name ? <div className="automation-muted-cell">{row.display_name}</div> : null}
                </td>
                <td>
                  <span className="automation-muted-cell">{row.address}</span>
                </td>
                <td>
                  <StatusPill ok={healthy}>{row.status}</StatusPill>
                  {row.last_error ? <div className="automation-error-line">{row.last_error}</div> : null}
                  {needsReauth ? (
                    <div className="automation-error-line">需要重新授权 / 更新 refresh token</div>
                  ) : null}
                </td>
                <td className="table-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Mail size={14} />}
                    onClick={() => onOpenMessages(row)}
                  >
                    邮件
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Tags size={14} />}
                    onClick={() => onOpenAliases(row)}
                  >
                    别名
                  </Button>
                  {config.supportsCredentialsUpdate ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      leadingIcon={<KeyRound size={14} />}
                      onClick={() => onOpenCredentials(row)}
                    >
                      凭证
                    </Button>
                  ) : null}
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon={<RefreshCw size={14} />}
                    disabled={syncPending}
                    onClick={() => onSync(row.id)}
                  >
                    同步
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    leadingIcon={<Trash2 size={14} />}
                    disabled={deletePending}
                    onClick={() => onDelete(row)}
                  >
                    删除
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
