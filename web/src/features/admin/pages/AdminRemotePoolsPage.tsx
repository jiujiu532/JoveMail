import { useEffect, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, ChevronDown, Inbox, Layers, Mail, MousePointerClick, SlidersHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import type { MailPlaneFamily, MailPlanes, MessageSummary, PaginatedResponse } from '../../../api';
import { patchJSON } from '../../../api';
import { ConfirmModal, DataTable, EmptyState, InfoTip, PaginationControls } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { useAdminMailPlanes, useAdvancedCatalog } from '../../../hooks/useMailPlanes';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { hasAdminPermission, isSiteRoot } from '../permissions';
import { AdminRemotePoolsManager, InventoryActions, InventoryConfirmation, InventoryStatus, type InventoryChange } from '../components/AdminRemotePoolsManager';
import { runDeleteRowsEffect } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { isHostedRemoteFamily, PURCHASABLE_FAMILY, remoteFamilyLabel } from '../../../lib/remoteFamilies';
import { useText } from '../../../locales';
import { matchesRentalQuote, validLeaseHours } from '../../../pages/AdvancedMailboxesPage.quote';
import { money } from '../../billing/contracts';
import { useAppStore } from '../../../store';
import {
  deleteAdminRemoteInventoryMessage,
  listAdminRemoteInventory,
  listAdminRemoteInventoryMessages,
  remoteMailboxKeys,
  type AdminRemoteInventoryItem,
  type AdminRemotePool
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
  labels: PoolLabels,
  zh: boolean
) {
  if (enabled === undefined) return labels.settingsUnverified;
  if (!enabled) return labels.checkAccess;
  if (!saved) return labels.settingsUnverified;
  if (catalog.isFetching) return labels.checkingSupply;
  if (!catalog.isSuccess || catalog.isStale || !Array.isArray(catalog.data?.items)) return labels.supplyUnverified;

  // 其他厂商即使保存了开售开关，也可能只返回不可售的占位行。
  if (catalog.data.items.some((item) => !item?.family)) return labels.supplyUnverified;
  const listed = catalog.data.items.filter((item) => item.family === PURCHASABLE_FAMILY);
  if (!saved.sell_enabled) return listed.length === 0 ? labels.checkSale : labels.supplyUnverified;
  if (listed.length !== 1) return labels.supplyUnverified;
  const item = listed[0];
  if (!validLeaseHours(saved.reclaim_hours)) return zh ? '请设置有效的固定租期并保存。' : 'Set and save a valid fixed lease duration.';
  if (!item.sell_enabled && item.unit_cents === 0 && item.amount_cents === 0) {
    return zh ? '租金未设置，暂停售卖。请站长在订单管理中设置正数租金。' : 'Sales paused. The site owner must set a positive rental price in Orders.';
  }
  if (!matchesRentalQuote(item, saved)) return labels.supplyUnverified;
  const stock = item.available === 0 ? labels.checkStock : labels.siteStock.replace('{count}', String(item.available));
  return zh ? `${stock} · 原价 ${money(item.unit_cents)} / 只 · 固定租期 ${item.lease_hours} 小时`
    : `${stock} · List price ${money(item.unit_cents)} each · Fixed ${item.lease_hours} h lease`;
}

export function AdminRemotePoolsPage({ embedded = false }: { embedded?: boolean }) {
  const user = useSessionUser();
  return <RemotePoolsWorkspace key={user?.id} user={user} embedded={embedded} />;
}

function RemotePoolsWorkspace({ user, embedded }: { user: ReturnType<typeof useSessionUser>; embedded: boolean }) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const labels = text.adminPlaceholders;
  const queryClient = useQueryClient();
  const canSupply = hasAdminPermission(user, 'supply');
  const canInventory = hasAdminPermission(user, 'inventory');
  const planes = useAdminMailPlanes(canSupply);
  const catalog = useAdvancedCatalog(canSupply);
  const [drafts, setDrafts] = useState<Record<string, FamilyDraft>>({});
  const [presetsExpanded, setPresetsExpanded] = useState(false);
  const savedFamilies = completeFamilies(planes.data?.families, drafts);
  const savedOutlook = savedFamilies.find((row) => row.family === PURCHASABLE_FAMILY);
  const enabled = planes.isSuccess && !planes.isStale && !planes.isFetching &&
    typeof planes.data?.advanced_enabled === 'boolean' ? planes.data.advanced_enabled : undefined;
  const families = savedFamilies.map((saved) => ({ ...saved, ...drafts[saved.family] }));
  const [inventoryPage, setInventoryPage] = useState(1);
  const [managerOpen, setManagerOpen] = useState(false);
  const [pool, setPool] = useState<AdminRemotePool | null>(null);
  const [pendingAction, setPendingAction] = useState<InventoryChange | null>(null);
  const [range, setRange] = useState<Partial<Record<'advanced_buy_min' | 'advanced_buy_max', string>>>({});
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [messagePage, setMessagePage] = useState(1);
  const [pendingDelete, setPendingDelete] = useState<{
    message: MessageSummary;
    deleteProvider: boolean;
  } | null>(null);
  const messagesSectionRef = useRef<HTMLElement | null>(null);
  const deleteRowRef = useRef<HTMLElement | null>(null);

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

  const outlook = families.find((row) => row.family === PURCHASABLE_FAMILY);
  const invalidLease = outlook?.sell_enabled && !validLeaseHours(outlook.reclaim_hours);
  const min = planes.data?.advanced_buy_min;
  const max = planes.data?.advanced_buy_max;
  const hasRange = min != null && max != null && Number.isSafeInteger(min) && Number.isSafeInteger(max) && min > 0 && max >= min;
  const draftMin = range.advanced_buy_min ?? String(min ?? '');
  const draftMax = range.advanced_buy_max ?? String(max ?? '');
  const invalidRange = !hasRange ? Object.keys(range).length > 0 :
    !/^\d+$/.test(draftMin) || !/^\d+$/.test(draftMax) || Number(draftMin) < 1 ||
    Number(draftMin) > Number(draftMax) || !Number.isSafeInteger(Number(draftMax));
  const edited = families.filter(changed);
  const patch = {
    ...(edited.length ? { families: edited } : {}),
    ...(hasRange && Number(draftMin) !== min ? { advanced_buy_min: Number(draftMin) } : {}),
    ...(hasRange && Number(draftMax) !== max ? { advanced_buy_max: Number(draftMax) } : {})
  };
  const hasChanges = Object.keys(patch).length > 0 || invalidRange;

  const save = useMutation({
    retry: false,
    mutationFn: () => patchJSON<MailPlanes>('/api/admin/mail-planes', {
      expected_version: planes.data?.version ?? 1,
      ...patch
    }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.admin.mailPlanes, data);
      queryClient.setQueryData(queryKeys.mailPlanes, data);
      setDrafts({});
      setRange({});
      queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      toast.success(labels.poolsSaved);
    },
    onError: (error: Error) => toast.error(queryErrorMessage(error, isZh
      ? '设置保存结果未确认，草稿已保留，请刷新状态后核对。' : 'Save unconfirmed. Your draft is retained. Refresh to verify.'))
  });

  function selectPool(next: AdminRemotePool | null) {
    setPool(next);
    setManagerOpen(false);
    setInventoryPage(1);
    setSelectedId(null);
    setPendingAction(null);
    deleteRowRef.current = null;
    setPendingDelete(null);
  }

  useEffect(() => {
    if (!canInventory) selectPool(null);
  }, [canInventory]);

  const filters = { page: inventoryPage, perPage: INVENTORY_PAGE_SIZE, pool_id: pool?.id };
  const inventory = useQuery({
    queryKey: remoteMailboxKeys.adminInventory(filters),
    queryFn: () => listAdminRemoteInventory(filters),
    placeholderData: keepPreviousData,
    enabled: canInventory
  });
  const inventoryItems = canInventory && Array.isArray(inventory.data?.items) ? inventory.data.items.filter((row) =>
    row?.access_mode === 'pool' && (!pool || row.pool_id === pool.id)) : [];
  const selected = inventoryItems.find((row) => row.id === selectedId) ?? null;

  useEffect(() => {
    setMessagePage(1);
  }, [selectedId]);

  const messages = useQuery({
    queryKey: remoteMailboxKeys.adminInventoryMessages(selectedId ?? 0, messagePage),
    queryFn: () => listAdminRemoteInventoryMessages(selectedId ?? 0, { page: messagePage, perPage: MESSAGE_PAGE_SIZE }),
    // 仅在同一库存账号内翻页时保留上一页，切换账号时清空加载避免闪现旧账号邮件
    placeholderData: (prev, prevQuery) =>
      selectedId != null && prevQuery?.queryKey[1] === selectedId ? prev : undefined,
    enabled: canInventory && Boolean(selected)
  });
  const messagePageData = normalizeAdminMessages(messages.data);

  const removeMessage = useMutation({
    mutationFn: (input: { connectionId: number; messageId: string; deleteProvider: boolean }) =>
      deleteAdminRemoteInventoryMessage(input.connectionId, input.messageId, {
        delete_provider: input.deleteProvider
      }),
    onSuccess: async (_, variables) => {
      const targetRow = deleteRowRef.current;
      deleteRowRef.current = null;
      setPendingDelete(null);
      await runDeleteRowsEffect([variables.messageId], {
        singleTarget: targetRow,
        scope: messagesSectionRef.current
      });
      await queryClient.invalidateQueries({
        queryKey: ['admin-remote-inventory-messages', variables.connectionId]
      });
      toast.success(text.adminPlaceholders.deleteFreed);
    },
    onError: (error: Error) => toast.error(queryErrorMessage(error, isZh
      ? '邮件删除结果未确认，请刷新列表后核对。' : 'Deletion unconfirmed. Refresh the message list to verify.'))
  });

  const confirmDescription = !pendingDelete?.deleteProvider ? labels.deleteCopyConfirm
    : selected && isLeased(selected) ? labels.deleteProviderLeasedConfirm : labels.deleteProviderConfirm;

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
            <span className="supply-family-metric-label">{isZh ? '固定租期' : 'Lease'}</span>
            <Input
              aria-label={`${name} ${labels.reclaimHours}`}
              className="supply-family-number"
              controlSize="sm"
              type="number"
              min={row.family === PURCHASABLE_FAMILY && row.sell_enabled ? 1 : 0}
              step={1}
              invalid={row.family === PURCHASABLE_FAMILY && invalidLease}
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

  const saveAction = canSupply && (
    <div className="flex flex-wrap items-center gap-2">
      {hasChanges ? (
        <Button variant="ghost" size="sm" disabled={save.isPending} onClick={() => { setDrafts({}); setRange({}); }}>
          {labels.discardDraft}
        </Button>
      ) : null}
      <Button
        variant={hasChanges ? 'primary' : 'secondary'}
        size={embedded ? 'sm' : 'md'}
        loading={save.isPending}
        disabled={!canSupply || enabled === undefined || catalog.isFetching || !hasChanges || !families.length || invalidLease || invalidRange || edited.some((row) => !Number.isSafeInteger(row.reclaim_hours))}
        onClick={() => save.mutate()}
      >
        {labels.savePools}
      </Button>
    </div>
  );

  const supplySection = canSupply && (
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
              <span>{planes.isFetching ? labels.checkingSupply : supplyStatus(enabled, savedOutlook, catalog, labels, isZh)}</span>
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

              {invalidLease && <p role="alert" className="field-error">
                {isZh ? 'Outlook 固定租期须为 1 至 2,562,047 之间的整数小时。' : 'Set an Outlook lease of 1 to 2,562,047 whole hours.'}
              </p>}
              {outlook && (
                <div className="supply-lease-bar">
                  {hasRange && (
                    <div className="supply-lease-controls">
                      <strong>{isZh ? '每次租用数量' : 'Per lease request'}</strong>
                      {(['advanced_buy_min', 'advanced_buy_max'] as const).map((key) => (
                        <label key={key} className="inline-flex items-center gap-2">
                          {key === 'advanced_buy_min' ? (isZh ? '最少' : 'Minimum') : (isZh ? '最多' : 'Maximum')}
                          <Input className="supply-family-number" type="number" controlSize="sm" min={1} step={1}
                            disabled={save.isPending} invalid={invalidRange}
                            value={key === 'advanced_buy_min' ? draftMin : draftMax}
                            onChange={(event) => setRange({ ...range, [key]: event.target.value })} />
                        </label>
                      ))}
                      <Button
                        size="sm"
                        variant="secondary"
                        leadingIcon={<SlidersHorizontal size={13} aria-hidden="true" />}
                        disabled={save.isPending}
                        onClick={() => setRange({ advanced_buy_min: '1', advanced_buy_max: '1' })}
                      >
                        {isZh ? '填入单只租用' : 'Fill single-mailbox limits'}
                      </Button>
                      {(patch.advanced_buy_min != null || patch.advanced_buy_max != null) && <span className="ops-draft-badge">{labels.draftUnsaved}</span>}
                      {invalidRange && <span role="alert" className="field-error">
                        {isZh ? '请填写正整数，最大数量不得小于最小数量。' : 'Enter whole numbers with 1 ≤ minimum ≤ maximum.'}
                      </span>}
                    </div>
                  )}
                  <div className="supply-lease-meta">
                    <span>{isZh ? '按类型随机分配，到期自动收回，不续租。单次租金由站长在订单管理中设置。'
                      : 'Random assignment by type. Leases end without renewal. The site owner sets prices in Orders.'}</span>
                    {user && isSiteRoot(user) && (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="text-[var(--accent)]"
                        trailingIcon={<ArrowUpRight size={13} aria-hidden="true" />}
                        disabled={save.isPending || hasChanges}
                        onClick={() => useAppStore.getState().setPage('admin-orders')}
                      >
                        {isZh ? '前往订单管理' : 'Go to orders'}
                      </Button>
                    )}
                  </div>
                </div>
              )}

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
  );

  const inventorySection = canInventory && (
    <>
      {managerOpen && <AdminRemotePoolsManager onPick={selectPool} onClose={() => setManagerOpen(false)} />}
      {pendingAction && (
        <InventoryConfirmation change={pendingAction} onClose={() => setPendingAction(null)} readCurrent={async () => {
          const latest = await inventory.refetch({ cancelRefetch: false });
          return latest.isSuccess ? latest.data?.items?.find((item) => item.id === pendingAction.row.id) : undefined;
        }} />
      )}
      <section className="panel admin-table-panel">
        <div className="panel-header admin-panel-header">
          <div>
            <h2 className="page-title-with-tip">
              <span>{text.adminPlaceholders.inventory}</span>
              <InfoTip wide text={text.adminPlaceholders.inventoryHint} />
            </h2>
            {pool && <p className="max-w-64 truncate" title={pool.name}>#{pool.id} · {pool.name}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {pool && <Button size="sm" variant="ghost" onClick={() => selectPool(null)}>{isZh ? '全部库存' : 'All inventory'}</Button>}
            <Button size="sm" variant="secondary" onClick={() => setManagerOpen(true)} leadingIcon={<Layers size={14} />}>
              {isZh ? '管理号池' : 'Manage pools'}
            </Button>
            <Button size="sm" variant="ghost" loading={inventory.isFetching} onClick={() => {
              void inventory.refetch();
              if (canSupply) void catalog.refetch({ cancelRefetch: false });
            }}>{isZh ? '刷新库存' : 'Refresh inventory'}</Button>
          </div>
        </div>
        <DataTable
          ariaLabel={text.adminPlaceholders.inventory}
          density="compact"
          emptyLabel={text.adminPlaceholders.inventoryEmpty}
          emptyIcon={<Layers size={18} strokeWidth={1.65} />}
          emptyDescription={
            isZh
              ? '可在右上角「管理号池」中创建号池并导入库存账号。'
              : 'Use "Manage pools" above to create a pool and import inventory accounts.'
          }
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
            { key: 'assigned', header: isZh ? '租用时间' : 'Lease window', width: '11rem' },
            { key: 'actions', role: 'actions', header: isZh ? '库存操作' : 'Inventory actions', align: 'right', minWidth: '12rem' }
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
                    <b className="block truncate">{row.address}</b>
                    <small className="block truncate text-[var(--muted)]">
                      {isZh ? '号池' : 'Pool'} #{row.pool_id}{row.display_name ? ` · ${row.display_name}` : ''}
                    </small>
                  </button>
                )
              },
              canDeleteProvider(row.provider_kind)
                ? text.adminPlaceholders.providerGraph
                : text.adminPlaceholders.providerImap,
              <InventoryStatus key="status" row={row} />,
              isLeased(row) ? `${text.adminPlaceholders.leased} #${row.assignee_user_id}` : '—',
              row.assigned_at ? <div className="text-xs tabular-nums">
                <div>{new Date(row.assigned_at).toLocaleString()}</div>
                {row.expires_at && <div>{isZh ? '至' : 'Until'} {new Date(row.expires_at).toLocaleString()}</div>}
              </div> : '—',
              <InventoryActions row={row} disabled={inventory.isFetching || !!pendingAction} onChange={setPendingAction} />
            ]
          }))}
        />
        <PaginationControls
          page={inventory.data?.page || inventoryPage}
          totalPages={inventory.data?.total_pages || 1}
          totalItems={inventory.data?.total}
          onPageChange={(next) => { setInventoryPage(next); setSelectedId(null); deleteRowRef.current = null; setPendingDelete(null); }}
        />
      </section>

      {selected ? (
        <section className="panel admin-table-panel" ref={messagesSectionRef}>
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
                        disabled={removeMessage.isPending}
                        onClick={(event) => {
                          deleteRowRef.current = event.currentTarget.closest('tr, .data-table-mobile-card') as HTMLElement | null;
                          setPendingDelete({ message, deleteProvider: false });
                        }}
                      >
                        {text.adminPlaceholders.deleteCopy}
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={!canDeleteProvider(selected.provider_kind) || removeMessage.isPending}
                        title={
                          canDeleteProvider(selected.provider_kind)
                            ? undefined
                            : text.adminPlaceholders.deleteProviderDisabled
                        }
                        onClick={(event) => {
                          if (!canDeleteProvider(selected.provider_kind)) return;
                          deleteRowRef.current = event.currentTarget.closest('tr, .data-table-mobile-card') as HTMLElement | null;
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
        onCancel={() => {
          if (removeMessage.isPending) return;
          deleteRowRef.current = null;
          setPendingDelete(null);
        }}
        onConfirm={() => {
          if (!pendingDelete || !selected) return;
          return removeMessage.mutateAsync({
            connectionId: selected.id,
            messageId: pendingDelete.message.id,
            deleteProvider: pendingDelete.deleteProvider
          });
        }}
      />
    </>
  );

  const sections = <>{supplySection}{inventorySection}</>;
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
