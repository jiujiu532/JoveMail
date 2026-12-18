import { useState } from 'react';
import { RefreshCw, Send, X } from 'lucide-react';
import { useAppStore } from '../../../store';
import type { WebhookDeliveryDTO, WebhookEndpointDTO } from '../types';
import { useWebhookDeliveriesQuery } from '../queries';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { DataTable, DialogShell, IconButton, PaginationControls } from '../../../components/shared';
import { Badge } from '../../../components/ui';

type WebhookDeliveriesDialogProps = {
  endpoint: WebhookEndpointDTO;
  onClose: () => void;
};

export function WebhookDeliveriesDialog({ endpoint, onClose }: WebhookDeliveriesDialogProps) {
  const text = useText();
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const [page, setPage] = useState(1);
  const deliveries = useWebhookDeliveriesQuery(endpoint.id, page);

  return (
    <DialogShell
      className="modal-panel automation-log-modal"
      titleId="webhook-deliveries-title"
      descriptionId="webhook-deliveries-desc"
      onClose={onClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="webhook-deliveries-title">{text.webhooks.deliveriesTitle}</h2>
          <p id="webhook-deliveries-desc">{endpoint.name}</p>
        </div>
        <div className="table-actions">
          <IconButton title={text.common.refresh} onClick={() => void deliveries.refetch()} disabled={deliveries.isFetching}>
            <RefreshCw size={15} className={deliveries.isFetching ? 'animate-spin' : ''} />
          </IconButton>
          <IconButton title={text.common.close} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
      </div>
      <div className="automation-modal-body">
        {deliveries.isError && (
          <p role="alert" className="automation-hint">
            {isZh ? '投递记录读取失败，显示的记录可能已过期。请刷新重试。' : 'Could not load deliveries. Records may be stale. Refresh to retry.'}
          </p>
        )}
        <DataTable
          ariaLabel={text.webhooks.deliveriesTitle}
          density="compact"
          loading={deliveries.isLoading}
          loadingLabel={text.common.loading}
          columns={[
            { key: 'delivery', header: text.webhooks.delivery, minWidth: '12rem' },
            { key: 'event', header: text.webhooks.event, width: '10rem' },
            { key: 'status', header: text.webhooks.status, align: 'center', width: '7rem' },
            { key: 'attempts', header: text.webhooks.attempts, align: 'right', width: '6rem' },
            { key: 'next', header: text.webhooks.nextAttempt, width: '8rem' },
            { key: 'response', header: text.webhooks.response, width: '7rem' },
            { key: 'error', header: text.webhooks.error, minWidth: '14rem' }
          ]}
          emptyLabel={deliveries.isError ? (isZh ? '记录暂不可用' : 'Records unavailable') : text.webhooks.noDeliveries}
          emptyTone="neutral"
          emptyIcon={<Send size={18} strokeWidth={1.65} />}
          rows={(deliveries.data?.items || []).map((delivery) => ({
            key: delivery.id,
            cells: [
              <code className="automation-code">{delivery.id}</code>,
              delivery.event_type === 'endpoint.test' ? (isZh ? '端点测试' : 'Endpoint test') : delivery.event_type,
              deliveryStatus(delivery, text),
              `${delivery.attempt_count}/${delivery.max_attempts}`,
              delivery.next_attempt_at && (delivery.status === 'retry' || delivery.status === 'pending') ? relativeTime(delivery.next_attempt_at) : '-',
              delivery.response_status || '-',
              <span className="automation-muted-cell">{deliveryReason(delivery, isZh)}</span>
            ]
          }))}
        />
        <PaginationControls page={deliveries.data?.page || page} totalPages={deliveries.data?.total_pages || 1} onPageChange={setPage} />
      </div>
    </DialogShell>
  );
}

// 只展示公开分类。接收端正文和网络错误原文可能带有敏感内容。
function deliveryReason(delivery: WebhookDeliveryDTO, isZh: boolean) {
  if (delivery.status !== 'failed' && delivery.status !== 'retry') return '-';
  switch (delivery.error) {
    case 'endpoint disabled':
      return isZh ? '端点已停用，投递已停止' : 'Delivery stopped because the endpoint was disabled';
    case 'message_deleted':
    case 'mailbox_deleted':
    case 'domain_deleted':
      return isZh ? '来源已删除' : 'Source deleted';
    case 'message_expired':
      return isZh ? '邮件已过期' : 'Message expired';
    case 'webhook host address is not allowed':
    case 'webhook host is not allowed':
      return isZh ? '端点地址不受支持' : 'Endpoint address not allowed';
    case 'webhook host lookup failed':
      return isZh ? '域名解析失败' : 'Host lookup failed';
    case 'webhook request timed out':
      return isZh ? '请求超时' : 'Request timed out';
    case 'webhook response read failed':
      return isZh ? '响应读取失败' : 'Could not read the response';
    default:
      if (delivery.response_status) return `HTTP ${delivery.response_status}`;
      return isZh ? '投递失败，请检查端点配置' : 'Delivery failed. Check the endpoint settings.';
  }
}

function deliveryStatus(delivery: WebhookDeliveryDTO, text: ReturnType<typeof useText>) {
  const variant = delivery.status === 'succeeded' ? 'success' : delivery.status === 'failed' ? 'danger' : 'warning';
  return <Badge variant={variant} size="sm">{text.webhooks.deliveryStatus[delivery.status] || delivery.status}</Badge>;
}
