import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Inbox, Layers, Mail, MousePointerClick } from 'lucide-react';
import { toast } from 'sonner';
import type { MailPlaneFamily, MailPlanes, MessageSummary, PaginatedResponse } from '../../../api';
import { patchJSON } from '../../../api';
import { ConfirmModal, DataTable, EmptyState, InfoTip, PaginationControls } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { useAdvancedCatalog, useMailPlanes } from '../../../hooks/useMailPlanes';
import { queryKeys } from '../../../lib/queryKeys';
import { isHostedRemoteFamily, PURCHASABLE_FAMILY, remoteFamilyLabel } from '../../../lib/remoteFamilies';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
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

type FamilyDraft = Partial<Pick<MailPlaneFamily, 'sell_enabled' | 'bind_enabled' | 'reclaim_hours'>>;
type PoolLabels = ReturnType<typeof useText>['adminPlaceholders'];

function familyCapability(family: string, labels: PoolLabels) {
  if (family === PURCHASABLE_FAMILY) return labels.saleAndBinding;
  return isHostedRemoteFamily(family) ? labels.bindingOnly : labels.presetOnly;
}

// 服务端按类型整行替换，缺字段或重复的行不能作为编辑基准。
function completeFamilies(rows: MailPlaneFamily[] | undefined, drafts: Record<string, FamilyDraft>) {
  if (!Array.isArray(rows) || rows.some((row) =>
    typeof row?.family !== 'string' || !row.family || typeof row.sell_enabled !== 'boolean' ||
    !Number.isSafeInteger(row.reclaim_hours) || row.reclaim_hours < 0
  )) return [];
  const names = new Set(rows.map((row) => row.family));
  // 刷新漏掉正在编辑的行时，不能只提交其余行再清空全部草稿。
  const missingDraft = Object.entries(drafts).some(([family, draft]) => Object.keys(draft).length > 0 && !names.has(family));
  return names.size === rows.length && !missingDraft ? rows : [];
}

function supplyStatus(
  enabled: boolean | undefined,
  saved: MailPlaneFamily | undefined,
  catalog: ReturnType<typeof useAdvancedCatalog>,
  labels: PoolLabels
) {
  if (enabled === undefined) return labels.settingsUnverified;
  if (!enabled) return labels.checkAccess;
  if (!saved) return labels.settingsUnverified;
  if (catalog.isFetching) return labels.checkingSupply;
  if (!catalog.isSuccess || catalog.isStale || !Array.isArray(catalog.data?.items)) return labels.supplyUnverified;

  // 目录只列已开售类型。设置和汇总必须一致，不能从下方库存分页推算。
  if (catalog.data.items.some((item) => !item?.family || item.sell_enabled !== true)) return labels.supplyUnverified;
  const listed = catalog.data.items.filter((item) => item.family === PURCHASABLE_FAMILY);
  if (!saved.sell_enabled) return listed.length === 0 ? labels.checkSale : labels.supplyUnverified;
  if (listed.length !== 1) return labels.supplyUnverified;
  const { available } = listed[0];
  if (!Number.isSafeInteger(available) || available < 0) return labels.supplyUnverified;
  return available === 0 ? labels.checkStock : labels.siteStock.replace('{count}', String(available));
}

export function AdminRemotePoolsPage({ embedded = false }: { embedded?: boolean }) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const labels = text.adminPlaceholders;
  const queryClient = useQueryClient();
  const planes = useMailPlanes();
  const catalog = useAdvancedCatalog();
  const [drafts, setDrafts] = useState<Record<string, FamilyDraft>>({});
  const [presetsExpanded, setPresetsExpanded] = useState(false);
  const savedFamilies = completeFamilies(planes.data?.families, drafts);
  const savedOutlook = savedFamilies.find((row) => row.family === PURCHASABLE_FAMILY);
  const enabled = planes.isSuccess && !planes.isStale && !planes.isFetching &&
    typeof planes.data?.advanced_enabled === 'boolean' ? planes.data.advanced_enabled : undefined;
  const families = savedFamilies.map((saved) => ({ ...saved, ...drafts[saved.family] }));
  const [inventoryPage, setInventoryPage] = useState(1);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [messagePage, setMessagePage] = useState(1);
  const [pendingDelete, setPendingDelete] = useState<{
    message: MessageSummary;
    deleteProvider: boolean;
  } | null>(null);

  // 只覆盖手动修改的字段。刷新后即使类型顺序变化，也保留草稿并采用其余新值。
  function edit<K extends keyof FamilyDraft>(saved: MailPlaneFamily, key: K, value: MailPlaneFamily[K]) {
    setDrafts((current) => {
      const next = { ...current[saved.family], [key]: value };
      if (saved[key] === value) delete next[key];
      return { ...current, [saved.family]: next };
    });
  }

  const changed = (row: MailPlaneFamily, index: number) =>
    row.sell_enabled !== savedFamilies[index].sell_enabled ||
    row.reclaim_hours !== savedFamilies[index].reclaim_hours ||
    (isHostedRemoteFamily(row.family) &&
      (row.bind_enabled !== false) !== (savedFamilies[index].bind_enabled !== false));

  const hasChanges = families.some(changed);

  const save = useMutation({
    mutationFn: () => patchJSON<MailPlanes>('/api/admin/mail-planes', { families: families.filter(changed) }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.mailPlanes, data);
      setDrafts({});
      queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      toast.success(labels.poolsSaved);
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

  // 超过 4 个厂商时（生产环境 11 个），主视图聚焦真正可用的核心厂商（Outlook / Gmail），其余占位预设渐进式收纳。
  const indexedFamilies = families.map((row, index) => ({ row, saved: savedFamilies[index], index }));
  const shouldFoldPresets = indexedFamilies.length > 4;
  const activeFamilies = shouldFoldPresets
    ? indexedFamilies.filter(({ row }) => row.family === PURCHASABLE_FAMILY || isHostedRemoteFamily(row.family))
    : indexedFamilies;
  const presetFamilies = shouldFoldPresets
    ? indexedFamilies.filter(({ row }) => row.family !== PURCHASABLE_FAMILY && !isHostedRemoteFamily(row.family))
    : [];
  const presetDirtyCount = presetFamilies.filter(({ row, index }) => changed(row, index)).length;

  const renderFamilyRow = (
    { row, saved, index }: { row: MailPlaneFamily; saved: MailPlaneFamily; index: number },
    variant: 'core' | 'preset'
  ) => {
    const name = remoteFamilyLabel(row.family, text);
    const isChanged = changed(row, index);
    const capability = familyCapability(row.family, labels);
    const savedTooltip =
      isChanged && enabled !== undefined
        ? (saved.sell_enabled ? labels.savedSaleOn : labels.savedSaleOff).replace('{hours}', String(saved.reclaim_hours))
        : undefined;
    return (
      <div
        key={row.family}
        className={`ops-family-row supply-family-item is-${variant} ${row.sell_enabled ? 'is-enabled' : ''} ${isChanged ? 'is-dirty' : ''}`}
      >
        <div className="supply-family-identity">
          <div className="supply-family-copy">
            <div className="supply-family-title-row">
              <strong>{name}</strong>
              {isChanged && (
                <span className="ops-draft-badge" role="status" title={savedTooltip}>
                  <span className="ops-draft-dot" aria-hidden="true" />
                  {labels.draftUnsaved}
                </span>
              )}
            </div>
            <span className="supply-family-desc" title={capability}>{capability}</span>
          </div>
        </div>
        <div className="supply-family-controls">
          <label className="supply-family-switch">
            <span className="supply-family-metric-label">
              {variant === 'core' ? (isZh ? '号池开售' : 'Site pool') : (isZh ? '开售' : 'Sell')}
            </span>
            <Switch
              size="sm"
              aria-label={`${name} ${labels.sellEnabled}`}
              checked={row.sell_enabled}
              disabled={save.isPending}
              onCheckedChange={(checked) => edit(saved, 'sell_enabled', checked)}
            />
          </label>
          <label className="supply-family-metric">
            <span className="supply-family-metric-label">{isZh ? '回收' : labels.reclaimHours}</span>
            <Input
              aria-label={`${name} ${labels.reclaimHours}`}
              className="supply-family-number"
              controlSize="sm"
              type="number"
              min={0}
              disabled={save.isPending}
              value={String(row.reclaim_hours)}
              onChange={(event) => {
                const next = Number(event.target.value);
                edit(saved, 'reclaim_hours', Number.isFinite(next) && next >= 0 ? next : 0);
              }}
            />
            <span className="supply-family-metric-unit">{isZh ? '小时' : 'h'}</span>
          </label>
          {isHostedRemoteFamily(row.family) ? (
            <label className="supply-family-switch">
              <span className="supply-family-metric-label">{isZh ? '外部自绑' : 'Self-bind'}</span>
              <Switch
                size="sm"
                aria-label={`${name} ${isZh ? '外部自绑' : 'Self-bind'}`}
                checked={row.bind_enabled !== false}
                disabled={save.isPending}
                onCheckedChange={(checked) => edit(saved, 'bind_enabled', checked)}
              />
            </label>
          ) : null}
        </div>
      </div>
    );
  };

  const saveAction = (
    <div className="flex flex-wrap items-center gap-2">
      {hasChanges ? (
        <Button variant="ghost" size="sm" disabled={save.isPending} onClick={() => setDrafts({})}>
          {labels.discardDraft}
        </Button>
      ) : null}
      <Button
        variant={hasChanges ? 'primary' : 'secondary'}
        size={embedded ? 'sm' : 'md'}
        loading={save.isPending}
        disabled={enabled === undefined || catalog.isFetching || !hasChanges}
        onClick={() => save.mutate()}
      >
        {labels.savePools}
      </Button>
    </div>
  );

  const sections = (
    <>
      <section className="panel supply-section-card" id="supply-section-pools">
        {embedded ? (
          <div className="supply-section-head">
            <div className="supply-section-title">
              <span className="supply-section-icon" aria-hidden="true">
                <Inbox size={15} />
              </span>
              <h2>{text.navHubs.adminSupply === text.page['admin-remote-pools'] ? labels.inventory : (isZh ? '高级号池' : 'Advanced Mail Pools')}</h2>
              <InfoTip wide text={labels.poolsDesc} />
            </div>
            <div className="supply-section-actions">{saveAction}</div>
          </div>
        ) : null}
        <div className="supply-section-body">
          <div className="ops-supply-banner" data-onboarding-target="admin-remote-pools">
            <div className="ops-switch-copy" role="status">
              {enabled !== undefined && <strong>{enabled ? labels.advancedOpen : labels.advancedClosed}</strong>}
              <span>{planes.isFetching ? labels.checkingSupply : supplyStatus(enabled, savedOutlook, catalog, labels)}</span>
            </div>
            <Button
              variant="secondary"
              size="sm"
              loading={planes.isFetching || catalog.isFetching}
              disabled={save.isPending}
              onClick={() => { void planes.refetch(); void catalog.refetch(); }}
            >
              {labels.refreshSupply}
            </Button>
          </div>
          {families.length === 0 ? (
            <EmptyState
              label={labels.empty}
              icon={<Layers size={18} strokeWidth={1.65} />}
              description={labels.poolsDesc}
            />
          ) : (
            <>
              <div className="supply-family-list">
                {activeFamilies.map((entry) => renderFamilyRow(entry, 'core'))}
              </div>

              {presetFamilies.length > 0 ? (
                <div className="supply-presets-drawer">
                  <button
                    type="button"
                    className={`supply-presets-toggle ${presetsExpanded ? 'is-open' : ''}`}
                    aria-expanded={presetsExpanded}
                    onClick={() => setPresetsExpanded((open) => !open)}
                  >
                    <span className="supply-presets-toggle-left">
                      <strong>{isZh ? `其他预设厂商 (${presetFamilies.length})` : `Other preset providers (${presetFamilies.length})`}</strong>
                      <span className="supply-presets-preview">
                        {presetFamilies
                          .slice(0, 5)
                          .map(({ row }) => remoteFamilyLabel(row.family, text))
                          .join(' · ')}
                        {presetFamilies.length > 5 ? ' …' : ''}
                      </span>
                      {presetDirtyCount > 0 ? (
                        <span className="ops-draft-badge" role="status">
                          <span className="ops-draft-dot" aria-hidden="true" />
                          {isZh ? `${presetDirtyCount} 项未保存` : `${presetDirtyCount} unsaved`}
                        </span>
                      ) : null}
                    </span>
                    <ChevronDown size={15} className="supply-presets-chevron" aria-hidden="true" />
                  </button>
                  {presetsExpanded ? (
                    <div className="supply-preset-matrix">
                      {presetFamilies.map((entry) => renderFamilyRow(entry, 'preset'))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </section>

      <section className="panel admin-table-panel">
        <div className="panel-header admin-panel-header">
          <div>
            <h2 className="page-title-with-tip">
              <span>{text.adminPlaceholders.inventory}</span>
              <InfoTip wide text={text.adminPlaceholders.inventoryHint} />
            </h2>
          </div>
        </div>
        <DataTable
          ariaLabel={text.adminPlaceholders.inventory}
          density="compact"
          emptyLabel={text.adminPlaceholders.inventoryEmpty}
          emptyIcon={<Layers size={18} strokeWidth={1.65} />}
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
              <span
                key="status"
                className={`status-pill ${
                  row.inventory_status === 'available'
                    ? 'status-ok'
                    : row.inventory_status === 'assigned' || row.inventory_status === 'quarantine'
                      ? 'status-warn'
                      : row.inventory_status === 'expired' || row.inventory_status === 'retired'
                        ? 'status-bad'
                        : ''
                }`}
              >
                {row.inventory_status === 'available'
                  ? labels.inventoryAvailable
                  : row.inventory_status === 'assigned'
                    ? labels.inventoryAssigned
                    : row.inventory_status === 'quarantine'
                      ? labels.inventoryQuarantine
                      : row.inventory_status === 'expired'
                        ? labels.inventoryExpired
                        : row.inventory_status === 'retired'
                          ? labels.inventoryRetired
                          : row.inventory_status}
              </span>,
              isLeased(row) ? `${text.adminPlaceholders.leased} #${row.assignee_user_id}` : '—',
              row.assigned_at ? new Date(row.assigned_at).toLocaleString() : '—'
            ]
          }))}
        />
        <PaginationControls
          page={inventory.data?.page || inventoryPage}
          totalPages={inventory.data?.total_pages || 1}
          totalItems={inventory.data?.total}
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
            emptyIcon={<Mail size={18} strokeWidth={1.65} />}
            emptyDescription={
              isZh
                ? '该库存邮箱当前没有可筛删的同步邮件。'
                : 'No synced messages available to screen in this inventory mailbox.'
            }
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
            totalItems={messagePageData.total}
            onPageChange={setMessagePage}
          />
        </section>
      ) : (
        <EmptyState
          variant="quiet"
          tone="neutral"
          icon={<MousePointerClick size={15} strokeWidth={1.65} />}
          label={text.adminPlaceholders.pickInventoryRow}
        />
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
    </>
  );

  if (embedded) return sections;

  return (
    <AdminPageFrame
      title={text.page['admin-remote-pools']}
      description={labels.poolsDesc}
      isLoading={planes.isLoading}
      error={planes.isError && !planes.data ? new Error(labels.settingsUnverified) : null}
      onRetry={() => planes.refetch()}
      actions={saveAction}
    >
      {sections}
    </AdminPageFrame>
  );
}
