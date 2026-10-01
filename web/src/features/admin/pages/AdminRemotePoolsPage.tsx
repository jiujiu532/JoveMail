import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { MailPlaneFamily, MailPlanes, MessageSummary, PaginatedResponse } from '../../../api';
import { patchJSON } from '../../../api';
import { ConfirmModal, DataTable, EmptyState, PaginationControls } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { useMailPlanes } from '../../../hooks/useMailPlanes';
import { queryKeys } from '../../../lib/queryKeys';
import { remoteFamilyLabel } from '../../../lib/remoteFamilies';
import { useText } from '../../../locales';
import {
  deleteAdminRemoteInventoryMessage,
  listAdminRemoteInventory,
  listAdminRemoteInventoryMessages,
  remoteMailboxKeys,
  type AdminRemoteInventoryItem
} from '../../remote-mailbox/remoteMailboxApi';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { queryErrorMessage } from '../utils/adminFormatting';

const INVENTORY_PAGE_SIZE = 20;
const MESSAGE_PAGE_SIZE = 20;

function canDeleteProvider(kind: string) {
  return kind === 'microsoft_graph';
}

function isLeased(row: AdminRemoteInventoryItem) {
  return Boolean(row.assignee_user_id) && row.assignment_status === 'active';
}

function normalizeAdminMessages(
  data: PaginatedResponse<MessageSummary> | MessageSummary[] | undefined
): PaginatedResponse<MessageSummary> {
  if (!data) {
    return { items: [], page: 1, per_page: MESSAGE_PAGE_SIZE, total: 0, total_pages: 1 };
  }
  if (Array.isArray(data)) {
    return { items: data, page: 1, per_page: data.length || MESSAGE_PAGE_SIZE, total: data.length, total_pages: 1 };
  }
  return data;
}

export function AdminRemotePoolsPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const [families, setFamilies] = useState<MailPlaneFamily[]>([]);
  const [inventoryPage, setInventoryPage] = useState(1);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [messagePage, setMessagePage] = useState(1);
  const [pendingDelete, setPendingDelete] = useState<{
    message: MessageSummary;
    deleteProvider: boolean;
  } | null>(null);

  useEffect(() => {
    if (!planes.data) return;
    setFamilies(planes.data.families.map((row) => ({ ...row })));
  }, [planes.data]);

  const save = useMutation({
    mutationFn: () => patchJSON<MailPlanes>('/api/admin/mail-planes', { families }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.mailPlanes, data);
      queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      toast.success(text.adminPlaceholders.planesSaved);
    },
    onError: (error: Error) => toast.error(error.message)
  });

  const inventory = useQuery({
    queryKey: remoteMailboxKeys.adminInventory({ page: inventoryPage, perPage: INVENTORY_PAGE_SIZE }),
    queryFn: () => listAdminRemoteInventory({ page: inventoryPage, perPage: INVENTORY_PAGE_SIZE })
  });
  const inventoryItems = inventory.data?.items ?? [];
  const selected = inventoryItems.find((row) => row.id === selectedId) ?? null;

  useEffect(() => {
    setMessagePage(1);
  }, [selectedId]);

  const messages = useQuery({
    queryKey: remoteMailboxKeys.adminInventoryMessages(selectedId ?? 0, messagePage),
    queryFn: () => listAdminRemoteInventoryMessages(selectedId ?? 0, { page: messagePage, perPage: MESSAGE_PAGE_SIZE }),
    enabled: Boolean(selectedId)
  });
  const messagePageData = normalizeAdminMessages(messages.data);

  const removeMessage = useMutation({
    mutationFn: (input: { connectionId: number; messageId: string; deleteProvider: boolean }) =>
      deleteAdminRemoteInventoryMessage(input.connectionId, input.messageId, {
        delete_provider: input.deleteProvider
      }),
    onSuccess: async () => {
      toast.success(text.adminPlaceholders.deleteFreed);
      setPendingDelete(null);
      if (selectedId) {
        await queryClient.invalidateQueries({
          queryKey: ['admin-remote-inventory-messages', selectedId]
        });
      }
    },
    onError: (error: Error) => toast.error(error.message)
  });

  const confirmDescription = useMemo(() => {
    if (!pendingDelete || !selected) return '';
    if (!pendingDelete.deleteProvider) return text.adminPlaceholders.deleteCopyConfirm;
    if (isLeased(selected)) return text.adminPlaceholders.deleteProviderLeasedConfirm;
    return text.adminPlaceholders.deleteProviderConfirm;
  }, [pendingDelete, selected, text.adminPlaceholders]);

  return (
    <AdminPageFrame
      title={text.page['admin-remote-pools']}
      description={text.adminPlaceholders.poolsDesc}
      isLoading={planes.isLoading}
      error={planes.error instanceof Error ? planes.error : null}
      onRetry={() => planes.refetch()}
      actions={(
        <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
          {text.adminPlaceholders.savePlanes}
        </Button>
      )}
    >
      {families.length === 0 ? (
        <EmptyState label={text.adminPlaceholders.empty} />
      ) : (
        <section className="panel grid gap-3 p-4">
          {families.map((row, index) => (
            <div key={row.family} className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-3 last:border-b-0 last:pb-0">
              <strong>{remoteFamilyLabel(row.family, text)}</strong>
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-sm">
                  <span>{text.adminPlaceholders.sellEnabled}</span>
                  <Switch
                    checked={row.sell_enabled}
                    onCheckedChange={(checked) => {
                      setFamilies((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index ? { ...item, sell_enabled: checked } : item
                        )
                      );
                    }}
                  />
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <span>{text.adminPlaceholders.reclaimHours}</span>
                  <Input
                    controlSize="sm"
                    type="number"
                    min={0}
                    value={String(row.reclaim_hours)}
                    onChange={(event) => {
                      const next = Number(event.target.value);
                      setFamilies((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, reclaim_hours: Number.isFinite(next) && next >= 0 ? next : 0 }
                            : item
                        )
                      );
                    }}
                  />
                </label>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="panel admin-table-panel">
        <div className="panel-header admin-panel-header">
          <div>
            <h2>{text.adminPlaceholders.inventory}</h2>
            <p>{text.adminPlaceholders.inventoryHint}</p>
          </div>
        </div>
        <DataTable
          ariaLabel={text.adminPlaceholders.inventory}
          density="compact"
          emptyLabel={text.adminPlaceholders.inventoryEmpty}
          loading={inventory.isLoading}
          loadingLabel={text.common.loading}
          error={inventory.isError}
          errorLabel={queryErrorMessage(inventory.error, text.adminPlaceholders.inventoryEmpty)}
          retryLabel={text.common.retry}
          onRetry={() => inventory.refetch()}
          retryPending={inventory.isFetching}
          columns={[
            { key: 'address', header: text.adminPlaceholders.colAddress, minWidth: '14rem' },
            { key: 'provider', header: text.adminPlaceholders.colProvider, width: '8rem' },
            { key: 'status', header: text.adminPlaceholders.colInventoryStatus, width: '8rem' },
            { key: 'assignee', header: text.adminPlaceholders.colAssignee, width: '8rem' },
            { key: 'assigned', header: text.adminPlaceholders.colAssignedAt, width: '10rem' }
          ]}
          rows={inventoryItems.map((row) => ({
            key: row.id,
            selected: selectedId === row.id,
            cells: [
              {
                content: (
                  <button
                    type="button"
                    className="min-w-0 text-left"
                    onClick={() => setSelectedId(row.id)}
                  >
                    <b className="block truncate">{row.display_name || row.address}</b>
                    <small className="block truncate text-[var(--muted)]">{row.address}</small>
                  </button>
                )
              },
              canDeleteProvider(row.provider_kind)
                ? text.adminPlaceholders.providerGraph
                : text.adminPlaceholders.providerImap,
              row.inventory_status,
              isLeased(row) ? `${text.adminPlaceholders.leased} #${row.assignee_user_id}` : '—',
              row.assigned_at ? new Date(row.assigned_at).toLocaleString() : '—'
            ]
          }))}
        />
        <PaginationControls
          page={inventory.data?.page || inventoryPage}
          totalPages={inventory.data?.total_pages || 1}
          onPageChange={setInventoryPage}
        />
      </section>

      {selected ? (
        <section className="panel admin-table-panel">
          <div className="panel-header admin-panel-header">
            <div>
              <h2>{text.adminPlaceholders.screenDelete}</h2>
              <p>{selected.address}</p>
            </div>
          </div>
          <DataTable
            ariaLabel={text.adminPlaceholders.screenDelete}
            density="compact"
            emptyLabel={text.inbox.empty}
            loading={messages.isLoading}
            loadingLabel={text.common.loading}
            error={messages.isError}
            errorLabel={queryErrorMessage(messages.error, text.inbox.empty)}
            retryLabel={text.common.retry}
            onRetry={() => messages.refetch()}
            retryPending={messages.isFetching}
            columns={[
              { key: 'subject', header: text.inbox.messages, minWidth: '12rem' },
              { key: 'from', header: text.adminPlaceholders.colFrom, minWidth: '10rem' },
              { key: 'actions', role: 'actions', header: text.adminPlaceholders.screenDelete, width: '14rem' }
            ]}
            rows={messagePageData.items.map((message) => ({
              key: message.id,
              cells: [
                message.subject || text.common.noSubject,
                message.from_address,
                {
                  content: (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setPendingDelete({ message, deleteProvider: false })}
                      >
                        {text.adminPlaceholders.deleteCopy}
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={!canDeleteProvider(selected.provider_kind)}
                        title={
                          canDeleteProvider(selected.provider_kind)
                            ? undefined
                            : text.adminPlaceholders.deleteProviderDisabled
                        }
                        onClick={() => {
                          if (!canDeleteProvider(selected.provider_kind)) return;
                          setPendingDelete({ message, deleteProvider: true });
                        }}
                      >
                        {text.adminPlaceholders.deleteProvider}
                      </Button>
                    </div>
                  )
                }
              ]
            }))}
          />
          <PaginationControls
            page={messagePageData.page || messagePage}
            totalPages={messagePageData.total_pages || 1}
            onPageChange={setMessagePage}
          />
        </section>
      ) : (
        <EmptyState label={text.adminPlaceholders.pickInventoryRow} />
      )}

      <ConfirmModal
        open={Boolean(pendingDelete && selected)}
        title={
          pendingDelete?.deleteProvider
            ? text.adminPlaceholders.deleteProvider
            : text.adminPlaceholders.deleteCopy
        }
        description={confirmDescription}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        danger
        confirmLoading={removeMessage.isPending}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete || !selected) return;
          removeMessage.mutate({
            connectionId: selected.id,
            messageId: pendingDelete.message.id,
            deleteProvider: pendingDelete.deleteProvider
          });
        }}
      />
    </AdminPageFrame>
  );
}
